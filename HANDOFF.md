# 交接文档 — 2026-11-30

> 本文档记录 2026-11-29 ~ 11-30 这轮会话的全部改动、验证状态、遗留问题。
> 接手的人请**先读「未验证 / 待办」一节**，那里是还没闭环的事。

---

## 〇、勘误（2026-11-30 下午逐条对代码核实）

> 原文有几处数字/状态是**上一版留下的**，照抄会踩坑。以下都已对着代码和数据文件核实过。

| 原文位置 | 原文说法 | 实际情况 |
|---|---|---|
| §一.4 | 「**206 把钥匙** / 311 个点」 | 钥匙总数 **242**，其中 **206 把有坐标**、共 311 个点（`data/key-locations.json`）。把"有坐标的"写成了"钥匙总数" |
| §一.4 | 「验证：**325** 个点超界 0」 | 325 是**剔除 terminal 之前**的总数；当前数据 311 点（325 − terminal 14 点）。`main.js:1450` 的注释也是同一个过期数字 |
| §二 #3 | 「小地图圆角：加了 `roundedCorners: false`，**没验证**」 | `roundedCorners:false` 在 `main.js:5460`，**已生效**（圆形雷达外不再有 DWM 的 8px 圆角框）。但它只解决"DWM 圆角"，**圆外露深色方块是另一回事** —— 不透明窗口本身是矩形。11-30 下午补了 `applyMiniWindowShape()`（`setShape` 裁窗口），已验证 |
| §四 坑④ | 「`boss-points.json` 没被任何代码读取」 | **已闭环**：`src/maps-data.js:298` 调 `applyBossPoints`，渲染层 `renderer/common/map-view.js:4099` 优先用 `detail.bossPoints` |

**抽查属实的**（别再怀疑这些）：SCANCODE `flags=8/9`、光标锁定 `Add-Type -TypeDefinition`(TkCursor)、`-WindowStyle Hidden`、
助手 1.2s 预热（`main.js:7984`）、日志 200ms 合并缓冲（`LOG_FLUSH_MS`）、转生启动 3.5s 检测（`main.js:4850`）、
`maxSessions: 12`、破冰船 transform 按 mapId 覆盖、立交桥「围栏破洞」已从 `extract-fixes.json` 删除且条件表已清、
`boss-points` 11 图 59 点、`quests-dump` 506 条、`data/` 在 `.gitignore`、`keyInfo()` 确实优先用 eftarkov 坐标（`spawnsFor`）。

---

## 一、这轮做了什么（按主题）

### 1. 自动截图 / 热键 / 助手进程

| 问题 | 根因 | 修复 |
|---|---|---|
| F7 大地图按不了，打两局后自己好了 | PowerShell 前台检测助手首次启动要几秒，期间 `gameForegroundNow()` 返回 null → 热键不注册 | 启动 1.2s 后预热助手（`main.js`） |
| F7 / 自动截图**永久**失效 | 助手进程被系统杀掉（`exit 1073807364` = `0x40010004`）后 `dead=true` 永不重建 | `gameForegroundNow` / `mouseLockedNow` / `press` 三处都加存活检查 + 重建 |
| 自动截图 cmd 黑窗总是闪出来 | `windowsHide: true` 对 `powershell -Command` 不生效 | 加 `-WindowStyle Hidden`（`src/auto-shot.js`） |
| **自动截图按了 99 次全无效** | `keybd_event(vk, scan, 0, ...)` —— **`flags` 没有 `KEYEVENTF_SCANCODE(0x8)`，scan 参数被完全忽略**，游戏 Raw Input 认扫描码，收到裸 vk 直接无视 | 改成 `flags=8`（+`9` 处理扩展键）、`vk` 传 0，靠 scan 发键。**单键和 combo 都改了** |

**关键日志证据**（用户 `Aquamap_data/app.log`）：
```
[autoshot] 自动截图：按下 F2（113,60,0） -> ok（第 99 次，连续无效果 1/3）
```
`-> ok` 但 `连续无效果` 一直涨 = 助手说成功了、游戏没收到。

### 2. 鼠标锁定检测

`Add-Type -MemberDefinition` **装不了 struct**，抛错被 `catch {}` 吞掉 → `GetCursorInfo` 永远调不到 → 退回 `Clip` 判定 → **窗口化模式下永远返回"锁着"**。

改成 `Add-Type -TypeDefinition`（完整 C# 类 `TkCursor`，暴露静态方法 `Flags()`）。

### 3. 日志写入优化

`appLog` / `miniLog` 原来每次 `statSync` + `appendFileSync`，全是同步 IO。改成 200ms 合并的异步缓冲队列，退出前同步落盘。

### 4. 数据爬取（eftarkov.com）

**新增 `data/boss-points.json`**（BOSS 精确点位）：
- 从 `https://www.eftarkov.com/map/<mapId>` 抓 `"markers":[...]`（数据内联在 HTML 里，无需 API）
- 13 张图 → 剔除 `terminal` 后 **11 张图 / 59 个点**
- 坐标换算：像素 → 游戏坐标，用本地 `transform` + `bounds` + `coordinateRotation`
  - **关键**：`project()` 输出有偏移，必须按 bounds 投影区间做线性映射（`minPX`/`minPY` 不能漏）
  - 验证：325 个点**超界 0**

**`data/key-locations.json`** 补 `points[]`（钥匙生成位置）：
- **206 把钥匙 / 311 个点**
- `keyInfo()` 里 `spawns` 优先用这份坐标（原来只有"哪张图 N 处"）

**`data/boss-fixes.json`** 加 `icebreaker.removeBosses`：
- 上游把 Glukhar（储备站）、Killa（立交桥）、Reshala（海关）、Sanitar（海岸线）、Tagilla（工厂）**全挂到破冰船上**，已移除

### 5. 破冰船 transform（重要）

原代码：
```js
if (d.transform[2] === 3.5 && d.transform[3] === 91) { d.transform = [2,125,1.6,124.8]; }
```
上游现在给的是 `[0.2,0,0.2,0]`，**条件永远不成立** → 这段修正**四天来一直静默跳过**。

改成按 `mapId` 无条件覆盖（`src/maps-data.js`）。

### 6. 撤离点

- **删除立交桥「围栏破洞」**（游戏 1.3.x 已移除）→ `extract-fixes.json` 的 `removeExtracts`，同步删了 `extract-conditions.json` 的条件条目
- 两个测试跟着改（删除数 2→3、免背包检查去掉立交桥）

### 7. 转生 / 任务状态

| 问题 | 修复 |
|---|---|
| 点了「只识别转生后」还是认出旧任务 | `dt` 缺失的事件绕过切点（`Number(null)=0` → 条件不成立 → 保留）。改用**会话目录名的时间兜底** |
| 设切点后勾选/已完成/失败没清 | 主进程清 `questLogEvents` 切点前事件 + `broadcast({questReset})`；渲染层 `resetQuestProgress()` 清四套 Set |
| 取消勾选后日志又勾回来 | `userUnchecked` 记账 + 顶部横栏提示「请放进不想做/失败」 |
| 日志会推翻「不想做/失败」 | `applyQuestLogProgress` 里 `ignored`/`skip` 现在是最高优先级，日志一个字都不许改 |
| 转生弹窗永远不弹 | 原来只在「开启日志识别」那一刻调 `askPrestigeNotice`，识别一直开着的用户看不到。改成启动 3.5s 后也检测 |

### 8. 小地图圆角

Windows 11 的 DWM 给所有窗口默认加 8px 圆角，`transparent: true` 拦不住。加 `roundedCorners: false`。

---

## 二、未验证 / 待办（**接手先看这里**）

### 🔴 高优先级：都没等到用户回执

| # | 事项 | 状态 | 怎么验 |
|---|---|---|---|
| 1 | **自动截图 SCANCODE 修复** | 代码已改、脚本能跑，**没在游戏里验过** | 打一局看 `app.log` 有没有 `按下 F2（113,60,0） -> ok` 且 `连续无效果` **不再涨**、截图目录有新图 |
| 2 | **转生弹窗** | 已加启动检测 + 诊断日志，**用户报"还是不弹"，日志还没拿到** | 重启后看 `app.log` 搜 `[questlog]`，应该有一行 `检测到转生 source=starter` 或 `未检测到转生（批次 N）` |
| 3 | **小地图圆角** | 加了 `roundedCorners: false`，**没验证** | 重启看圆形雷达外面还有没有深色圆角框 |

### 🟡 转生检测的疑点（#2 的线索）

伪造日志后实测：
```
log_2026.11.29_20-07-08 → 6 个任务事件
log_2026.11.29_21-00-35 → 13 个任务事件
新手任务事件: 2  started@2026-11-29T14:00  started@2026-11-29T15:00
detectPrestige: prestige=true, at=2026-11-29T15:00, source=starter
```

**`detectPrestige` 单独跑是对的**。但软件里 `历史同步 52 条`（之前 51，只涨 1 条）——**说明 `scanLogRoot` 只扫到了两个伪造会话中的一个**。

`scanLogRoot(settings.logsPath, { maxSessions: 12 })` 的排序/去重逻辑值得查。如果日志里那行显示 `批次 1`，问题就在这儿。

### 🟡 Reshala 刷新点（用户反复说不准）

当前值（`data/boss-points.json`）：
```
宿舍(ZoneDormitory)      (175, 145)
新加油站(ZoneGasStation) (323, -108)
要塞(ZoneScavBase)       (110, -46)
```

**来源**：官方 `detail.spawns` 里各 zone 的平均坐标。**用户仍然说偏**。

可疑点：
- `ZoneDormitory` 的 11 个点里混了个 `(107,-48)` 的 `bot,sniper` 点，把平均值往南拉了 ~30 米
- `ZoneScavBase` 里 5 个 `categories: boss` 的点平均是 `(91,-125)`，和全部平均 `(104,-71)` 差 80 米

**下一步**：需要用户给参照物（"宿舍那个点应该在楼南侧/北侧"），或改用 `categories: boss` 的点。

### 🟡 eftarkov 像素换算有系统性偏差

对比同一位置：

| 位置 | eftarkov 换算 | 官方 zone 中心 | 偏差 |
|---|---|---|---|
| 新加油站 | (349.67, -23.72) | (323, -108) | **85 米** |
| 宿舍 | (165.85, 104.26) | (175, 145) | **42 米** |

**所以 BOSS 坐标最终用了官方 zone 中心，没用 eftarkov 换算值。**
但**钥匙点位（311 个）仍然是 eftarkov 换算的** —— 这批没做交叉验证，可能同样偏 40~85 米。**如果要精确，得找官方 locks 数据对照。**

### 🟢 待做：`terminal` 地图

`terminal`（mapId `65cc8f81a9aac3e77d0cfd3e`）的 `transform` 是 `[0.2,0,0.2,0]`，**偏移是 0**，说明上游还没标定。它的 14 个钥匙点 + 16 个 boss 点已剔除。

**等上游补 transform 后重新爬一次。**

### 🟢 待做：逐光而行 - 虚假呼叫

本地 506 个任务、`json.tarkov.dev` 官方数据里**都搜不到**这个名字（中英文、`False Call`、`信号`、`呼叫`、`仙女` 全试过）。

B 站视频标题是「逐光而行-虚假呼叫 **新仙女棒系列**」——"仙女棒"是玩家对信号枪的叫法，**任务真名可能完全不同**。

**需要用户给一个 `/task/<24位id>` 链接**，否则翻遍数据源也找不到。

---

## 三、关键文件索引

### 代码

| 文件 | 这轮改了什么 |
|---|---|
| `main.js` | 助手预热/重建、日志异步化、`applyBossPoints` 接入、切点清事件、转生诊断日志、`roundedCorners` |
| `src/auto-shot.js` | **SCANCODE 模式**（单键 + combo）、`-WindowStyle Hidden`、鼠标锁定 `Add-Type -TypeDefinition` |
| `src/maps-data.js` | `applyBossPoints()` 新函数、破冰船 transform 按 mapId 覆盖 |
| `renderer/common/map-view.js` | `resolveBossSpawns` 优先用 `detail.bossPoints` |
| `renderer/map.js` | `userUnchecked` / `showQuestNotice` / `resetQuestProgress` / `handlePrestigeResult` / `checkPrestigeOnStartup`、日志不动 ignored/skip |
| `renderer/map.html` | `#quest-notice` 顶部横栏 |
| `renderer/map.css` | `.quest-notice` 样式 |

### 数据（`data/` 被 .gitignore，改动需 `git add -f`）

| 文件 | 内容 |
|---|---|
| `boss-points.json` | **新文件**。`maps.<key>.points[]` = BOSS 精确坐标 |
| `key-locations.json` | `keys.<id>.points[]` = 钥匙生成坐标（311 点） |
| `boss-fixes.json` | 破冰船 `removeBosses` |
| `extract-fixes.json` | 立交桥 `removeExtracts: ["围栏破洞"]` |
| `extract-conditions.json` | 删了围栏破洞的条件条目 |
| `quests-dump.json` | 更新到 506 个任务 |

### 调试入口

```
Aquamap_data/app.log          ← 主进程日志（questlog / autoshot / fg / hotkey）
Aquamap_data/settings.json    ← logsPath、quests.logCutoff
<游戏>/build/logs/log_*/      ← 游戏会话日志（push-notifications_*.log 里有 new_message）
```

**日志关键标记**：
```
[autoshot] 按下 F2（113,60,0） -> ok        ← 按键是否成功（括号里 vk,scan,ext）
[autoshot] 助手已失效，重建后再按            ← 助手崩了在重建
[questlog] xxx: 检测到转生 source=starter    ← 转生检测结果（新加）
[questlog] 历史同步 N 条任务事件             ← 扫到多少事件
[bigmap] 热键 F7 已占用（游戏在前台）         ← 前台跟随是否生效
```

---

## 四、这轮踩过的坑（值得记住）

**① `catch {}` 吞掉关键错误**
鼠标锁定那个 `Add-Type` 失败被 `catch {}` 吞了，结果功能"看起来在跑"、实际一直用着不准的兜底逻辑。**写 `catch {}` 时至少留一行 log。**

**② `-> ok` 不等于成功**
自动截图助手每次都回 `ok`（键按下去了、抬起来了），但游戏根本没收到。**只有 `连续无效果` 那个计数在说实话。**

**③ 写死上游数据的值做条件判断 = 定时炸弹**
破冰船 `transform[2]===3.5` 这个判断，上游一改值就永久失效、且完全静默。**能按 id/key 匹配就别按数值匹配。**

**④ 爬了数据 ≠ 接进界面**
`boss-points.json` 第一版写好了、验证了、**但根本没被任何代码读取**，界面还在用旧逻辑。用户看到的还是错的。**写完数据文件一定要 grep 一遍有没有人读它。**

**⑤ 一个功能有多个数据源时要全部覆盖**
转生切点清了 `questLogEvents`（主进程）但没清 `quest.checked`（渲染层，用户手点的）—— 只擦了一半。

---

## 五、2026-11-30 下午：沙箱兼容模式 + 小地图形状（本轮）

### 背景

用户报「只有笔记本用户黑屏」，前一轮的兜底是「崩两次就关沙箱」，黑屏好了但带出一串问题。

**根因（不是"笔记本"这个形态本身）**：双适配器跨卡合成 + 出厂注入型常驻 DLL（NVIDIA App / OEM 控制中心）
→ GPU 进程 CHECK 失败（`0x80000003` 只是 `int3`，**任何** CHECK 失败都是这个码，不是 GPU 指纹）
→ Chromium 静默降级软件合成 → `transparent:true` 的窗口"活着但一个像素都不画"。
台式机单卡直出 + 驱动裸装，少这两环，所以永远看不到。

### 改了什么（`main.js`）

| 问题 | 修法 |
|---|---|
| `SANDBOX_FLAG` 只写不删，崩两次终身兼容模式 | 7 天过期 + 显卡指纹（`gpu-driver.json`）失效 + `--enable-sandbox` 清标记 |
| 透明降级只看 `gpu_compositing`，不看沙箱 | `shouldUseOpaqueWindows()`，三处浮窗统一 |
| **`getGPUFeatureStatus()` 启动头几秒会来回抖**（实测 13.6s 判 software、13.8s 判正常） | 改用 `getGPUInfo().auxAttributes.glImplementationParts`（`(gl=none,angle=none)` 才是真没硬件），`settleGpuInfo()` 一次性定死 |
| 已开窗口不会因合成方式变化而重建 | `rebuildMiniForOpaqueMode()`（transparent 建窗时定死，只能重建）+ closed 回调加 self 校验 |
| OCR 虚线框硬编码 `transparent:true` | 不透明模式用 `setShape` 裁成 C 形三条细带；裁不出来就放弃显示（绝不变成盖住物品名的黑块） |
| 软渲染兜底绑死 `gpuProcessCrashed`，静默降级走不到 | 去掉这个前提 |
| `rendererCrashes` 是 `createMainWindow` 局部变量，窗口重建就归零 | 提到模块级 |
| 清缓存顺手删 `Preferences`（用户态数据，不是缓存） | 不再删，只删 `Local State` |
| portable 包自动重启到 `%TEMP%` 解包副本 | `relaunchApp()` 走 `PORTABLE_EXECUTABLE_FILE` |
| `[sandbox] 已禁用` 日志永远在骗人 | 按真实状态打印 |
| `activeCount===0` 每条日志都喊"Optimus 高危" | 软件合成下必然全 false，不判 |

### 小地图形状 / 锯齿（重要，别再踩）

- **形状完全按用户设置**（`settings.miniShape`）。中间一度改成"不透明就强制方形"，结果用户连圆形都选不了（当天就报回来了）。
- 对着 2.6.3 的成品比过：`renderer/minimap.html` 的圆盘 CSS **和现在一模一样**
  （`border-radius:50%` + `clip-path: circle(50%)`），差别只在窗口是 `transparent:true`。
  也就是说**锯齿不是 CSS 的问题，是窗口裁剪（`setShape`）的台阶**。
- **实测推翻了旧结论**：`--disable-gpu`（`gpu_compositing = disabled_software`）下建一个 transparent 窗口，
  屏幕上照样是干净的红圆盘、四角透出桌面。所以"软件合成 = 透明窗口不画"是**不成立的**（至少不是普遍规律）。
  旧代码把它当条件，于是所有软件渲染的机器都白白变成方块 / 锯齿边 —— 2.6.3 从来没这么干过。
- **现在的策略**（`shouldUseOpaqueWindows`）：只认 `sandboxDisabled`（兼容模式，唯一被实测报告过不显示的场景）
  和命令行 `--mini-opaque`（逃生开关）。其余一律**透明窗口**，边缘是抗锯齿的，跟 2.6.3 一致。
- 万一真退到不透明：`applyMiniWindowShape()` 用 `setShape` 把**窗口**裁成圆，
  **按物理像素一行一条**（`1/scaleFactor` DIP，行高至少 1 DIP 防缝）。2 DIP 一条在 150% 下是 3px 台阶，一眼就是锯齿。
- 被裁之后两个角落按钮（`#mini-lockbar` / `#mini-center`）会落在圆外被切掉，
  靠 `body.opaque` 把它们挪到 `17%` 处（`renderer/minimap.html`）。
- `miniOpaque` 只用于样式微调，不决定形状；`envFields()` 保证 broadcast 和 `state:get` 两条下发路径一致。
- 验证截图：`test-artifacts/mini-shape/`（1 = 透明模式，2 = 兼容模式不透明），都是**抓屏**不是 `capturePage`
  —— `capturePage` 拍的是页面，拍不到窗口裁剪，用它判断锯齿会被骗。

### 验证

- `npm test`：1195 通过 / 1 失败（`economy.keys` 259 vs 258，**数据问题，与本轮无关**）
- `--smoke-test` / `--visual-test` / `--smoke-test --simulate-sandbox-crash` 全部跑通
- 视觉自检：不透明+圆形 → 圆形干净、四角透明；不透明+方形 → 铺满窗口
- 日志新增可观测行：`[gpu] 浮窗模式：不透明（降级）（GL=...）`、`[sandbox] 已禁用（崩溃兜底标记，7 天或换驱动后自动恢复）`

### 仍待办

- `gpu-degraded.flag` 只用于留痕，没有对应的界面提示；用户仍然不知道"我现在是软件渲染"
- 崩溃时真正定位 CHECK 要靠 `%ProgramData%\AquaMap\chromium-debug.log` 里的 `Check failed`，**目前没有自动上报**
- **launch-failed 待用户回执**：某用户三次启动全是 `[renderer] 渲染进程结束：launch-failed exitCode=18`，
  软件渲染下照样失败 → 根因是**渲染进程根本创建不出来**（沙箱/杀软/路径），不是黑屏也不是 GPU。
  已加：`launch-failed` 直接写关沙箱标记 + 自动重启；安全模式也一并关沙箱。
  下次回执要确认：① 是否出现 `[sandbox] 已禁用（崩溃兜底标记…）` 且能打开；② 若沙箱已关仍 launch-failed，
  查杀软白名单 / 是否 portable 单文件版（渲染子进程从 %TEMP% 启动，很多杀软会拦）


---

## 六、2026-12-01：OCR 识别逻辑 + 「数字文件名」+ 性能实测

### 1. 修掉「根目录一直冒出 4~6 位数字文件」（用户报的）

**根因（实测确认，不是猜的）**：`--enable-logging=file` 只对**浏览器进程**认 `--log-file`；
GPU/viz、utility 子进程拿不到路径，`logging::InitLogging` 退化成"以 PID 为文件名"，
落点是**子进程的工作目录**。

三条证据：
1. `chromium-debug.log` 里 `viz_main_impl` / `child_thread_impl` 出现 **0 次**，子进程的行全在数字文件里；
2. `cd /tmp && electron <项目>` → 数字文件全落在 /tmp，一个都不在项目根；
3. 把 `--log-file` 塞进真实 argv（不只 appendSwitch）也无效。

**顺带发现**：HANDOFF §五 里说"崩溃时靠 `chromium-debug.log` 的 `Check failed` 定位"——
而 `0x80000003` 是 **GPU 进程**的 CHECK 失败，它恰好写在那些 PID 文件里。
也就是说这套日志**一直在采、从来没被读到过**。

**修法**（`src/child-log-dir.js`，新文件）：
- 启动最早期 `process.chdir()` 到 `%ProgramData%\AquaMap\chromium-child`（纯 ASCII、不在 C:/Users 下），
  子进程继承 CWD，PID 文件落到固定位置、能翻；
- 启动时扫一遍软件根目录和该目录，删掉**确认是 Chromium 子进程日志**的残留
  （判定：名字 3~7 位纯数字 + 0 字节或首行匹配 `[pid:MMDD/HHMMSS.mmm:LEVEL:file(line)]`）；
- 目录不可用时只记日志、不抛错、不阻断启动。

**验证**：跑 `--smoke-test` 前根目录 22 个 → 后 **0 个**；新文件出现在 `chromium-child\`；
`app.log` 有 `[chromium] 子进程日志目录：…` 一行。测试 `test/child-log-dir.test.js` 11 条全过。
`.gitignore` 加了 `/[0-9][0-9][0-9]*` 兜底。

### 2. OCR 识别逻辑：汉字异体/繁体归一（准确率 95% → 99.2%）

新工具 `tools/ocr-bench.js`（`npm run bench:ocr`）—— **渲染物品名 → 真跑 PaddleOCR → 真跑匹配 → 对答案**。
`--stage=e2e --n=120` 的结果：

| | 认对 | 认错 | 未识别 |
|---|---|---|---|
| 改之前（n=40） | 38/40 (95%) | 2 | 0 |
| 改之后（n=120） | **119/120 (99.2%)** | 1 | 0 |

**根因**：`M18烟雾弹 （绿色）` 被认成 `M18煙雾弾`（`煙`/`弾` 是繁体/日文异体）。
`foldText` 只统一标点和大小写、**不认字**，于是整个名字一个字都对不上，
匹配退化成按「绿色」兜底，浮窗第一件给的是 `Camelbak Tri-Zip 突击背包（叶绿色）`——
**认错比认不出更糟**。

**修法**：`src/item-match.js` 的 `normalizeOcrConfusions` 增加 165 组「异体/繁体 → 简体」映射
（`CJK_FROM` / `CJK_TO` 两段等长字符串）。只收**单向、无歧义**的异体映射，
**不收简化字之间的形近字**（己/已、未/末、拨/拔）—— 那种强行归一会把对的字改错。
只作用于 OCR 侧，**不动 `foldText`**（搜索语义和渲染层那份副本都不能跟着变）。

剩下 1 例 `一号电池` → OCR 丢了首字变成 `号电池` → 兜底成 `五号电池`，
属于"丢字"而非"认错字"，没做 hack。

### 3. 性能实测（用户问"常搜物品放第一轮能快多少"）

16 线程 / Ryzen 7 9800X3D，5498 件物品 / 15903 个索引 key：

| 阶段 | 耗时 |
|---|---|
| PaddleOCR 引擎（截图+推理） | **avg 235~266ms**，p50 208ms，p95 408~432ms |
| 文字 → 物品匹配（**整条查价全流程**：行块候选 + 逐级探测） | **avg 0.22~0.45ms** |
| 匹配占比 | **0.09%~0.17%** |

**结论：「常搜物品放第一轮」最多省亚毫秒级（≈0.4ms，占 0.1%），用户感知不到。**
瓶颈从头到尾在引擎，不在匹配。匹配已经是"候选池复用"（`src/item-match.js` 里 `pool` 单调递减），
再优化也没有可感知收益。

### 4. 「高占用模式」可调项实测（**只测了，没实现**）

| 可调项 | 实测收益 | 代价 |
|---|---|---|
| CPU 线程数 `OMP_NUM_THREADS` 1→16 | **0%**（224ms vs 223ms，完全无差别） | 无 |
| 进程优先级 High | **0%**（225ms vs 223ms） | 无 |
| 启动即预热 OCR | 首次查价 **2713ms → 220ms** | +380MB 常驻，启动多 2.7s |
| 常驻 2 进程池 | 单次查价 **0%**；批量 12 张 **2863→1607ms（1.8x）** | +744MB |
| 常驻 4 进程池 | 批量 **2863→1146ms（2.5x）** | +1488MB |

**关键发现**：引擎是**单线程延迟瓶颈**，不是算力瓶颈 —— 加线程/加优先级一分钱都省不下来。
「高占用模式」真正能买到的只有两样：①把首次 2.7s 预热挪到启动时；②批量截图识别的吞吐（1.8~2.5x）。

### 5. 本轮新增/改动的文件

| 文件 | 说明 |
|---|---|
| `src/child-log-dir.js` | **新**。子进程日志落点 + 残留清理 |
| `tools/ocr-bench.js` | **新**。`--stage=match\|hot\|ocr\|e2e`，端到端准确率基准 |
| `test/child-log-dir.test.js` | **新**。11 条 |
| `src/item-match.js` | `normalizeOcrConfusions` 增加 165 组异体字映射；导出该函数 |
| `test/item-match.test.js` | +4 条（异体字归一、不误伤数字、表自洽、端到端） |
| `main.js` | 启动最早期调 `isolateChildCwd()`；ready 后吐 `[chromium]` 日志 |
| `.gitignore` / `package.json` | 数字文件兜底 / `bench:ocr` 脚本 |

**测试**：`npm test` 1235 通过 / 1 失败（`economy.keys` 259 vs 258，**既有数据问题，与本轮无关**）。

---

## 七、2026-12-01：大地图（F7）常驻模式

### 背景

用户问："针对 F7，可以一直隐藏，而不是按下再渲染窗口，对吧？"

**现状确实是每次重建**：`createBigMapWindow()` 每次都 `new BrowserWindow` + `loadURL('app://renderer/map.html?bigmap=1')`，
页面里再重新 `fetch` + `parse` 6MB 的 `maps-dump.json`、重建 SVG、画 686 个标记。关窗即释放。

### 实测（`npm start -- --bigmap-bench`，2560×1440）

| | 每次重建（旧行为） | 常驻（新开关） |
|---|---|---|
| 按下 → 窗口可显示 | 152~173ms | — |
| 按下 → 页面加载完成 | 170~193ms | — |
| 按下 → **地图真正可用**（686 个标记画完） | **358~394ms（均 373ms）** | **9~14ms（均 11ms）** |
| 内存 | 0（关了） | 单窗口约 **+200MB** |

**结论：常驻把 373ms 压到 11ms（省 97%），代价是一个渲染进程约 200MB。**

### 改了什么

新增开关 `bigmapResident`（**默认关**，设置页「大地图常驻内存」）：

- `dismissBigMap(reason)` 统一收起入口：常驻 → `hide()`，否则 `close()`；
  已隐藏时直接 return（`hide()` 会触发 blur，不拦会打两遍日志/广播）。
- 三条收起路径（失焦 / 焦点回游戏 / 再按一次）+ Esc 的 `bigmap:close` 全改走它。
- 隐藏时 `setBackgroundThrottling(true)`、重新显示时 `false` —— 建窗时为了"一打开就画"是关掉节流的，
  藏着还全速跑定时器就是纯烧 CPU。
- **重新显示分支必须 `startBigmapFocusWatch()`**：收起时停了监视，不重启的话常驻模式
  第二次打开后就再也"回游戏自动收起"了（这个坑是本轮自己踩出来又补上的）。
- `config:set` 里处理开关翻转：关掉时如果窗口正藏着，**立刻真关掉**释放内存。

### 验证

- `npm start -- --bigmap-bench`：重建 373ms / 常驻 show 11ms / `dismissBigMap` 后窗口仍存活 = true
- `test/bigmap.test.js` 19 条全过（新增 7 条钉住常驻语义）
- `npm test` 1239 通过 / 1 失败（`economy.keys` 259 vs 258，既有数据问题）

### 顺带加的诊断

`createBigMapWindow()` 现在打两行耗时（用户报"F7 卡"时不用再靠感觉）：
```
[bigmap] 窗口可显示 +152ms
[bigmap] 页面加载完成 +171ms
```

### 七之补：常驻的两条限制（用户 2026-12-01 追加）

> "这个隐藏的机制，只在第一次打开大地图之后才启用，并且如果过了 5 分钟没开，
>   那就关掉窗口下一次重新打开。"

拆成两条落地：

**① 不预建。** 启动时绝不提前造窗口。`createBigMapWindow()` 全项目只有 3 个调用点：
`toggleBigMap` 里 1 个 + `--bigmap-bench` 里 2 个，启动路径（`app.whenReady`）一个都没有。
`test/bigmap.test.js` 用"逐行数调用点 = 3"钉住了这条，以后谁加个启动预建会直接测试失败。

**② 藏起来 5 分钟没再打开 → 真关掉。** `BIGMAP_IDLE_CLOSE_MS`（默认 5 分钟，
可用 `TAKOV_BIGMAP_IDLE_MS` 缩短，只给基准用）：

| 时机 | 动作 |
|---|---|
| `dismissBigMap` 常驻分支（收起） | `startBigmapIdleTimer()` |
| 重新显示 / 窗口 closed / 非常驻收起 / 关掉常驻开关 | `stopBigmapIdleTimer()` |
| 计时到点 | 窗口**可见** → 重新计时（绝不关用户正在看的地图）；**不可见** → `close()` 释放 ~200MB |

效果：常驻只在"连续使用期间"生效。放着不管 5 分钟，内存自动还回去，下次按 F7 走正常重建（409ms）。

**验证**（`TAKOV_BIGMAP_IDLE_MS=1500 npm start -- --bigmap-bench`）：
```
[bench] 常驻 show() 耗时：11ms / 10ms / 12ms（平均 11ms）
[bench] 藏起 3002ms 后窗口存活 = false（期望 false）
```
`test/bigmap.test.js` 23 条全过（本轮新增 4 条钉住"不预建 / 5 分钟 / 三处清计时 / 可见就不关"）。

**顺带修的一个坑**：基准用 `app.exit(0)` 退出会留下 `running.flag` 且进程不干净退出，
残留的 electron 进程占着 `requestSingleInstanceLock`，下一次跑基准直接静默退出（日志一片空白）。
现在基准走 `app.quit()`，跑完确认 `tasklist | grep -c electron` = 0。

---

## 八、2026-12-01：2.6.5 起黑屏问题复核与启动恢复修复

> 用户要求：研究源码与交接，梳理黑屏演变，定位根因直接修复；优化只列建议、不得擅自实施。
> 本节区分历史转述与本轮可复现代码缺陷，优先于上文未经实证的“GPU/ACL 根因”结论。

### 1. 证据范围与历史演变

- 当前 `package.json` 为 2.6.7 / Electron 33.4.11。Git 起点是 11-26 的 `1a4014a`“回退到 2.6.5”基线，未包含原始 2.6.5 发布源码及版本标签；HEAD 为 `a0ac708`。当前有大量既有未提交改动，不能把它们当成发布包，也不能证明首发回归由哪一个提交引入。
- 11-22～25（2.6.5 文档记录）：至少混有两类现象。日志首次扫描 / OCR 启动抢 IO 导致主线程阻塞 17～84 秒，属于“前端等待 IPC”的假黑屏；首帧/焦点后进程 `0x80000003` 则是另一类进程异常。退出码不是 GPU 指纹。
- 11-26（Git 可查）：`480cbad` 自动切方形，`ce35f81` 改不透明；`22fa272` 撤掉 GPU 沙箱开关，5 分钟后 `7e34af8` 又恢复。之后撤强制 UI 缩放、修屏外窗口。说明当时属于试错，注释不等于已证根因。
- 11-27～28：`0903b19` / `d1c8b40` 加看门狗；`04f99cb` 把软件合成一律变不透明，引出方块/锯齿。11-30 的透明红圆盘实测已推翻“软件合成必然不画透明窗口”。
- 11-30（2.6.7 记录）：用户三次 `launch-failed exitCode=18`，软件渲染仍失败；这是 renderer 未成功启动，后续 `ERR_FAILED` 是连带失败，不等同于 GPU 进程崩溃。沙箱/安全软件/路径/策略是候选。
- 12-01：发现旧重启/沙箱参数兜底空转后改 argv + spawn。但当前代码仍有本节下列确定漏洞，导致恢复链无法闭环。
- 已查项目运行日志没有对应用户故障的原始 `Check failed` 行。`Aquamap_data/app.log` 可见正常首帧，`mini.log` 有 `crashed exitCode=2`，都不能证明双卡、DLL 注入或 ACL 就是 2.6.5 首发原因。此前“GPU CHECK”“LPAC 缺权限”的归因应降级为待证实假设。

### 2. 本轮复现并修掉的代码级根因

| 缺陷 | 直接后果 | 最小修复 |
|---|---|---|
| `cacheCleared` 只在模块内存，重启归零；子进程跳过启动清缓存 | 每轮两次崩溃都只清缓存，永远到不了关沙箱/软件渲染 | 共用已有 `cache-cleared.flag`，重启带 `--recovery-cache-cleared`（写盘失败也保留阶段），正常退出重置 |
| 启动已清过缓存分支删掉 `running.flag` 却继续运行 | 下一次异常退出不再可检测 | 继续运行保留标记，仅退出/主动交接清除 |
| `spawn` 只 try/catch，立刻 `app.exit(0)` | 异步 ENOENT/EACCES 仍杀父进程，窗口消失；失败占锁进程无窗口 | 接 `error`/`spawn`，OS 确认启动后才退出；失败恢复运行标记/锁并继续初始化；锁被别人抢到则退出避免双实例 |
| CWD 已迁到日志目录却重放相对应用入口 | 开发重启到错误目录找应用 | 源码入口用 `app.getAppPath()` 绝对路径，明确 spawn cwd |
| portable 丢掉原参数；安全模式只在父进程关 GPU | 重启丢诊断/干跑/软件渲染，安全模式子进程又走原故障路径 | 按源码/目录/portable 分流入口，保留应用参数及实际沙箱/软件渲染状态、去重重启标记 |
| 原生 `--no-sandbox` 与 `--enable-sandbox` 冲突时 JS 报开启 | 建窗透明度与实际沙箱状态不一致 | 实际关闭优先；自救重启移除冲突开启参数 |
| uiohook 加载失败 / 配置迁移在日志 let 队列初始化前写日志 | catch 内再次 TDZ 抛错，整个主模块中止，异常监听也救不回后续初始化 | 只把日志队列/计时状态前移，不改变 200ms 合并策略 |
| 默认首屏前同步 Get-Acl + icacls /T，最多 76 秒；无现场证据却递归扩大权限 | 新增长时间无窗口/假黑屏及权限副作用 | 移除默认自动改 ACL；仅 `--sandbox-diag` 异步只读查询 |
| GPU basic 响应缺 GL 字段直接判软件；双卡判断误用浮窗透明度 | 误导日志把软件渲染正常场景说成 GPU 高危 | 缺字段判未知，软件状态与透明度分离；日志输出实际浮窗模式 |

### 3. 改动范围与影响

只改 `main.js` 启动/恢复/诊断和三个测试文件（`boot-black.test.js`、`sandbox-argv.test.js`、`startup-protocol-order.test.js`）；文档更新本节与 CHANGELOG。未改地图数据、渲染引擎、任务/OCR 匹配、UI 缩放、小地图形状/F7 常驻功能、依赖或版本号。没有回退用户的既有未提交改动，也未触碰真实用户配置/标注或实际修改系统 ACL。

正常启动仍保持沙箱默认开启；仅已有故障兼容策略会关闭沙箱，安全性下降是既有兼容机制的代价，本轮不把它当永久方案。移除 ACL 自动修复后，真实权限问题需管理员根据实际拒绝访问证据处理；本轮不自动恢复此前授予的权限，避免再次擅改环境。

修复前备份：`test-artifacts/black-screen-20261201/main.before.js`、`boot-black.before.js`、`sandbox-argv.before.js`、`HANDOFF.before.md`、`CHANGELOG.before.md`。回退必须对照本轮差异，不能用 git reset/checkout 抹掉既有工作。

### 4. 验证及发布边界

- 修复前全量基线：1248 项，1246 通过 / 1 失败 / 1 跳过。既有失败是 `library-keys-only.test.js`：items 中 keys=259，keys 表=258。
- 新行为测试先红再绿：跨两个 VM 进程验证恢复推进；真实函数桩验证 spawn 同步/异步失败、成功后才退出、抢锁失败、源码/目录/portable 参数；模拟可选绑定失败/迁移触发日志 TDZ；验证启动失败继续初始化及 ACL 不默认写权限。
- 既有协议先注册后建窗、兼容浮窗形状/缩放测试继续保留；协议测试只适配 async 回调，不放松顺序不变量。
- 运行验收使用隔离配置、静默窗口、干跑按键、隔离 ProgramData 日志；正常与软件渲染通过 CDP 检查 preload/地图根节点/加载提示隐藏。兼容模式真正 spawn 到子进程，验收子进程首帧、setMap、无 fatal、smoke 自动退出；重启后原生调试端口未保留，不能冒充已检查子进程 DOM/屏幕像素。
- 最终测试数量/运行结果见本节后续验收记录。没有生成新发布 exe；现存 dist 包不会自动包含源码修复。故障用户硬件/杀软环境、portable 外壳实际解包竞争仍须发布前真机验证，不承诺零硬件回归。

### 5. 未实施的优化及建议（等待用户选择）

> **2026-12-01 更新：用户已选 #1、#3、#5 并已实施（#2 明确搁置）。实施记录见 §八.7。**
> 下面保留原始建议原文，便于对照"当时为什么提这一条"。

1. **诊断证据保全（优先）**：浏览器日志＋PID 子进程日志按运行 ID 归档，清理前摘录 FATAL/CHECK，保留明确来源；当前根目录清 PID 和两天过期可能丢证据。应只读默认、由用户控制归档/删除。
2. **统一恢复状态机**：分开 renderer launch-failed / crash / OOM / 页面加载异常 / 纯合成不可见，跨进程记录阶段与总预算；失败提供可见诊断页，不再把所有错误一概清缓存/关沙箱。当前只最小修正确定恢复漏洞，未整体重构。
3. **portable 外壳隔离**：当前 electron-builder portable 可能复用固定解包目录，旧外壳退出清理与新外壳解包可能竞争；建议独立 launcher 等父退出再启动、每次唯一解包目录，或优先发目录版。需真实 portable 包两代交接验收，不能仅凭 spawn 成功认为健康。
4. **首屏同步 IO 消除**：日志扫描、配置/数据加载分批或 worker、地图 loading 与后续初始化解耦；只挪到首帧后仍可能冻结交互。先用慢盘＋旧配置测量，不能顺手重构全链。
5. **测试升级**：替换源码字符串切片为依赖注入行为测试，补故障恢复 E2E（launch-failed、spawn 失败、用户旧配置、多屏/DPI、圆形雷达实际抓屏）；现有 smoke 只数窗口/硬退出，并不证明地图像素可见。
6. **资料库钥匙数据一致性**：修抓取/派生规则对齐 keys 表，补缺漏 1 条；保持当前失败不改断言，不与黑屏修复混做。
7. **OCR 预热/进程池与 F7 常驻调优**：沿用上文实测收益/内存代价，只做可选开关评估；本轮未改任何默认值或加入额外预热。

### 6. 最终验收结果

- 最终全量 1263 项：1261 通过、1 失败、1 跳过；对比修复前 1248 项，仅新增 15 条通过，唯一失败仍是钥匙数据 259 vs 258，没有新增失败，也没有删/放松该断言。
- 四个启动相关文件 41/41 通过。`node --check main.js` 与主进程/本地依赖内存编译通过（582387 字节，仅编译验证，不是发布包）。
- 隔离运行回归 3/3 完成：正常、软件渲染两条 DOM 均 13133 节点、map-root 5 个子节点、preload API 可用、加载提示隐藏；兼容重启子进程首帧/setMap/自动退出日志确认。未发现 fatal/renderer:error。
- 机器可读证据：`test-artifacts/black-screen-20261201/test-results.json`、`runtime-results.json`。当前默认运行也处于软件合成，因此本轮不能代替硬件加速或故障笔记本的像素验收。
- 发布前最低要求：从修复源码打目录测试包，故障机器正常配置＋原有配置复测首屏/拖动/切图/F7/雷达/OCR；有黑屏再保全本次 app.log 和 Chromium/PID 日志原文，先区分进程创建失败、进程崩溃与合成不可见，禁止只凭退出码再次改 ACL 或默认废 GPU。

### 7. 2026-12-01 下午：按用户选择实施 #1 / #3 / #5（#2 搁置）

用户看过优化清单后选择 1、3、5（"1235"，随后明确"2 先搁置"）。本节记录实际落地内容。

#### #1 诊断证据保全 —— **已实施**

- 新文件 `src/diag-archive.js`：`archiveRunEvidence()` / `pruneArchives()` / `pickInteresting()` / `copyTail()` / `collectEnv()`。
- 接入点 `main.js` 的 `isolateChildCwd({ beforeSweep })`：归档发生在**任何清扫之前**（原先根目录全删、目标目录按 2 天删，正是这两步把崩溃现场吃掉的）。
- 产物：`Aquamap_data\diagnostics\<YYYYMMDD-HHmmss>\{summary.txt, app.log, chromium.log, child-<PID>.log}`
  - `summary.txt` 里区分三段：app.log 关键行 / chromium.log 关键行 / **子进程日志关键行**（`Check failed` 的真出处，历史上从未被读过）。
  - 运行环境只记平台、系统版本、Electron/Chromium/Node、是否打包/portable、兼容模式、软件渲染、GL 实现；**不采集用户名、机器名**。
- 容量：app.log 8MB、chromium 512KB、单个子进程日志 256KB（一律只留尾部且不从半行开始）；默认保留最近 5 份，更早直接删（用户要求：不进回收站）。
- 开关：`--keep-diag=N`；app.log 小于 512 字节（干净启动）时不制造空目录。
- app.log 里会打一行 `[diag] 上次运行的证据归档：<路径>（summary.txt 里是结论）` —— 用户只要发这个目录，不用再去 ProgramData 里翻 PID 文件。

#### #3 portable 外壳隔离 —— **部分实施（我们自己的那一层）**

- `launcher/Program.cs`：启动前用 `GetProcessesByName` 等待上一代同名进程退出（**最多 8 秒**，超时照常启动并留痕），结束时校验 `electron.exe` 可读、0 字节给出"解包未完成"提示。
- 编译通过：`dotnet build -c Release`，0 警告 0 错误。
- **仍未解决（须真机验证）**：electron-builder portable stub 内部的"固定解包目录 + 退出时清理"竞争发生在我们的启动器**之前**，C# 启动器管不到。彻底解决需要换打包方式（见 §八.5 第 3 条），本轮刻意没动打包配置 —— 改了没法在本机验证，风险大于收益。

#### #5 测试升级 —— **已实施（本轮范围内）**

- `test/diag-archive.test.js`（10 条）：真实临时目录 + 真实文件，覆盖"0 字节 PID 日志不归档""大文件只留尾部且不从半行开始""保留 N 份""同秒两次归档不覆盖""目录不可写不抛异常""不采集用户名/机器名"。
- `test/launcher-guard.test.js`（5 条）：锁死"必须等待上一代""等待必须有上限""异常不致命""启动前校验可读""不弹黑框"。
- `test/child-log-dir.test.js` 新增 2 条：**钩子必须在清扫之前执行**（这条是把崩溃现场被删的历史 bug 钉死的）、钩子抛异常不影响清扫与切目录。
- 全量：**1280 项 → 1278 通过 / 1 跳过 / 1 失败**，唯一失败仍是既有钥匙数据 259 vs 258，与本次无关；新增 17 条全部通过。

#### 未做

- **#2 统一恢复状态机**：按用户要求搁置，恢复链维持本轮上午的最小修复形态。
- #4 首屏 IO、#6 钥匙数据、#7 OCR/F7 调优：用户未选，未动。

### 8. 2026-12-01 傍晚：沙箱仍失败时的可见横幅 + 跨进程恢复台账

用户要求："假如沙箱依旧报错，在打开软件后出现横幅，表明出错。" 这一条不是又一次自动修复，
而是承认**代码已经到不了那一步**：关沙箱都救不回来时，必须让人看见原因，而不是又一块黑屏。

#### 为什么需要台账（recovery-state.json）

自救链每一级都在模块级变量里记"这一级走过了"，但**变量在重启后归零**。所以"上一轮到底走到关沙箱没有"
在新进程里是未知的 —— 没有它，新进程要么重复自救（刷屏重启），要么什么都不说（黑屏）。
本轮加了一份纯文本台账：`<USER_DATA_DIR>/recovery-state.json`。

- 字段：`stages`（各阶段最近一次原因与次数）、`lastReason`、`updatedAt`；24 小时内有效（`RECOVERY_KEEP_MS`）。
- 写入点：`launch-failed`（沙箱开／关两个分支）、`rendererCrashes >= 2` 的清缓存、关沙箱、软渲染三级、
  `relaunchApp` 的 spawn 失败（`relaunch-failed`）、以及"上次没画出首帧就死"。
- 清除：仅在 `mainWin.once('ready-to-show')` 之后清 —— 即**真的画出界面了**才算自救成功。
- 读不出／写不进一律当成"没有台账"，绝不因为台账异常再制造一次启动失败。

#### 横幅（两类，只在真出问题时出现）

判定逻辑在 `sandboxTrouble()`，只返回两种码，不做模糊推断：

| 码 | 触发条件 | 用户看到的意思 |
| --- | --- | --- |
| `launch-failed-sandbox-on` | 上次 `launch-failed` 且当时沙箱还开着 | 系统不让创建渲染进程，我们下次会自动关沙箱再试 |
| `sandbox-off-still-fails` | 上次 `launch-failed` 且沙箱**已经关了** | 关沙箱也没用 → 杀软/组策略在拦，需要加白名单 |

- 文案写在 `renderer/map.js` 的 `SANDBOX_TROUBLE_TEXT`，含"是什么/为什么/怎么办"三段，避免只丢一个错误码。
- 横幅是红色危险样式（`.sandbox-banner.sb-danger`），`role="alert"`，可关闭，带**打开诊断目录**按钮。
- 数据通路：`envFields()` → `sandboxTrouble` → 渲染进程 `applyMainState()` → `showSandboxTroubleBanner()`。
- 新增 IPC `diag:open`（`preload.js` 暴露为 `openDiagnostics()`）：打开 `diagnostics/<最新一份>`，
  没有归档就退回 `USER_DATA_DIR`。用户不必知道 ProgramData 路径。
- 横幅**只在这一轮**显示，不阻塞操作、不弹模态框、不影响地图加载。

#### 顺带修掉的测试回归

加了台账写入后，两处 vm 行为测试的沙箱缺 `noteRecoveryState` 直接 `ReferenceError`；
`boot-black.test.js` 里"launch-failed 后没自动重启"那条还因为切片窗口太窄而误报。处理方式：

- 两个 harness 补 `noteRecoveryState` 桩（`sandbox-argv` 里顺带断言"自救失败必须写台账"）。
- 切片窗口 2600 → 4000，并把那条断言**拆细**：launch-failed 分支内必须**立刻** `relaunchApp({ sandbox: true })`
  且不得含 `setTimeout(`；降级链的裸 `relaunchApp()` 单独断言。比原来"窗口里出现 relaunchApp() 就算过"更严。
- `main.js` 里那几行重复注释顺手合并（原文案把"系统不让创建进程"说了两遍）。

#### 判定逻辑修正（实施中发现）

`sandboxTrouble()` 原先按 `stage` 拆成两条分支：B（`stage !== 'sandbox'`）+ C（`stage === 'sandbox' && failures > 0`），
本意是区分"关沙箱没试成功"和"试过了仍失败"。枚举全组合后发现两个洞：

| 台账 | 沙箱 | 旧判定 | 应为 |
| --- | --- | --- | --- |
| `reason=relaunch-failed, stage=cache` | 已关 | **null（不说）** | 提示换方向 |
| `reason=crash-before-first-frame`（无 stage） | 已关 | **null（不说）** | 提示换方向 |

原因：`reason` 的取值远不止 `launch-failed` / `render-crash`（还有 `relaunch-failed`、`crash-before-first-frame`），
而 `stage` 只是"最近一次自救走到哪一级"，拿它枚举就必然有洞。用户遇到这两种情况时既没有横幅也没有诊断入口 —— 比弹错更糟。

改法：条件从"按 stage 枚举"改为"按事实判定"，只问两件事 ——**有没有真失败过**、**沙箱是不是已经关了**。
矩阵验证：`failures=0` 一律不提示（新装、用户手动开兼容模式但没崩过，不该一上来挂红条）；
沙箱开着时只有 `launch-failed` 提示（其余失败还有"关沙箱"这一级没试，不到打扰的时候）。

#### 验证

- 新增 `test/sandbox-trouble.test.js`（10 条，真实函数体在 vm 里执行，不是搜关键字）：含上表两条漏判的回归用例、
  "旧台账（>24h）不当作这一次"、"台账损坏当没有"、"没失败过不吓人"。
- `boot-black.test.js` 21/21、`sandbox-argv.test.js` 14/14、`child-log-dir` / `diag-archive` / `launcher-guard` 全绿。
- 全量 `npm test`：**1290 项 → 1288 通过 / 1 跳过 / 1 失败**；唯一失败仍是既有 `library-keys-only`
  数据问题（keys 259 vs 258），与本次改动无关，也未改其断言。
- 未新增依赖、未改打包配置、未改版本号。

#### 仍未解决

- `dist` 里的 exe 不含本次修复，必须在修复源码上重打目录测试包才能验证横幅。
- 横幅的**视觉效果**只在源码层与本机 DOM 结构上验证过，故障机器上的实际观感（多屏/DPI/游戏全屏）仍需真机确认。

---

## 九、2026-12-01：自动更新（发布形态改为目录版 zip）

### 9.1 先厘清的三件事

| 问题 | 结论 | 依据 |
| --- | --- | --- |
| 能不能用 `NepPure/tarkov-offline-map` 当更新源？ | **不能** | 那是原作者的仓库，用户没有写权限，发不了 Release |
| 能不能继续发 portable 单文件？ | **不能**（若要自动更新） | portable 每次启动把自己解压到临时目录，没有"可就地替换的程序目录" |
| 谁来执行替换？ | **必须是外部进程** | 实测：改名运行中 exe = OK、把新 exe 挪进去 = OK、**旧进程活着时删 `.old` = EPERM** |

结论：只发**目录版 zip**（用户 2026-12-01 确认），自动更新指到**用户自己的** GitHub 仓库。

### 9.2 四层结构

```
src/update-check.js   纯逻辑：解析/比较版本、挑资产、抓 SHA256、流式下载（不落半成品）
src/update-apply.js   纯逻辑：读 zip、解压到暂存、算替换计划（写哪些/删哪些/保护哪些）
updater/Program.cs    外部替换器（.NET 8 单文件）：等父进程退出 → 铺文件 → 删弃用 → 重启
main.js               IPC + 状态机 + 排期；renderer/map.js 只负责显示
```

**关键约束：更新器不能就地运行。** 它自己也在程序目录里，替换时要覆盖同目录的文件 ——
所以 `applyUpdateAndRestart()` 先把它复制到 `<USER_DATA_DIR>/updates/runner/` 再 `spawn`，
然后把 `Write/Remove/Keep/WaitPid/Launch/Version` 写成 `plan.json` 交给它，自己 `app.exit(0)`。

### 9.3 联网边界（这是本项目最敏感的约定）

- `settings.autoUpdateCheck === false` → **后台检查直接 return，连 http 请求都不发**；
  `scheduleUpdateCheck()` 连定时器都不建。
- 手动点「检查更新」仍然会联网 —— 那是用户明确要求，`checkForUpdates({ manual: true })` 绕过开关。
- 检查排在 `ready-to-show` 之后，内部再延 8 秒；6 小时内不重复请求（`settings.lastUpdateCheckAt`）。
- README 里"运行时零网络请求"的表述已同步改掉（否则就是骗人）。

### 9.4 实施中修掉的真漏洞（都出在"边界"上，不在正常路径）

| 漏洞 | 症状 | 修法 |
| --- | --- | --- |
| `isProtected('/etc/passwd') === false` | POSIX 绝对路径被 `^\/+` 剥成"正常相对路径"，可被恶意 zip 写到根盘 | **先**判前导斜杠，再归一化；归一化后仍以 `/` 开头也拒 |
| `extractTo` 命中穿越时 `return` | 已写入的前几个文件留在暂存区，下次 apply 拿混合目录算出错误计划 | 改 `throw` + 统一 `catch` 里 `rmSync` 暂存区 |
| 发布页地址写死两份 | 换仓库只改一处 → 检查走新仓库、兜底链接指老仓库 | `main.js` 改取 `updateCheck.RELEASES_PAGE`，`update-check.test.js` 钉住"不得再写死第二份" |

版本比较的两个真实坑（都有测试）：`2.6.10 > 2.6.9`（字符串比会反）、
`2.6.6测试版 < 2.6.6`（中文后缀必须识别为预发布，否则永远不提示正式版）。

### 9.5 验证

- `test/update-check.test.js` 15 条、`test/update-apply.test.js` 13 条、`test/update-wiring.test.js` 11 条，全过。
  第三组专治"某一层漏接线"：IPC 注册 / preload 桥接 / HTML id / `settings-live` 绑定 / `extraResources` / CI 步骤 / portable 残留。
- 更新器端到端（手工）：替换 `app.asar` ✅、落新文件 ✅、删旧 dll ✅、`Aquamap_data/settings.json` 原样 ✅、等父进程退出 ✅、exit 0 ✅。
- 恶意计划：覆盖用户数据 → 拒；`../escaped.txt` → 拒；`C:/Windows/Temp/evil.txt` → 拒；exit 3。
- 自产 zip 用 Windows 原生 `Expand-Archive` 解过（中文名/子目录/二进制都完好）。
- 全量 `npm test`：**1329 项 → 1327 通过 / 1 跳过 / 1 失败**（仍是既有 `library-keys-only` 259 vs 258）。

### 9.6 换仓库只改一处

```bash
AQUAMAP_UPDATE_REPO=你的用户名/仓库名 npm run dist
```

CI 里已经自动传 `${{ github.repository }}`，fork 后不用改代码。
常量在 `src/update-check.js` 顶部（连同"为什么是这里"的注释）。

### 9.7 仍未完成（需要用户配合）

1. 用户建好自己的 GitHub 仓库、发出**第一个 Release**（zip + 正文里的 SHA256）之后，
   「检查更新 → 下载 → 自动替换」才能真正跑通一遍。在那之前只能验证到"各层单独正确"。
2. 首次发布建议先在旧目录旁边解压新版手动试一次，确认 `Aquamap_data` 没被动过。
3. 更新器尚未做签名（和主程序一样）；SmartScreen 会在替换后的新 exe 上再提示一次。

### 9.8 2026-12-01 下午：代码已上传到 `haipengw18/Aquamap`

**仓库现状**

| 项 | 值 |
|---|---|
| 地址 | `https://github.com/haipengw18/Aquamap` |
| 默认分支 | `main`（本地也从 `master` 改名过来，对齐 CI 触发条件） |
| 上传结果 | 391 文件 / 7.29 MB，无二进制、无用户数据、无构建产物 |
| 本地↔远程 | 完全同步（`1be5718`） |

**合并方式**：仓库是网页端建的，已有 2 个提交（31 字节占位 README + 未改模板的
FUNDING.yml）。它和本地历史无关，用
`git merge origin/main --allow-unrelated-histories -X ours` 接入，
**没有强制推送**——那 2 个提交仍在历史里，只是文件内容以本地完整版为准。

**改了什么（唯一会静默坏掉的点）**：`src/update-check.js` 的 `DEFAULT_REPO`
从 `NepPure/tarkov-offline-map` 改成 `haipengw18/Aquamap`。指错的后果不是报错，
而是**永远收不到自己发的更新**，且日志里看不出异常。

**有意没改的**（区分"功能性链接"与"署名"）：

| 位置 | 内容 | 为什么保留 |
|---|---|---|
| `LICENSE` | `Copyright (c) 2026 NepPure` | MIT 要求保留原始版权声明 |
| `CHANGELOG.md` | 上游历史 Release 链接 | 那是上游的版本记录，不是我们的 |
| 关于弹窗 `#about-repo` | 「原项目地址」→ NepPure | 二次开发的出处，删了就是抹署名 |

配套：关于弹窗新增「本项目地址」`#about-myrepo`，与「原项目地址」并存。
`test/update-wiring.test.js` 末尾加了 3 条守卫测试钉住上面这些判断。

**推送时踩到的坑**：细粒度 PAT 只给了「仓库角色 admin」并不够——
API 的 `permissions: {admin:true}` 返回的是**用户在该仓库里的角色**，
不代表 Token 的授权范围。真正需要的是 Token 上的
**Contents: Read and write** 和 **Workflows: Read and write**
（后者因为要新建 `.github/workflows/build.yml`）。
缺权限时 git 报 `remote: Write access to repository not granted.`，
而 API 探测响应头会给出准确答案：`x-accepted-github-permissions: contents=write`。

**下一步（用户侧）**

- [ ] **仓库改成 Public**。私有仓库下匿名调
      `api.github.com/repos/.../releases/latest` 返回 404，和"网络断了"同一个错误码，
      自动更新会彻底失效；私有 Release 的附件外人也下载不了。
      改法：Settings → Danger Zone → Change visibility → Public。
- [ ] 打 tag `v2.6.8` 触发 CI 发布，跑通 9.7 第 1 条。

