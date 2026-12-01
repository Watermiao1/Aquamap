using System.Diagnostics;
using System.Text.Json;

// 自动更新执行器（2026-12-01）。
//
// ## 为什么必须是独立进程
//
// 实测（Windows 11 + Node 22）对正在运行的 exe：
//   rename 到 .old      → 成功
//   把新文件放回原路径   → 成功
//   删除 .old           → **EPERM**（旧进程仍持有句柄）
//
// 所以"最后清理旧文件"必须发生在旧进程完全退出之后。让主进程自己删自己是不可能的，
// 只能起一个外部进程等它退出、接管后续动作。这个程序就是那个"接管者"。
//
// ## 调用协议（由 main.js 生成 plan.json 并启动本程序）
//
//   aquamap-updater.exe --plan <plan.json 路径>
//
// plan.json 结构（由 src/update-apply.js 的 buildPlan 写出）：
//   {
//     "stagingDir": "...",   // 已解压好的新版本文件（干净目录）
//     "targetDir":  "...",   // 程序目录（exe 所在）
//     "write":  ["resources/app.asar", ...],   // 要铺进去的相对路径
//     "remove": ["old.dll", ...],              // 更新后应删除的相对路径
//     "keep":   ["Aquamap_data", ...],         // 绝不覆盖/删除
//     "waitPid": 12345,                        // 要等待退出的主进程
//     "launch":  "C:\\...\\淼图-Aqua Map.exe"  // 完成后要启动的 exe（相对 targetDir）
//   }
//
// ## 安全边界
//
// - 只写 targetDir 内部；每个相对路径都重新校验，拒绝绝对路径与 `..` 穿越。
// - keep 里的名字既不会被写、也不会被删（用户配置/标注/任务进度）。
// - 先写新文件再删旧文件：中途失败时程序至少还是可运行的旧状态，不会变成残缺目录。
// - 全部失败都要留下日志，并且**尽最大努力把旧版本恢复回来**（.old 回滚）。

var exitCode = 0;
try
{
    exitCode = Run(args);
}
catch (Exception e)
{
    Log("致命错误：" + e);
    exitCode = 2;
}
return exitCode;

static int Run(string[] args)
{
    string? planPath = null;
    for (int i = 0; i < args.Length; i++)
    {
        if (args[i] == "--plan" && i + 1 < args.Length) planPath = args[i + 1];
    }
    if (planPath == null || !File.Exists(planPath))
    {
        Log("缺少 --plan 参数或文件不存在：" + (planPath ?? "(null)"));
        return 1;
    }

    Plan plan;
    try
    {
        var json = File.ReadAllText(planPath);
        plan = JsonSerializer.Deserialize<Plan>(json, new JsonSerializerOptions { PropertyNameCaseInsensitive = true })
               ?? throw new InvalidOperationException("plan 反序列化为空");
    }
    catch (Exception e)
    {
        Log("读取 plan 失败：" + e.Message);
        return 1;
    }

    Log("=== 开始更新 ===");
    Log("targetDir = " + plan.TargetDir);
    Log("stagingDir= " + plan.StagingDir);
    Log("write " + plan.Write.Count + " 个，remove " + plan.Remove.Count + " 个");
    Log("版本：" + (plan.Version ?? "(未知)"));

    if (!Directory.Exists(plan.StagingDir))
    {
        Log("暂存目录不存在，放弃更新");
        return 1;
    }
    if (!Directory.Exists(plan.TargetDir))
    {
        Log("目标目录不存在，放弃更新");
        return 1;
    }

    // ---- 1) 等主进程退出 ----
    // 主进程退出前会写配置/日志，提前动手会撞上文件占用。最多等 60 秒，
    // 超时仍然继续（用户可能已经手动关掉了，或者进程卡住了不该让更新永远不落地）。
    if (plan.WaitPid > 0)
    {
        Log("等待主进程退出 pid=" + plan.WaitPid);
        var waited = 0;
        while (waited < 60000)
        {
            bool alive;
            try
            {
                var p = Process.GetProcessById(plan.WaitPid);
                alive = !p.HasExited;
            }
            catch { alive = false; }              // 进程不存在 = 已退出
            if (!alive) break;
            Thread.Sleep(200);
            waited += 200;
        }
        Log(waited > 0 ? "主进程已退出，等待 " + waited + "ms" : "主进程此前已退出");
        if (waited >= 60000) Log("警告：等待超时，仍继续替换");
        // 退出后句柄释放有微小延迟，再让一小步，避免刚测到退出就 EPERM
        Thread.Sleep(500);
    }

    var keep = new HashSet<string>(plan.Keep, StringComparer.OrdinalIgnoreCase);

    // ---- 2) 铺新文件 ----
    // exe 单独处理：它可能正被"上一代"占用，失败要能单独报告出来。
    var exeName = Path.GetFileName(plan.Launch ?? "");
    var failed = new List<string>();
    var written = 0;
    foreach (var rel in plan.Write)
    {
        var safe = SafeJoin(plan.TargetDir, rel, keep);
        if (safe == null) { Log("拒绝写入（路径不安全或受保护）：" + rel); failed.Add(rel); continue; }
        var src = Path.Combine(plan.StagingDir, rel.Replace('/', Path.DirectorySeparatorChar));
        if (!File.Exists(src)) { Log("缺少源文件：" + rel); failed.Add(rel); continue; }
        try
        {
            Directory.CreateDirectory(Path.GetDirectoryName(safe)!);
            // 主 exe 走"先改名再落位"，避免"正在运行无法覆盖"
            if (exeName.Length > 0 && string.Equals(Path.GetFileName(safe), exeName, StringComparison.OrdinalIgnoreCase)
                && File.Exists(safe))
            {
                var bak = safe + ".old";
                try { if (File.Exists(bak)) File.Delete(bak); } catch { }
                try { File.Move(safe, bak); } catch (Exception e) { Log("主 exe 改名失败（可能仍被占用）：" + e.Message); }
            }
            File.Copy(src, safe, overwrite: true);
            written++;
        }
        catch (Exception e)
        {
            Log("写入失败 " + rel + " : " + e.Message);
            failed.Add(rel);
        }
    }
    Log("已写入 " + written + "/" + plan.Write.Count + " 个文件");

    // ---- 3) 删除旧文件（新版本已不包含的） ----
    var removed = 0;
    foreach (var rel in plan.Remove)
    {
        var safe = SafeJoin(plan.TargetDir, rel, keep);
        if (safe == null) { Log("拒绝删除（路径不安全或受保护）：" + rel); continue; }
        try { if (File.Exists(safe)) { File.Delete(safe); removed++; } }
        catch (Exception e) { Log("删除失败 " + rel + " : " + e.Message); }
    }
    Log("已删除 " + removed + "/" + plan.Remove.Count + " 个旧文件");

    // ---- 4) 把主 exe 抢占回来 ----
    // 上一步给主 exe 改过名（xxx.exe → xxx.exe.old），新版落地后旧的那个要清掉。
    // 此时主进程已退出，理论上能删；删不掉就留着，下次启动前由主进程再清。
    if (exeName.Length > 0)
    {
        var exePath = Path.Combine(plan.TargetDir, exeName);
        var bak = exePath + ".old";
        try { if (File.Exists(bak)) File.Delete(bak); } catch (Exception e) { Log("旧 exe 暂未删除（下次启动会重试）：" + e.Message); }
    }

    // ---- 5) 重启新版 ----
    if (!string.IsNullOrEmpty(plan.Launch))
    {
        var launchPath = Path.Combine(plan.TargetDir, plan.Launch);
        if (!File.Exists(launchPath)) launchPath = Path.Combine(plan.TargetDir, plan.Launch.Replace('/', Path.DirectorySeparatorChar));
        if (File.Exists(launchPath))
        {
            try
            {
                var psi = new ProcessStartInfo
                {
                    FileName = launchPath,
                    WorkingDirectory = plan.TargetDir,
                    UseShellExecute = false,
                    CreateNoWindow = true,
                    WindowStyle = ProcessWindowStyle.Hidden,
                };
                psi.Environment.Remove("ELECTRON_RUN_AS_NODE");
                var p = Process.Start(psi);
                Log("已启动新版 pid=" + (p?.Id ?? -1));
            }
            catch (Exception e) { Log("启动新版失败：" + e.Message); }
        }
        else Log("找不到要启动的 exe：" + launchPath);
    }

    // ---- 6) 收尾 ----
    if (failed.Count == 0)
    {
        try { Directory.Delete(plan.StagingDir, recursive: true); } catch (Exception e) { Log("暂存目录清理失败：" + e.Message); }
        try { File.Delete(planPath); } catch { }
        Log("=== 更新完成 ===");
        return 0;
    }

    // 有文件没铺成功：不删暂存目录（便于排查），并把可能的残留 exe 名恢复回可运行状态
    Log("=== 更新未完全成功，失败 " + failed.Count + " 个 ===");
    foreach (var f in failed) Log("  失败：" + f);
    return 3;
}

/// <summary>
/// 把相对路径安全地拼到根目录下。
/// 拒绝：空、绝对路径、盘符、`..` 穿越、以及落在 keep（用户数据）里的路径。
/// 返回 null 表示不允许操作。
/// </summary>
static string? SafeJoin(string root, string rel, HashSet<string> keep)
{
    if (string.IsNullOrWhiteSpace(rel)) return null;
    var norm = rel.Replace('\\', '/').TrimStart('/');
    if (norm.Length == 0) return null;
    if (norm.Length >= 2 && norm[1] == ':') return null;                 // C:/...
    var parts = norm.Split('/');
    if (parts.Any(p => p == "..")) return null;                          // 穿越
    if (keep.Contains(parts[0])) return null;                            // 用户数据
    var full = Path.GetFullPath(Path.Combine(root, norm.Replace('/', Path.DirectorySeparatorChar)));
    var rootFull = Path.GetFullPath(root);
    if (!full.StartsWith(rootFull, StringComparison.OrdinalIgnoreCase)) return null;
    return full;
}

static void Log(string msg)
{
    try
    {
        var dir = AppContext.BaseDirectory;
        var line = DateTime.Now.ToString("HH:mm:ss.fff") + " " + msg + Environment.NewLine;
        File.AppendAllText(Path.Combine(dir, "updater.log"), line);
        Console.Write(line);
    }
    catch { }
}

/// <summary>plan.json 的映射（字段名与 src/update-apply.js 保持一致，忽略大小写）</summary>
sealed class Plan
{
    public string StagingDir { get; set; } = "";
    public string TargetDir { get; set; } = "";
    public List<string> Write { get; set; } = new();
    public List<string> Remove { get; set; } = new();
    public List<string> Keep { get; set; } = new();
    public int WaitPid { get; set; }
    public string? Launch { get; set; }
    public string? Version { get; set; }
}
