# AGENTS.md — 给 AI 的施工图

> 这份文件是给**接手这个项目的 AI**（包括下一个我）看的：要改什么，去哪儿改，哪儿不能碰，怎么验。
> 人类看的是 `README.md`（88 KB，别整份读）和 `CHANGELOG.md`（每个版本的改动理由）。
>
> **读这一页 ≈ 省下 20 万 token。** 先看完再动手，别先 `cat` 源码。

---

## 0. 三条铁律（省钱的）

1. **永远不要 `Read` `data/*.json`**。`maps-dump.json` 6.2 MB、`economy-dump.json` 8.5 MB，
   一次读进来就是几十万 token，而且九成内容你根本用不到。要查结构就用脚本摘要：
   ```bash
   node -e "const d=require('./data/maps-dump.json'); console.log(d.maps.map(m=>m.detail.name))"
   # 或 python -c "import json; ..." —— 只打印你要的那几个字段
   ```
2. **不要整份读 `main.js`（230 KB）、`renderer/map.js`（221 KB）、`map-view.js`（149 KB）、`library.js`（115 KB）**。
   先 `grep -n "函数名"` 拿到行号，再用 `Read` 的 `offset/limit` 读那一段。
3. **测试只跑相关的那几个文件**。`node --test test/xxx.test.js`。
   全量 `npm test` 有 698 项、输出几千行，除非改的是公共模块，否则没必要。

---

## 1. 这是什么

Electron 桌面程序（对外名 `淼图-Aqua Map` / 包名 `tarkov-offline-map`），《逃离塔科夫》的**离线**交互地图：
读游戏日志自动切图、读截图文件名里的坐标定位玩家、画撤离点/钥匙锁/Boss/物资/任务点，
外加资料库（物品价格、钥匙、Boss、藏身处）、OCR 查价浮窗、雷达小地图、局域网联机。

三个进程/层：

| 层 | 目录 | 干什么 |
|---|---|---|
| 主进程 | `main.js` + `src/` | 读日志、读截图、算索引、开窗口、所有 IPC、写 `app.log` |
| 渲染层（主地图） | `renderer/map.js` + `renderer/common/` | 画地图、标记、信息卡、图例、任务侧边栏 |
| 渲染层（资料库） | `renderer/library.js` | 物品/价格/钥匙/Boss/任务线等表格页 |
| 雷达 | `renderer/minimap.js` | 圆形小地图，复用 `common/map-view.js` |

数据是**快照**（`data/*.json`），由 `tools/fetch-*.js` 从上游（kaedeori / tarkov.dev）抓取。

---

## 2. 按需求找落点（最常用的一张表）

| 用户说什么 | 改哪里 |
|---|---|
| **进图不切图 / 认错图 / 认不出新图** | `src/constants.js`（`BUNDLE_TO_RAIDCODE`、`RCID_TO_RAIDCODE`、`RAIDCODE_TO_MAPKEY`、`RAIDCODE_TO_MAPID`）→ `src/parsers.js` 的 `parseLogLine`/`resolveRaidCode` → `src/maps-data.js` 的 `getByRaidCode` → `main.js` 的 `applyLogEvent` |
| 日志根本没读到 / 会话目录换了 | `src/log-watcher.js`（`SESSION_DIR_RE` 在 `src/constants.js`） |
| **地图上的标记**（多画/少画/位置不对） | `renderer/common/map-view.js` 的 `#buildMarkers()`；分组颜色/图例在 `MARKER_GROUPS`（同文件顶部） |
| **点标记弹出的左上角信息卡** | `renderer/map.js` 的 `showInfoCard()`（通用）、`showQuestCard()`（任务点）、`fillKeyAcq()/keyAcqHtml()`（钥匙锁） |
| **钥匙：获取方式 / 地图内刷新点** | 数据 `src/key-spawns.js`；主进程 `main.js` 的 `ensureKeySpawnIndex()` + `keyInfo()`；卡片 `renderer/map.js` 的 `keyAcqHtml()`（连线数据 `keyLinkFor()`）；地图上的虚线 `map-view.js` 的 `setKeyLink()`；资料库 `renderer/library.js` 的 `keyExtraHtml()` |
| 钥匙"开哪些门" | `src/key-usage.js`（`buildUsageIndex`，注意车尾箱的 key 字段不可信） |
| **钥匙有多个用途，想一处一处切过去** | 卡片 `renderer/map.js` 的 `keyAcqHtml()`（用途行 + `data-use-next`）→ `jumpToUsage()`（同图 `focusWorld` / 跨图 `pendingKeyCard` + `api.gotoMap`）→ `applyPendingKeyCard()`；完整标记靠 `map-view.js` 的 `lockMarkerAt()` |
| **图例**（显示/隐藏、只看图标不要文字） | `renderer/map.js` 的 `renderLegend()`（约 330 行起）+ `map-view.js` 的 `setMarkerToggles()` / `setLabelToggles()` |
| 楼层下拉 / 自动选层 | `renderer/map.js` 的 `renderFloorPicker()`；楼层判定 `map-view.js` 的 `floorAtPoint` / `#markerFloorLayer` |
| 玩家箭头 / 轨迹 / 跟随 | `main.js` 的 `applyPosition()`；`map-view.js` 的 `#centerOnPlayer()`、`shouldRecenterOnPosition()` |
| **地图手势**（右键标点 / 中键拖动 / 尺子 / 手动标注） | `map-view.js` 的 `#bindEvents()`；右键标点 `setRightPin` / `#renderRightPin` / `#buildRightPin`；尺子 `#mapClick` / `#renderMeasure`；标注 `#drawStart`…`#drawEnd` |
| 截图定位不准 | `src/parsers.js` 的 `parseScreenshotFilename` + `src/projection.js`（坐标口径：x 东西、z 南北、y 高度） |
| **任务侧边栏 / 任务线 / 进图要带** | `renderer/map.js`（`quest*` 一堆函数）+ `renderer/common/quest-filter.js` / `quest-lines.js` / `quest-graph.js` |
| **资料库某个页签** | `renderer/library.js`（每个页签一个 `renderXxx`）；数据接口在 `main.js` 的 `ipcMain.handle('keys:info' | 'hideout:facilities' | ...)` |
| OCR 查价浮窗 | `src/ocr-*.js` + `main.js` 的 `findItemsByText()`；匹配规则在 `src/item-match.js` |
| 雷达（小地图） | `renderer/minimap.js` + `main.js` 的 `mini:*` IPC + `src/mini-geometry.js` |
| 房间联机 | `src/room-client.js`、`server/`、`main.js` 的 `room:*` |
| 设置页 | `renderer/map.js`（`#set-*` 一堆）+ `renderer/common/settings-live.js`（`LIVE_FIELDS`：改哪个键即时生效） |
| 自动截图 / 自动开图 / 提示音 | `src/auto-shot.js`、`src/auto-show.js`、`src/raid-alerts.js` |
| 数据抓取 | `tools/fetch-*.js`（每个数据文件一个脚本） |

---

## 3. 数据文件地图（**只查字段，别读全文**）

| 文件 | 大小 | 里面是什么 | 谁在用 |
|---|---|---|---|
| `data/maps-dump.json` | 6.2 MB | `maps[]`，每张图的 `detail`：`locks`（钥匙锁）/`extracts`（撤离点）/`transits`/`bosses`/`spawns`/`lootContainers`/`lootLoose`/`switches`/`hazards`/`layers`（楼层）/`svgPath`/`tilePath`/`transform`（投影） | 地图、钥匙、Boss、物资 |
| `data/economy-dump.json` | 8.5 MB | `items`（5498 件，`types` 含 `keys` 的就是钥匙）、`keys`、`traders`、`ammo`、`gear`、每件的 `p.regular/pve` 价格 | OCR 查价、资料库、钥匙获取方式 |
| `data/market-dump.json` | 0.8 MB | `barters`（交换配方，按 `reward` 反查"怎么获得"）、`crafts`、`hideout.modules` | 钥匙页、藏身处 |
| `data/quests-dump.json` | 0.9 MB | `tasks`（含 `objectives`、`requires`）、`items`、`maps`、`traders` | 任务侧边栏 |
| `data/bosses-live.json` | 1.0 MB | Boss 刷新点，**每天被 `npm run update:bosses` 整份覆盖** | Boss 标记 |
| `data/manual-extracts.json` | 5 KB | **人工补录**的撤离点/转移点（上游有缺漏） | `maps-data.applyOverlay` |
| `data/boss-fixes.json` | 2 KB | Boss 归属纠错（上游把 Boss 挂错图） | `maps-data.applyBossFixes` |
| `data/extract-conditions.json` | 7 KB | 撤离条件（D-2 拉闸、绿信号弹开门…） | `applyExtractConditions` |
| `data/requirements-dump.json` | 57 KB | 任务物品需求（带 `foundInRaid`） | OCR 浮窗"该卖还是该留" |
| `data/task-guides.json` | 2.3 MB | 中文 Wiki 攻略快照 | 任务详情卡 |
| `data/season-documents.json` | 197 KB | 赛季文件刷点 | 地图标记 `season:*` |
| `data/storylines.json` | 166 KB | 剧情线 | 剧情图钉 |
| `data/maps/*.svg` | — | 底图（矢量） | 有 SVG 的图 |
| `data/tiles/**` | — | 瓦片底图（实验室/迷宫/破冰船没有 SVG） | `src/tiles.js` |

**关键原则**：`maps-dump.json` / `bosses-live.json` 会被抓取脚本**整份覆盖**。
所以**人工修补永远不要改这两个文件**，一律写 overlay 文件（`manual-extracts.json` / `boss-fixes.json` /
`extract-conditions.json`），由 `src/maps-data.js` 的 `load()` 在加载时合并。

**商人中文名**（`普拉波`→`俄商`、`灯塔守望者`→`灯塔商人` 这种）定义在**抓取脚本**里：
`tools/fetch-quests.js` 的商人名表 + `tools/fetch-economy.js` 的 `TRADER_ZH`。
改完还要同步改两份 dump（任务栏读 `quests-dump`、资料库读 `economy-dump`），
否则下次 `npm run fetch:quests` / `fetch:economy` 会把旧名写回来。

---

## 4. 踩过的坑（别踩第二遍）

1. **活动变体图和主图共用 `detail.key`。**
   `halloween-factory.key === 'factory'`、`halloween-laboratory.key === 'the-lab'`。
   `maps-data` 的 `byKey` 是"主图优先"（否则普通工厂会被识别成工厂疫区），
   所以**要落到变体图必须走 id**（`RAIDCODE_TO_MAPID` + `getByRaidCode`），查 key 永远拿不到。
2. **活动图的 raidCode 和主图不是一个码。**
   工厂疫区在日志里是 `scene preset path:maps/factory_event_preset.bundle rcid:factory_event`、
   `Location: factory_event`；主图是 `factory4_day`。新增活动图时先看
   `userData/app.log` 里的 `UNKNOWN map bundle:` 那行，把 bundle/rcid 补进 `constants.js`。
3. **日志时间戳是本地时间**，别拼 `'Z'`（拼了会偏 8 小时，导致"启动时回放历史进图行把当前定位清掉"）。
4. **会话目录名的小时不补零**（`log_2026.10.01_8-10-34_...`），`SESSION_DIR_RE` 已放宽，别再收紧。
5. **车尾箱锁的 `key` 字段不可信**（上游索引错位，一把工厂钥匙被挂到 30 个车尾箱上），
   `src/key-usage.js` 的 `trustTrunkLock` 已过滤。
6. **Boss 纠正层必须在每日覆盖层之后跑**（`applyBossOverlay` → `applyBossFixes`），否则第二天白改。
7. **userData 不在 AppData**，在 exe 旁边的 `tarkov-offline-map-temp/`
   （`settings.json` / `annotations.json` / `app.log` / `mini.log` 都在里面）。
   真机排障第一站：`tarkov-offline-map-temp/app.log`。
8. **钥匙刷新点只有 102/259 把有**（`lootLoose` 里有坐标的那些）。其余刷在夹克/抽屉/保险箱这类**容器**里，
   上游 `lootContainers` 只有容器类型+坐标、**不带物品信息**，所以"某把钥匙在哪几个夹克"数据里根本不存在。
   这种情况**不许编坐标**，要写清"未收录"并给替代方案（本项目就是这么做的，见 `keyAcqHtml`）。
9. **中键拖动必须 `preventDefault()`**，否则 Chromium 会进"自动滚动"模式：地图不动、光标变成四向图标。
   而且中键松手**不能**走"单击取点"那条路（`wasMiddle` 分支直接 return），否则尺子会莫名其妙落点。
   同一处还有：覆盖层换 svg（`#resetOverlay()`）时，凡是用"key 没变就只改 transform"缓存的层，
   必须把 `xxxKey/xxxNode/xxxLayer` 一起清空 —— 不清的话它只会去改一个已经脱离文档的旧节点，
   表现是"点了没反应 / 画出来的东西突然消失"（右键标点踩过）。
10. **任务图层是两个兄弟节点，不是嵌套**：区域面在 `g.quest-layer`，地点小框/刷新点圈在
    `g.quest-mark-layer`（层序压在物资点之上）。写选择器一律按容器走
   （`.quest-mark-layer .quest-dot`），别写 `.quest-layer .quest-dot` —— 后者永远匹配 0 个，
   而且不会报错，只会让"点地图上的点弹详情卡"这类断言整片红（`verify-quests.js` 踩过）。
11. **验收脚本里"点两次抵消"是空操作**：`c.click(); c.click();` 想"归零"某个 chip 是无效的
   （状态本来就开着时等于没点）。要按 `classList.contains('active')` 有条件地单击一次。
   踩坑现场：出厂配置 `main.js` 的 `quests.checkedOnly` 默认 **true**（只看已勾），
   验收没关掉它 → 列表恒空 → `#quest-stat` 显示"本图 0 个"、16 条依赖列表的断言全红。
12. **`app://` 协议处理器不许同步读盘**：地图瓦片、图标、代码全走 `protocol.handle('app')`。
   缩放时渲染层一口气请求几十上百张瓦片，`fs.readFileSync` 会让主进程一张张同步读 ——
   实测滚 20 次滚轮 = `[lag] 主进程事件循环卡了 3007ms`，用户看到的是"滚一下整窗失灵几秒"。
   用 `await fs.promises.readFile()`；缓存头也别一律 `no-store`（见 `assetCacheControl`）。
13. **IPC handler 里不许同步写盘**：`config:set` 是"勾选任务 / 切筛选 / 开合面板 / 拖透明度"
   **每一次交互**都会走的路径，而配置/state 落在用户选的盘上（机械盘、网络盘、杀软实时扫描）。
   一次 `writeFileSync` 就能把主进程卡 1 秒，**整个窗口的鼠标键盘全排队** ——
   用户描述成"点一下整台机器卡死一秒，然后自己好了"，且跟点哪儿、雷达开不开都无关。
   落盘一律"合并 + 异步"（`saveSettings`/`settingsPump`），退出时 `flushSettingsSync()` 兜底。
14. **排查"卡"的第一站是探针，不是猜**：`app.log` 里 `[lag] 主进程事件循环卡了 XXXms`
   （主进程被同步调用拖住）、`[lag] 渲染层长任务 XXXms`（渲染侧）、`[slow] ipc <通道> XXXms`
   （某个 IPC 处理慢，`config:set` 还会补一行分段）。有这三行就能直接定位到哪一侧、哪一步。
15. **改 `main.js` 别用 python 文本模式写回**：Windows 上 `io.open(p,'w')` 会把整份文件写成
   CRLF，而 `test/*.test.js` 里有一批"按 `\n}\n` 切函数体"的断言会集体红（这次一次红了 11 条）。
   要写就用 `fs.readFileSync/writeFileSync` 配 `utf-8`，或者写回后 `\r\n → \n` 过一遍。
16. **"某个操作卡"先量那个操作，别量你以为的元凶**：用户报"手动展开任务卡顿"，一口咬定是任务线
   —— 把任务线整块摘掉（`renderer/map.js` 的 `QUEST_LINE_DETACHED = true`）之后**照样卡**。
   实测才知道：手动展开任务行 0.2ms、开合任务栏 0.1ms、展开线头 0.2ms（都不卡），
   卡的是"整表重画"（勾选/切筛选/点任务线节点定位，55~95ms）和**启动后 20 秒内那 7 次主进程冻结**
   （合计 11.7 秒）。复现条件是**用户自己那份 `settings.json`**（38 勾选 / 98 已完成 / 32 条线展开 /
   分组关 / 连线图视图）—— 干净配置在这台机器上复现不出来，这一点 CHANGELOG 里已经写过两次了。
17. **启动路径上的同步重活一律当 bug 处理**：`dirSizeBytes()` 用 `readdirSync + statSync` 数
   18000 个文件 = 1839ms 冻结（删文件本身早就是异步的，卡的是"删之前算大小"）；
   为了取一个 `fetchedAt` 把 6.2MB 的 `maps-dump.json` 再读再解析一遍 = 两三百毫秒。
   判断方法：`[lag]` 那行**紧跟在哪条业务日志后面**，凶手就在那条日志对应的代码里。
18. **渲染层的长任务阈值是 150ms，点击另有 60ms 的 `[jank]` 探针**：`[jank] 点击 button#qc-loc 87ms`
   会带上被点的元素，专门抓"单点一下卡一下"这种够不上长任务、但人手明显有感的情况。
   任务列表 `.quest-row` 上有 `content-visibility: auto`（屏外行不排版），别随手删 ——
   删了整表重画会从 ~44ms 涨回 ~86ms。
19. **跨图跳转后的"卡片/连线"要两段式，别在点击时同步重画**：`api.gotoMap()` 只是让主进程
   广播新 `mapId` + 发 `map:focus`，新图是 `applyMainState` 里 `await loadMapDetail()` 装的。
   点击那一刻 `state.detail` 还是旧图，此时重画卡片 = 拿旧图的投影/标记去配新图的坐标。
   正确做法见钥匙卡「切到下一处」：先把意图记进 `pendingKeyCard`，等图装好（`applyMainState`
   第 1b2 步，紧挨着 `applyPendingFocus`）再 `showInfoCard`。同理，"当前第几处"这种 UI 状态
   不要存索引，按坐标反推（卡片会被重画，存索引必然错位）。

20. **`refreshQuests()` 是"重建整张任务列表"（556 行 / 约 6700 个 DOM，实测 60~90ms）**，
   别在"只改一行状态"的路径上顺手调它。典型踩坑：从连线图点一个节点 → `focusQuest()` →
    无条件 `refreshQuests()`，一次点击 79ms。正确做法：
    - 只有筛选条件（只看已完成 / 商人 / 等级 / 搜索 / 本图 / 有地点）真的变了才重建；
    - 展开某一行直接 `row.appendChild(questDetail(task, currentMapId()))`，和点任务名同一条路径。
    连线图高亮同理：`qgApplyFocus()` 走 diff（`q.nodeEls` 索引 + `litPrev/focusPrev`），
    别退回"556 颗逐个 classList.toggle"。

---

## 5. 改完必须做的三件事

1. **测试**：新增/修改逻辑就补 `test/xxx.test.js`（`node:test`，文件名必须以 `.test.js` 结尾才会被 `npm test` 拾取）。
   只跑相关的：`node --test test/key-spawns.test.js`。
2. **CHANGELOG**：在 `CHANGELOG.md` 的 `## [未发布]` 对应小节（`新增` / `修复` / `重构` / `验证`）顶部加一条，
   写清 **用户原话 / 根因 / 怎么改的 / 怎么验的**。这个项目的 changelog 是"为什么"的档案，不是流水账。
3. **UI 验收（改了界面才需要）**：`tools/verify-*.js` 是对着真 UI 点一遍的脚本，
   入口 `tools/verify-all.js`。**新增套件要在 `SUITES` 数组里注册**，否则 `--list` 里看不到。
   ```bash
   node tools/verify-all.js --list              # 看有哪些套件
   node tools/verify-all.js --only=key-card     # 只跑一个
   ```

---

## 6. 本机环境坑（在 WorkBuddy/AI 沙箱里跑的时候）

| 现象 | 原因 / 解法 |
|---|---|
| `electron.exe` 启动即 `bad option: --remote-debugging-port` 或 `app.getPath` 是 undefined | shell 里有 `ELECTRON_RUN_AS_NODE=1`（还有 `NODE_OPTIONS`），electron 被当成 node 跑。启动前 `unset ELECTRON_RUN_AS_NODE NODE_OPTIONS` |
| 不想污染用户真实配置 | 设 `TAKOV_USER_DATA=<临时目录>`（`main.js` 顶部支持），跑完删掉 |
| `Page.captureScreenshot` 一直超时 | 这种无头/受限环境截不了图。**别依赖截图验收**，用 `evaluate` 量 DOM（尺寸、文本、数量） |
| `tools/verify-all.js` 环境自检失败 | 同上（环境变量问题），先手动起实例再 `node tools/verify-key-card.js --port=9222` |
| 端口被占 | runner 会自动顺延；手动跑就换个 `--remote-debugging-port` |
| `rm` / `fs.rmSync` 删临时目录报 `genie-trash ... ETIMEDOUT`，目录删不掉、回收站还越堆越多 | 宿主把删除包装成"移到回收站"。用 `fs.unlinkSync` + **单参数** `fs.rmdirSync` 手动递归（`tools/lib/suite.js#hardDelete`），别用 `{recursive:true}` |
| 窗口不可见时 `requestAnimationFrame` **一次都不跑** | 延迟渲染别只挂 rAF：`map.js` 的单步节点插入改成 rAF + `setTimeout(50)` 双保险，用令牌保证只插一次。验收里也要注意"点了没反应"可能是 rAF 没跑 |

---

## 7. 代码约定（这个项目的"文风"）

- **注释写"为什么"，不写"是什么"**。特别是踩过的坑：注释里带日期、用户原话、当时的错误现象。
  看一眼 `src/key-usage.js` 的 `trustTrunkLock`、`src/constants.js` 的 `SESSION_DIR_RE` 就懂这个调性。
- **纯逻辑抽到 `src/`，做成可单测的纯函数**；`main.js` 只负责"读文件 + 调纯函数 + 广播 + 打日志"。
  例：`src/key-spawns.js`（纯）↔ `main.js` 的 `ensureKeySpawnIndex()`（壳）。
- **索引懒加载 + 可作废**：价格刷新时 `resetPriceCaches()` 会把 `econById` / `keyUsageIndex` /
  `keySpawnIndex` 一起置空。**新增缓存记得加进这个函数**，否则会拿旧价算一辈子。
- **新增 IPC**：`main.js` 加 `ipcMain.handle('x:y', ...)` → `preload.js` 里 `contextBridge` 暴露
  → 渲染层用 `window.api.xxx()`。三处都要改，漏一处就是 `undefined is not a function`。
- **渲染层的标记对象**统一在 `#buildMarkers()` 里 `push(group, x, z, height, label, extra)`，
  `extra` 里的字段会原样进信息卡（比如锁标记的 `keyId`）。要往卡片里传东西，从这儿加。
- 文本一律 `escapeHtml()` 再进 `innerHTML`（房间同步的队友昵称是网络来的字符串）。

---

## 8. 提效清单（给自己看的）

- 用户报"某功能不对" → **先看 `tarkov-offline-map-temp/app.log`**，这个项目几乎每个关键路径都写了日志
  （`map switch ->`、`UNKNOWN map bundle:`、`UNMAPPED raidCode:`、`[scale]`、`[focus]`…）。
  日志能定位的，别去读代码猜。
- 需要全仓搜索时，派 `Explore` 子 agent（它的上下文不回灌主对话，翻 20 个文件只交一份结论）。
- 一次问清验收标准，别"改一点→问一次"循环；每多一轮，前面所有内容都要重新计费一次。
- 改动范围越小越好：这个项目的文件都很大，**改 10 行比改 100 行便宜一个数量级**，也更好验。
