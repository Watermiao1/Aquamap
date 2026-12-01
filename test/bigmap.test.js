'use strict';

/**
 * 大地图（用户 2026-11-23）：按 M 打开几乎全屏的地图，操作逻辑与主界面一致。
 *
 * 做法：**加载同一个 map.html**，用 ?bigmap=1 把外围界面藏掉 —— 平移/缩放/标记/任务点
 * 全是现成的，不维护第二套。
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf-8');

test('主进程：窗口几乎全屏 + 复用 map.html', () => {
  const main = read('main.js');
  const at = main.indexOf('function createBigMapWindow()');
  assert.ok(at > 0, '没有 createBigMapWindow');
  const fn = main.slice(at, main.indexOf('function toggleBigMap()'));
  assert.match(fn, /map\.html\?bigmap=1/, '没复用主地图页面');
  // 2026-11-26：改成鼠标所在屏（多显示器时主屏可能不是玩家看的那个）
  assert.match(fn, /getDisplayNearestPoint\([\s\S]*?\)\.bounds/, '没按整屏取尺寸');
  assert.match(fn, /const w = wa\.width;/, '宽度不是整屏');
  assert.match(fn, /x: wa\.x,/, '没贴左上角');
  assert.match(fn, /backgroundThrottling: false/, '没关后台节流');
});

test('开关：按一下开、再按一下关，快捷键可配且默认 M', () => {
  const main = read('main.js');
  const fn = main.slice(main.indexOf('function toggleBigMap('), main.indexOf('function createMiniWindow'));
  assert.match(fn, /if \(bigmapAlive\(\)\) \{[\s\S]*?dismissBigMap\('再按一次'\)/, '再按一下没关');
  assert.match(main, /bigMapHotkey: 'F7'/, '默认键不是 F7');
  // 2026-11-26：action 接收 opts（字母热键会传 mouseLockedTrusted 跳过前台判断）
  assert.match(main, /applyHotkey\('bigMapHotkey', settings\.bigMapHotkey, 'F7', \(o\) => \{ toggleBigMap\(true, o\); \}\)/, '启动没注册');
  assert.match(main, /ipcMain\.handle\('bigmap:toggle'/, '没有 toggle IPC');
  assert.match(main, /ipcMain\.handle\('bigmap:close'/, '没有 close IPC');
  assert.ok(!/globalShortcut\.register\('M'/.test(main), '写死了 M');
  // 前台判断只在快捷键那条路做，顶栏按钮不拦
  assert.match(main, /const fg = await gameForegroundNow\(\);/, '快捷键没查前台');
  assert.match(main, /ipcMain\.handle\('bigmap:toggle', \(\) => toggleBigMap\(false\)\)/, '按钮被局内判断挡住了');
});

test('渲染层：?bigmap=1 藏外围界面 + Esc 关闭 + 顶栏按钮', () => {
  const js = read('renderer/map.js');
  assert.match(js, /new URLSearchParams\(location\.search\)\.has\('bigmap'\)/, '没识别 bigmap 参数');
  assert.match(js, /document\.body\.classList\.add\('bigmap'\)/, '没加 body 标记');
  assert.match(js, /\$\('#btn-bigmap'\)\?\.addEventListener\('click'/, '顶栏按钮没接线');

  const css = read('renderer/map.css');
  // 只藏底部状态栏；图例和任务面板（用户 2026-11-23 要求）必须留着
  assert.ok(css.includes('body.bigmap .statusbar'), '没藏状态栏');
  // 用户 2026-11-23：只留地图 + 任务 + 图例，顶栏也要藏
  assert.ok(css.includes('body.bigmap .topbar'), '顶栏没藏');
  assert.ok(!/body\.bigmap #quest-panel[^{]*\{[^}]*display: none/.test(css), '任务面板被藏了');
  assert.ok(!/body\.bigmap #legend-panel[^{]*\{[^}]*display: none/.test(css), '图例被藏了');
  // 两个面板强制展开（顶栏藏了，没有开关能再点）
  assert.ok(css.includes('body.bigmap #quest-panel,'), '任务面板没参与强制展开');
  assert.ok(css.includes('transform: none !important'), '面板没强制展开');
  const html = read('renderer/map.html');
  assert.match(html, /id="btn-bigmap"/, '顶栏没有大地图按钮');
});

test('旧存档里的 M 会被迁移成 F7（否则用户按 F7 没反应）', () => {
  const main = read('main.js');
  assert.match(main, /\['bigMapHotkey', defaults\.bigMapHotkey\],/, '没参与快捷键归一化');
  assert.match(main, /String\(merged\.bigMapHotkey \|\| ''\)\.toUpperCase\(\) === 'M'/, '没有 M -> F7 迁移');
  assert.match(main, /merged\.bigMapHotkey = defaults\.bigMapHotkey;/, '迁移没生效');
});

test('快捷键：只在游戏是前台窗口时响应（复用自动截图的助手）', () => {
  const main = read('main.js');
  const fn = main.slice(main.indexOf('function gameForegroundNow()'), main.indexOf('function createMiniWindow'));
  assert.match(fn, /autoShotHelper.gameForeground()/, '没复用自动截图的助手');
  assert.match(fn, /createKeyPressHelper/, '没兜底助手');
  assert.match(fn, /GetForegroundWindow|gameForeground/, '没查前台进程');
  const tb = main.slice(main.indexOf('async function toggleBigMap('), main.indexOf('function createMiniWindow'));
  assert.match(tb, /const fg = await gameForegroundNow\(\);/, '没等前台判断');
  assert.match(tb, /if \(fg === false\)/, '游戏不在前台还响应');
});

test('关闭方式：Esc / Tab / F7 + 焦点回游戏自动关', () => {
  const js = read('renderer/map.js');
  assert.match(js, /k === 'Escape' || k === 'Tab' || k === 'F7'/, '三个关闭键没齐');
  const main = read('main.js');
  assert.match(main, /function startBigmapFocusWatch()/, '没有焦点监视');
  const w = main.slice(main.indexOf('function startBigmapFocusWatch()'), main.indexOf('function stopBigmapFocusWatch()'));
  assert.match(w, /await gameForegroundNow()/, '没查前台');
  assert.match(w, /if \(fg === true\)/, '焦点回游戏没判断');
  // 2026-12-01：收起统一走 dismissBigMap（常驻模式只 hide，非常驻才 close）
  assert.match(w, /dismissBigMap\('焦点回到游戏'\)/, '没关');
  assert.match(main, /startBigmapFocusWatch\(\);/, '打开时没启动监视');
  assert.match(main, /stopBigmapFocusWatch\(\); stopBigmapIdleTimer\(\); broadcast\(\{ bigmapOpen: false \}\)/, '关窗没停监视/没清空闲计时');
});

test('preload 必须真的有大地图接口（上次漏了，按钮点了没反应）', () => {
  const p = read('preload.js');
  assert.match(p, /bigmapToggle: \(\) => ipcRenderer\.invoke\('bigmap:toggle'\)/, '没有 bigmapToggle');
  assert.match(p, /bigmapClose: \(\) => ipcRenderer\.invoke\('bigmap:close'\)/, '没有 bigmapClose');
  assert.match(p, /bigmapSetHotkey: \(input\) => ipcRenderer\.invoke\('bigmap:set-hotkey', input\)/, '没有 bigmapSetHotkey');
});

test('大地图头部：地图名（放大）+ 楼层按钮', () => {
  const html = read('renderer/map.html');
  assert.match(html, /id="bigmap-head"/, '没有头部容器');
  assert.match(html, /id="bigmap-name"/, '没有地图名');
  assert.match(html, /id="bigmap-floors"/, '没有楼层按钮容器');

  const css = read('renderer/map.css');
  const name = /body\.bigmap #bigmap-name \{[\s\S]*?\}/.exec(css);
  assert.ok(name, '没有地图名样式');
  assert.match(name[0], /font-size: 26px/, '地图名没放大');

  const js = read('renderer/map.js');
  assert.match(js, /function renderBigmapHead\(\)/, '没有渲染函数');
  assert.match(js, /nameEl\.textContent = \(detail && detail\.name\)/, '没填地图名');
  assert.match(js, /pickFloor\(b\.getAttribute\('data-floor'\)\)/, '楼层按钮没接线');
  assert.match(js, /renderBigmapHead\(\);   \/\/ 立刻换高亮/, '选完没刷高亮');
});

test('大地图：失焦即关闭', () => {
  const main = read('main.js');
  // 2026-11-30：加载统一走 safeLoad（裸 loadURL 的 reject 会把主进程带走）
  const at = main.indexOf("safeLoad(bigmapWin, 'app://renderer/map.html?bigmap=1'");
  assert.ok(at > 0, '找不到大地图加载调用');
  const seg = main.slice(at, at + 1400);
  assert.match(seg, /bigmapWin\.on\('blur'/, '没监听失焦');
  assert.match(seg, /if \(Date\.now\(\) - openedAt < 500\) return;/, '没有开窗保护（会闪一下就没了）');
  assert.match(seg, /if \(bigmapWin\.isFocused\(\)\) return;/, '没有二次确认（瞬时失焦会误关）');
  // 2026-12-01：收起统一走 dismissBigMap（常驻模式只 hide，非常驻才 close）
  assert.match(seg, /dismissBigMap\('失焦'\)/, '没关');
});

test('大地图：任务栏不显示「日志识别任务」、图例不显示 ×', () => {
  const css = read('renderer/map.css');
  assert.match(css, /body\.bigmap #quest-log-sync \{ display: none !important; \}/, '日志识别任务那排没藏');
  assert.match(css, /body\.bigmap #legend-close \{ display: none !important; \}/, '图例的 × 没藏');
});

test('大地图开着时按 F7 必须能关（关闭要排在前台判断之前）', () => {
  const main = read('main.js');
  const fn = main.slice(main.indexOf('async function toggleBigMap('), main.indexOf('function createMiniWindow'));
  const iClose = fn.indexOf('if (bigmapAlive()) {');
  const iFg = fn.indexOf('await gameForegroundNow()');
  assert.ok(iClose > 0, '没有关闭分支');
  assert.ok(iFg > 0, '没有前台判断');
  assert.ok(iClose < iFg, '关闭分支必须在前台判断之前，否则窗口有焦点时 F7 关不掉');
});

test('设置页的大地图快捷键要回填（否则是个空黑框）', () => {
  const js = read('renderer/map.js');
  assert.match(js, /\$\('#set-bigmap-hotkey'\)\.value = c\.bigMapHotkey \|\| 'F7';/, '没有回填当前值');
});

// ── 2026-12-01：大地图常驻（用户："可以一直隐藏，而不是按下再渲染窗口，对吧？"）──
//
// 实测（`npm start -- --bigmap-bench`，2560x1440）：
//   每次重建 → 按下到"地图真正可用"（686 个标记画完）371ms，单窗口约 +210MB
//   常驻 hide/show → 12ms，代价是那个渲染进程一直留着
// 所以做成**默认关**的开关：拿内存换手感，用户自己选。

test('常驻开关默认关（不改变老行为：关窗即释放）', () => {
  const main = read('main.js');
  assert.match(main, /bigmapResident: false,/, '默认值不是 false');
});

test('收起大地图统一走 dismissBigMap：常驻只 hide，否则 close', () => {
  const main = read('main.js');
  const at = main.indexOf('function dismissBigMap(');
  assert.ok(at > 0, '没有 dismissBigMap');
  const fn = main.slice(at, main.indexOf('function createBigMapWindow()'));
  assert.match(fn, /settings\.bigmapResident/, '没判常驻开关');
  assert.match(fn, /bigmapWin\.hide\(\)/, '常驻模式没有 hide');
  assert.match(fn, /bigmapWin\.close\(\)/, '非常驻模式没有 close');
  // 已经藏着了就别再 hide 一遍（hide 会触发 blur → 又回到这里）
  assert.match(fn, /if \(!visible\) return;/, '没拦"已经隐藏"的重复收起');

  // 三条收起路径都必须走它，不能各写各的 close()
  const blur = main.slice(main.indexOf("bigmapWin.on('blur'"), main.indexOf('startBigmapFocusWatch();'));
  assert.match(blur, /dismissBigMap\('失焦'\)/, '失焦没走 dismissBigMap');
  const watch = main.slice(main.indexOf('function startBigmapFocusWatch'), main.indexOf('function stopBigmapFocusWatch'));
  assert.match(watch, /dismissBigMap\('焦点回到游戏'\)/, '焦点回到游戏没走 dismissBigMap');
  const toggle = main.slice(main.indexOf('async function toggleBigMap('), main.indexOf('function createMiniWindow'));
  assert.match(toggle, /dismissBigMap\('再按一次'\)/, '再按一次没走 dismissBigMap');
});

test('常驻隐藏时要开后台节流，露出来再关掉（否则藏着也全速烧 CPU）', () => {
  const main = read('main.js');
  const fn = main.slice(main.indexOf('function dismissBigMap('), main.indexOf('function createBigMapWindow()'));
  assert.match(fn, /setBackgroundThrottling\(true\)/, '隐藏时没开节流');
  const toggle = main.slice(main.indexOf('async function toggleBigMap('), main.indexOf('function createMiniWindow'));
  assert.match(toggle, /setBackgroundThrottling\(false\)/, '重新显示时没关节流');
});

test('设置页有常驻开关，且接进了「即时生效」映射表', () => {
  const html = read('renderer/map.html');
  assert.match(html, /id="set-bigmap-resident"/, '设置页没有这个勾选框');
  const live = read('renderer/common/settings-live.js');
  assert.match(live, /sel: '#set-bigmap-resident', path: 'bigmapResident', kind: 'bool'/, '没接进 settings-live');
  const js = read('renderer/map.js');
  assert.match(js, /\$\('#set-bigmap-resident'\)\.checked = !!c\.bigmapResident/, '打开设置页没回填当前值');
});

test('常驻模式重新显示时必须重启焦点监视（否则第二次打开就收不起来了）', () => {
  const main = read('main.js');
  const toggle = main.slice(main.indexOf('async function toggleBigMap('), main.indexOf('function createMiniWindow'));
  const iShow = toggle.indexOf('bigmapWin.show();');
  assert.ok(iShow > 0, '找不到重新显示分支');
  const after = toggle.slice(iShow, iShow + 700);
  assert.match(after, /startBigmapFocusWatch\(\);/, '重新显示后没重启焦点监视');
  assert.match(after, /setBackgroundThrottling\(false\)/, '重新显示后没关掉后台节流');
});

test('关掉常驻开关要释放隐藏中的窗口（不然白占 200MB）', () => {
  const main = read('main.js');
  const at = main.indexOf("ipcMain.handle('config:set'");
  const fn = main.slice(at, at + 4200);
  assert.match(fn, /hasOwnProperty\.call\(patch, 'bigmapResident'\)/, 'config:set 没处理常驻开关');
  assert.match(fn, /常驻已关闭：释放隐藏中的窗口/, '关掉开关没释放窗口');
});

test('Esc 关闭也走 dismissBigMap（常驻模式只隐藏）', () => {
  const main = read('main.js');
  assert.match(main, /ipcMain\.handle\('bigmap:close', \(\) => \{ dismissBigMap\('Esc'\);/, 'Esc 没走统一收起');
});

// ── 2026-12-01：常驻"只在开过一次之后才生效 + 闲置 5 分钟释放" ─────────────
//
// 用户原话："这个隐藏的机制，只在第一次打开大地图之后才启用，
//           并且如果过了 5 分钟没开，那就关掉窗口下一次重新打开。"
//
// 拆成两条钉住：
//   ① 不预建 —— 启动时绝不提前造窗口，只有用户真按过 F7 才会有"藏着的窗口"；
//   ② 藏起来 5 分钟没再打开 → 真关掉，把那 ~200MB 还回去，下次走重建（373ms）。

test('常驻不预建：createBigMapWindow 只在「按 F7」和基准工具里被调，启动路径没有', () => {
  const main = read('main.js');
  // 只数**真的调用**：注释里提到 `createBigMapWindow()` 的地方不算，函数定义也不算
  const calls = main.split('\n')
    .filter((l) => /^\s*(const \w+ = )?createBigMapWindow\(\);\s*$/.test(l));
  // 1 次 toggleBigMap + 2 次 --bigmap-bench（重建轮 / 常驻轮）
  assert.strictEqual(calls.length, 3, `调用点有 ${calls.length} 处，预期 3 处（多出来的很可能是启动预建）`);
  const whenReady = main.indexOf('app.whenReady()');
  assert.ok(whenReady > 0, '找不到 whenReady');
  const boot = main.slice(whenReady);
  assert.ok(!/createBigMapWindow\(\)/.test(boot), '启动流程里在建大地图窗口（用户要求开过一次之后才启用）');
});

test('闲置释放：默认 5 分钟，且可用 TAKOV_BIGMAP_IDLE_MS 缩短给基准用', () => {
  const main = read('main.js');
  assert.match(main, /return Number\.isFinite\(v\) && v > 0 \? v : 5 \* 60 \* 1000;/, '默认超时不是 5 分钟');
  assert.match(main, /process\.env\.TAKOV_BIGMAP_IDLE_MS/, '没有给基准用的超时覆盖');
});

test('收起→计时；打开/关闭→清计时（少一处就会误关正在看的地图或永久占内存）', () => {
  const main = read('main.js');
  const dismiss = main.slice(main.indexOf('function dismissBigMap('), main.indexOf('function createBigMapWindow()'));
  assert.match(dismiss, /startBigmapIdleTimer\(\);/, '常驻收起后没开始计时');
  assert.match(dismiss, /stopBigmapIdleTimer\(\);/, '非常驻收起时没清计时');

  const toggle = main.slice(main.indexOf('async function toggleBigMap('), main.indexOf('function createMiniWindow'));
  const iShow = toggle.indexOf('bigmapWin.show();');
  assert.match(toggle.slice(iShow, iShow + 800), /stopBigmapIdleTimer\(\);/, '重新显示没清计时');

  assert.match(main, /bigmapWin\.on\('closed', \(\) => \{[^}]*stopBigmapIdleTimer\(\);/, '窗口关闭没清计时');

  const at = main.indexOf("ipcMain.handle('config:set'");
  assert.match(main.slice(at, at + 4200), /stopBigmapIdleTimer\(\);/, '关掉常驻开关没清计时');
});

test('计时器触发时如果窗口可见，重新计时而不是把用户的地图关掉', () => {
  const main = read('main.js');
  const at = main.indexOf('function startBigmapIdleTimer()');
  const fn = main.slice(at, main.indexOf('function dismissBigMap('));
  assert.match(fn, /if \(visible\) \{ startBigmapIdleTimer\(\); return; \}/, '没有"正在看就别关"的保护');
  assert.match(fn, /常驻超时（\$\{bigmapIdleHuman\(\)\}没打开）/, '超时释放没有日志');
});
