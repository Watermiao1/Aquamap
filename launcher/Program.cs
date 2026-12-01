using System.Diagnostics;

// 静默启动器：直接拉起 electron.exe，完全没有任何 cmd 窗口。
//
// 2026-12-01 加固：**先等上一代进程彻底退出，再开始跑**。
// 背景：electron-builder 的 portable 包固定解包到 %TEMP%\<appname>，
// 并且外壳退出时会清理这个目录。用户在「旧版还没退干净就双击新版」或
// 「程序刚自动重启、外壳正在收尾」时，新外壳开始解包、旧外壳同时在删目录，
// 结果就是 exe 被删一半 → 渲染进程 launch-failed / 主进程 CHECK → 用户看到的黑屏。
// 这一层管不到 electron-builder 生成的外壳（它先于我们运行），但能保证
// **我们自己启动的那一代**以及「目录版 + 本启动器」不会两代同时跑。
//
// 只读等待，超时就照常启动 —— 任何情况下不能把用户卡住。

var exeDir = AppContext.BaseDirectory;
var electron = Path.Combine(exeDir, "node_modules", "electron", "dist", "electron.exe");
var appDir = Path.TrimEndingDirectorySeparator(exeDir);

if (!File.Exists(electron))
{
    var parent = Path.GetFullPath(Path.Combine(exeDir, ".."));
    var alt = Path.Combine(parent, "node_modules", "electron", "dist", "electron.exe");
    if (File.Exists(alt)) { electron = alt; appDir = Path.TrimEndingDirectorySeparator(parent); }
}

Log("=== 启动 ===");
Log("exeDir=" + exeDir);
Log("appDir=" + appDir);
Log("electron=" + electron);
Log("electron exists=" + File.Exists(electron));

if (!File.Exists(electron))
{
    Log("失败：找不到 electron.exe");
    return;
}

// ---- 防两代外壳/进程同时跑 ----
var currentId = Process.GetCurrentProcess().Id;
// 1) 同名进程互斥（同一解包目录的上一代）——最多等 8 秒，等不到就算了
try
{
    var exeName = Path.GetFileNameWithoutExtension(electron);
    var waited = 0;
    while (true)
    {
        var others = Process.GetProcessesByName(exeName)
            .Where(p => p.Id != currentId)
            .Where(p => { try { return p.MainModule != null && p.MainModule.FileName.StartsWith(appDir, StringComparison.OrdinalIgnoreCase); } catch { return false; } })
            .ToList();
        if (others.Count == 0) break;
        if (waited >= 8000)
        {
            Log("等待上一代进程退出超时（" + others.Count + " 个仍存活），继续启动");
            break;
        }
        Thread.Sleep(250);
        waited += 250;
    }
    if (waited > 0) Log("等待上一代进程退出 " + waited + "ms");
}
catch (Exception e) { Log("等待上一代进程时忽略异常: " + e.Message); }

// 2) 关键文件就绪校验：启动器自校验，避免把「exe 正在被删」当成可启动状态
//    （外壳清理中的目录会出现文件存在但大小为 0 或打不开——直接报出来，
//     比让 Electron 自己去 CHECK 崩溃好定位得多）
try
{
    using var fs = File.OpenRead(electron);
    if (fs.Length == 0) Log("警告：electron.exe 大小为 0，解包可能未完成");
}
catch (Exception e)
{
    Log("警告：electron.exe 无法打开（解包可能未完成）：" + e.Message);
}

try
{
    var psi = new ProcessStartInfo
    {
        FileName = electron,
        WorkingDirectory = appDir,
        UseShellExecute = false,
        CreateNoWindow = true,
        WindowStyle = ProcessWindowStyle.Hidden,
    };
    // 用 ArgumentList 传参数，避免手动拼引号/结尾反斜杠的转义问题
    psi.ArgumentList.Add(appDir);

    // 彻底移除 ELECTRON_RUN_AS_NODE（electron 若检测到它会被当成纯 Node 跑）
    psi.Environment.Remove("ELECTRON_RUN_AS_NODE");

    Log("即将启动: " + electron + " " + appDir);
    var p = Process.Start(psi);
    Log("Process.Start 返回, pid=" + (p?.Id ?? -1));
}
catch (Exception e)
{
    Log("异常: " + e);
}

static void Log(string msg)
{
    try
    {
        var dir = AppContext.BaseDirectory;
        File.AppendAllText(Path.Combine(dir, "launcher.log"),
            DateTime.Now.ToString("HH:mm:ss.fff") + " " + msg + Environment.NewLine);
    }
    catch { }
}
