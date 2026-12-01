'use strict';

/**
 * PVP 赛季（PVPS）这个"第三种模式"的接线测试。
 *
 * 为什么单独一个测试文件：PVPS 不是加个按钮就完事 —— 它有**三套价格**（regular / pve / pvp-season），
 * 但配方、交换、任务需求、BOSS 刷新点这些表**只有两套**。少接一处，用户看到的就是
 * "切到 PVPS，整页空白"或者"价格全是破折号"，而且不会报错。
 *
 * 用户原话（2026-11-11）："给地图软件加上 PVP season 的分类，就叫 PVPS"。
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const src = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

const gm = require('../src/game-mode');

test('模式定义：三套、顺序、标签、上游路径名', () => {
  assert.deepStrictEqual(gm.MODES, ['regular', 'pve', 'pvps']);
  assert.strictEqual(gm.modeLabel('regular'), 'PVP');
  assert.strictEqual(gm.modeLabel('pve'), 'PVE');
  assert.strictEqual(gm.modeLabel('pvps'), 'PVPS');
  // 未知值按 PVP 显示（老配置里可能写着别的）
  assert.strictEqual(gm.modeLabel('whatever'), 'PVP');
  assert.strictEqual(gm.modeLabel(undefined), 'PVP');

  assert.ok(gm.isMode('pvps') && gm.isMode('pve') && gm.isMode('regular'));
  assert.strictEqual(gm.isMode('auto'), false, 'auto 不是"生效模式"，它只是配置里的自动档');
  assert.strictEqual(gm.isMode(null), false);

  // 上游不叫 pvps，叫 pvp-season（实测 https://json.tarkov.dev/pvp-season/items 返回 200）
  assert.strictEqual(gm.UPSTREAM_MODE.pvps, 'pvp-season');
  assert.strictEqual(gm.UPSTREAM_MODE.regular, 'regular');
});

test('只有两套的表：PVPS 一律归到 regular', () => {
  assert.strictEqual(gm.recipeMode('pvps'), 'regular');
  assert.strictEqual(gm.recipeMode('pve'), 'pve');
  assert.strictEqual(gm.recipeMode('regular'), 'regular');
});

test('日志解析：Session mode 的任意写法都认得，认不出就返回 null', () => {
  // 实测本机只有 Pve / Regular；赛季没样本，所以这里按"别赌具体字符串"来验：
  // 游戏哪天打 PvpSeason / Season / PvpSeason1 都得认成 pvps。
  // 老正则 `(Pve|Pvp)` 会把 PvpSeason 截成 Pvp → 当成常规 PVP，这是这次要修的 bug。
  for (const t of ['PvpSeason', 'pvps', 'Season', 'PvpSeason1', 'PVP_SEASON', 'season']) {
    assert.strictEqual(gm.modeFromSessionToken(t), 'pvps', `${t} 应该认成 pvps`);
  }
  assert.strictEqual(gm.modeFromSessionToken('Pve'), 'pve');
  assert.strictEqual(gm.modeFromSessionToken('PveZone'), 'pve');
  assert.strictEqual(gm.modeFromSessionToken('Regular'), 'regular');
  assert.strictEqual(gm.modeFromSessionToken('Pvp'), 'regular');
  assert.strictEqual(gm.modeFromSessionToken('PvpZone'), 'regular');
  // PVE 赛季没有单独的价格数据（上游只有 pvp-season），退回 pve 而不是 pvps
  assert.strictEqual(gm.modeFromSessionToken('PveSeason'), 'pve');
  // 认不出就是 null，别瞎猜成 PVP
  assert.strictEqual(gm.modeFromSessionToken(''), null);
  assert.strictEqual(gm.modeFromSessionToken('Arena'), null);
  assert.strictEqual(gm.modeFromSessionToken(undefined), null);
});

test('日志解析：网关域名是第二个信号（实测 gw-pve ↔ Pve、gw-pvp ↔ Regular）', () => {
  assert.strictEqual(gm.modeFromGatewayHost('gw-pve.escapefromtarkov.com'), 'pve');
  assert.strictEqual(gm.modeFromGatewayHost('https://gw-pvp.escapefromtarkov.com/client/x'), 'regular');
  // 赛季要是走独立网关（没人见过，按关键词兜住）
  assert.strictEqual(gm.modeFromGatewayHost('https://gw-pvp-season.escapefromtarkov.com/x'), 'pvps');
  assert.strictEqual(gm.modeFromGatewayHost('https://gw-season.escapefromtarkov.com/x'), 'pvps');
  assert.strictEqual(gm.modeFromGatewayHost('https://example.com/gw-pve'), null, '不是塔科夫域名就别认');
  assert.strictEqual(gm.modeFromGatewayHost(''), null);
});

test('主进程：配置能锁 pvps，配方/需求表走 recipeMode', () => {
  const js = src('main.js');
  assert.match(js, /modeFromSessionToken, modeFromGatewayHost,/, '没引入日志解析');
  // 进度按模式分开（用户 2026-11-12）：主进程要能拿到"这个模式的"任务进度与藏身处等级
  assert.match(js, /questSlice, hideoutSlice, migrateLegacyProgress,/, '没引入按模式取进度的辅助函数');
  // resolvedGameMode 用 isMode 判定，别退回到只认 pve/regular 的硬编码
  assert.match(js, /if \(isMode\(cfg\)\) return \{ mode: cfg, source: 'config' \}/, '手动锁定没接受 pvps');
  // 日志判定：两个信号都读，赛季优先
  assert.match(js, /Session mode:\\s\*\(\[A-Za-z0-9_-\]\+\)/, 'Session mode 还是按前缀白名单截的（PvpSeason 会被截成 Pvp）');
  assert.match(js, /gw-\[a-z0-9-\]\+\\\.escapefromtarkov\\\.com/gi, '没读网关域名（少了第二个信号）');
  // 一个会话里会同时出现多个网关（实测 PVE 会话 1252 次 gw-pve + 2 次 gw-pvp），
  // 所以必须按次数取主网关，不能"第一个命中算数"
  assert.match(js, /const counts = new Map\(\)/, '没按出现次数统计网关');
  // 合并规则抽成纯函数：token 为主证据、网关只看主网关，别再让"一次赛季网关"顶掉 Regular
  assert.match(js, /const mode = resolveModeSignals\(token, host\);/, '没走 resolveModeSignals');
  // 只扫**代码行**：注释里为了解释踩坑会引用那句老规则，别把注释当代码
  assert.ok(!/^\s*if \([^)]*seasonHost[^)]*\).*mode = 'pvps'/m.test(js),
    '还在用"任何一次赛季网关 -> PVPS"的老规则（会把 PVP 判成 PVPS）');
  // 认不出不能沿用上一次判定：refreshGameMode 每次都要覆盖缓存（含 null）
  assert.match(js, /state\.gameModeLogs = detectGameMode\(\);/, 'refreshGameMode 没有每次覆盖判定缓存');
  // 交换配方：不过 recipeMode 的话钥匙卡片上"怎么获得"一条都没有
  assert.match(js, /const rm = recipeMode\(mode\);[\s\S]{0,200}b\.mode === rm/, 'bartersFor 没走 recipeMode');
  // 任务需求表同理
  assert.match(js, /taskNeedsFor\(reqDump, recipeMode\(mode\), id\)/, '任务需求没走 recipeMode');
});

test('资料库：顶栏三个模式按钮 + 只有两套的表都走 recipeMode', () => {
  const html = src('renderer/library.html');
  for (const m of ['regular', 'pve', 'pvps']) {
    assert.ok(html.includes(`data-mode="${m}"`), `模式按钮缺 ${m}`);
  }
  assert.match(html, /data-mode="pvps"[^>]*>PVPS</, 'PVPS 按钮的文案必须是 PVPS');

  const js = src('renderer/library.js');
  // 标签
  assert.match(js, /state\.mode === 'pvps' \? 'PVPS'/, 'modeLabel 没认 pvps');
  // 切换白名单
  assert.match(js, /mode !== 'regular' && mode !== 'pve' && mode !== 'pvps'/, 'setMode 不接受 pvps');
  // 上次选择 / 主进程模式都要认 pvps
  assert.match(js, /saved === 'pve' \|\| saved === 'regular' \|\| saved === 'pvps'/, '初始化不认上次的 pvps');
  // 配方、交换、BOSS、任务需求四张表都只有两套
  assert.match(js, /c\.mode !== recipeMode\(state\.mode\)/, '制作表没走 recipeMode');
  assert.match(js, /b\.mode !== recipeMode\(state\.mode\)/, '交换表没走 recipeMode');
  assert.match(js, /dump\.modes\[recipeMode\(state\.mode\)\]/, 'BOSS 表没走 recipeMode');
  assert.match(js, /req\.modes\[recipeMode\(state\.mode\)\]/, '任务需求表没走 recipeMode（收集页会空白）');
});

test('地图窗口：设置里有 PVPS 档，价格索引按 9 个数取值', () => {
  const html = src('renderer/map.html');
  assert.match(html, /<option value="pvps">/, '设置里没有 PVPS 选项');

  const js = src('renderer/map.js');
  assert.match(js, /'auto', 'regular', 'pve', 'pvps'/, '设置回填不认 pvps');
  // price-index 一行 9 个数：PVP 0-2 / PVE 3-5 / PVPS 6-8
  assert.match(js, /const OFF = \{ regular: 0, pve: 3, pvps: 6 \}/, '价格索引偏移表不对');
  // 旧快照（只有 6 个数）要退回 PVP，否则赛季模式整块"无跳蚤价"
  assert.match(js, /off \+ 2 >= rec\.length \? 0 : off/, '旧价格索引没有回退');
  // 状态栏/合计文案不能再硬编码 PVE/PVP 二选一
  assert.doesNotMatch(js, /mode === 'pve' \? 'PVE' : 'PVP'/, '还有地方按二选一显示模式名');
});

test('设置页最上面有模式选择按钮（用户原话：加一个模式选择按钮，放在最上面）', () => {
  const html = src('renderer/map.html');
  const dialog = html.slice(html.indexOf('id="settings-dialog"'), html.indexOf('id="about-dialog"'));

  // 1) 位置：必须在设置页最上面 —— 比两列网格、比「提示与行为」那张卡片都靠前
  const barAt = dialog.indexOf('id="set-mode-bar"');
  assert.ok(barAt > 0, '设置页里没有 #set-mode-bar');
  assert.ok(barAt < dialog.indexOf('class="settings-grid"'), '模式按钮没放在最上面（跑到网格后面了）');
  // 找卡片标题而不是「提示与行为」这几个字：注释里也会提到它（会被 indexOf 抢先命中）
  const cardAt = dialog.indexOf('<h3>提示与行为</h3>');
  assert.ok(cardAt > 0, '找不到「提示与行为」卡片');
  assert.ok(barAt < cardAt, '模式按钮还在「提示与行为」里（用户就是找不到它才提的）');

  // 2) 四个档位都在，文案短、能一眼看懂
  const bar = dialog.slice(barAt, dialog.indexOf('</section>', barAt));
  const modes = [...bar.matchAll(/<button[^>]*data-mode="([a-z]+)"/g)].map((m) => m[1]);
  assert.deepStrictEqual(modes, ['auto', 'pve', 'regular', 'pvps'], `按钮档位不对：${modes.join(',')}`);
  for (const label of ['>自动（默认 PVE）<', '>PVP<', '>PVE<', '>PVPS<']) {
    assert.ok(bar.includes(label), `模式按钮缺文案 ${label}`);
  }
  // 按钮必须有 type="button"：设置页是 <form method="dialog">，默认 submit 会把对话框关掉
  assert.ok(!/<button(?![^>]*type="button")[^>]*data-mode=/.test(bar), '模式按钮缺 type="button"（点一下会把设置页关掉）');

  // 3) 真正存配置的还是那个 select（settings-live 认它），按钮只是外衣
  assert.match(bar, /<select id="set-game-mode" hidden>/, '按钮背后没有 #set-game-mode（存盘会断）');
  assert.match(bar, /<option value="pvps">/, 'select 里没有 PVPS 档');

  // 4) 接线：点按钮 -> 改 select + 派发 input（SELECT 在 liveEventFor() 里认 input，不是 change）
  const js = src('renderer/map.js');
  assert.match(js, /function syncModeButtons\(\)/, '没有 syncModeButtons（按钮不会跟着配置高亮）');
  assert.match(js, /sel\.dispatchEvent\(new Event\('input', \{ bubbles: true \}\)\)/, '点按钮没派发 input，设置不会即时生效');
  assert.match(js, /e\.target\.closest\('\.mode-btn'\)/, '模式按钮没走事件委托');
  // 5) 「当前生效」那行要能在设置页开着时自己刷新（点完按钮立刻看到结果）
  assert.match(js, /function renderGameModeNow\(\)/, '没有 renderGameModeNow');
  assert.ok(/if \(dlg && dlg\.open\) renderGameModeNow\(\);/.test(js), '设置页开着时「当前生效」不刷新');
});

test('渲染层：applyMainState 必须把 gameMode 落进 state', () => {
  // 踩过的坑（2026-11-12）：applyMainState 只拿参数 s.gameMode 画了状态栏，没回写 state.gameMode。
  // 结果设置里"当前生效"那行是空的，任务卡"需求物资市值"的 OFF[state.gameMode] 也是 undefined
  // → 永远按 PVP 价算。三个字段都要回写。
  const js = src('renderer/map.js');
  assert.match(js, /state\.gameMode = s\.gameMode;/, 'gameMode 没落进 state');
  assert.match(js, /if \(s\.gameModeSource !== undefined\) state\.gameModeSource = s\.gameModeSource;/, 'gameModeSource 没落进 state');
  assert.match(js, /if \(s\.gameModeDetail !== undefined\) state\.gameModeDetail = s\.gameModeDetail;/, 'gameModeDetail 没落进 state');
  // 换模式要换一整套任务进度（三份独立存档），不是只改个显示用的字符串
  assert.match(js, /if \(normMode\(prevMode\) !== normMode\(s\.gameMode\)\) applyQuestMode\(normMode\(s\.gameMode\)\);/, '换模式没切任务进度');
  // 设置那行要兜 regular，第一次广播到达前不能是空字符串
  assert.match(js, /当前生效：\$\{modeLabel\(state\.gameMode \|\| 'pve'\)\}/, '设置那行没兜底到默认 PVE');
});

test('用户报的误判：常规 PVP 会话里偶尔闪过赛季网关，不能被判成 PVPS', () => {
  // 根因：老规则 `if (mode !== 'pve' && (byToken === 'pvps' || seasonHost)) mode = 'pvps'`
  // 只要 backend 日志里出现**一次**带 season 的网关，就把 Session mode: Regular 顶成 PVPS。
  // 实测一个 PVE 会话里都有 1252 次 gw-pve + 2 次 gw-pvp，PVP 会话偶尔去一次
  // 赛季网关问账号信息再正常不过 —— 一次噪声不该判错整局。
  assert.strictEqual(gm.resolveModeSignals('Regular', 'gw-pvp.escapefromtarkov.com'), 'regular');
  assert.strictEqual(gm.resolveModeSignals('Pvp', 'gw-pvp.escapefromtarkov.com'), 'regular');
  assert.strictEqual(gm.resolveModeSignals('Pve', 'gw-pve.escapefromtarkov.com'), 'pve', 'PVE 也要顶住噪声');
  // seasonHost 现在是**证据**而不是判据：即便日志里闪过 gw-pvp-season，也不参与这个函数
  // （主进程仍然把主网关传进来；主网关才是 gw-pvp）
  assert.strictEqual(gm.resolveModeSignals('Regular', 'gw-pvp.escapefromtarkov.com', 'gw-pvp-season.escapefromtarkov.com'), 'regular');

  // token 认不出时才看主网关；赛季网关真成了主网关 → PVPS
  assert.strictEqual(gm.resolveModeSignals(null, 'gw-pve.escapefromtarkov.com'), 'pve');
  assert.strictEqual(gm.resolveModeSignals(null, 'gw-pvp-season.escapefromtarkov.com'), 'pvps');
  assert.strictEqual(gm.resolveModeSignals('PvpSeason', 'gw-pvp.escapefromtarkov.com'), 'pvps', 'token 明说赛季仍要认');
  // 都认不出：返回 null（交给默认模式），不许瞎猜
  assert.strictEqual(gm.resolveModeSignals(null, ''), null);
  assert.strictEqual(gm.resolveModeSignals('WeirdNewMode', null), null);
});

test('用户要求：日志识别 PVP / PVE / PVPS，认不出才默认 PVE', () => {
  assert.strictEqual(gm.DEFAULT_MODE, 'pve');
  const main = src('main.js');
  // 出厂档位必须是 auto（能读日志），不能锁死 pve —— 否则日志写了 PvpSeason 也显示 PVE
  assert.match(main, /gameMode: 'auto',/, '出厂档位没设成 auto（日志识别会被锁死）');
  assert.match(main, /gameMode: DEFAULT_MODE, \/\/ 实际生效的模式/, 'state 初值没用默认 PVE');
  assert.match(main, /return \{ mode: DEFAULT_MODE, source: null \}/, '认不出时没回退到默认 PVE');
  // 认不出时**不能**沿用上一次判定（一次误判会污染后面所有会话）
  assert.ok(!/state\.gameModeLogs \|\| detectGameMode\(\)/.test(main), '还在沿用上一次的日志判定');
  assert.match(main, /let det = state\.gameModeLogs;/, '没区分"还没判过"和"判过但认不出"');
  // 2.6.4 曾把 auto 搬成 pve 锁定，现在要回滚（auto 的兜底本来就是 PVE）
  assert.match(main, /if \(merged\.gameModeDefaultRev !== 2\)/, '没有 rev=2 的回滚标记');
  assert.match(main, /if \(wasMigrated && merged\.gameMode === 'pve'\) merged\.gameMode = 'auto'/, '被搬成 pve 的老存档没改回 auto');
  // 渲染层兜底必须是 pve（别让"第一次广播前"闪一帧 PVP 价）
  const js = src('renderer/map.js');
  assert.match(js, /const off = OFF\[state\.gameMode\] \?\? 3/, '任务卡价格索引没按默认 PVE 回退');
  assert.match(js, /const mode = s\.gameMode \|\| 'pve'/, '状态栏没兜底到 PVE');
  assert.match(src('renderer/library.js'), /mode: 'pve',/, '资料库初始模式不是 PVE');
  // 设置页「自动」要说清兜底是 PVE
  assert.match(src('renderer/map.html'), /自动（默认 PVE）/, '按钮没写清"认不出时默认 PVE"');
});

test('真实日志样本（183 个会话）：网关不可靠，Session mode 才是主证据', () => {
  // 2026-11-12 13:28 赛季会话：token=PvpSeason，但主网关是 gw-pvp×312（赛季网关只有 28 次）。
  // 只看主网关会判成常规 PVP —— 必须认 token。
  assert.strictEqual(gm.resolveModeSignals('PvpSeason', 'gw-pvp.escapefromtarkov.com'), 'pvps');
  // 2026-11-12 13:09 PVE 会话：token=Pve，主网关却是 gw-pvp-season×466（gw-pve 只有 28 次）。
  // 只看主网关会判成 PVPS —— 必须认 token。
  assert.strictEqual(gm.resolveModeSignals('Pve', 'gw-pvp-season.escapefromtarkov.com'), 'pve');
  // 常规 PVP：Session mode: Regular + gw-pvp
  assert.strictEqual(gm.resolveModeSignals('Regular', 'gw-pvp.escapefromtarkov.com'), 'regular');
  // token 缺失时才由主网关兜底
  assert.strictEqual(gm.resolveModeSignals(null, 'gw-pve.escapefromtarkov.com'), 'pve');
  assert.strictEqual(gm.resolveModeSignals(null, 'gw-pvp-season.escapefromtarkov.com'), 'pvps');
  // 三种 token 的实际取值（本机日志统计 Pve 179 / Regular 3 / PvpSeason 2）
  assert.strictEqual(gm.modeFromSessionToken('Pve'), 'pve');
  assert.strictEqual(gm.modeFromSessionToken('Regular'), 'regular');
  assert.strictEqual(gm.modeFromSessionToken('PvpSeason'), 'pvps');
});

test('抓取脚本：赛季价来自 pvp-season，索引扩到 9 个数', () => {
  const js = src('tools/fetch-economy.js');
  assert.match(js, /require\('\.\.\/src\/game-mode'\)/, '抓取脚本没复用模式定义');
  assert.match(js, /get\('pvps', 'items'\)/, '没抓赛季价');
  assert.match(js, /const upstream = UPSTREAM_MODE\[mode\] \|\| mode/, '上游路径名没翻译（pvps -> pvp-season）');
  assert.match(js, /pvps: byS\.size \? priceOf\(season\) : null/, '赛季价缺失时没留 null 让下游退回 PVP');
  assert.match(js, /\.\.\.trip\(it\.p\.pvps\)/, 'price-index 没写第三组价格');
});
