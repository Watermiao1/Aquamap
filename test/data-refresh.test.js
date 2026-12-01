/**
 * 资料库顶栏「刷新」：手动抓一次最新数据。
 *
 * 用户原话（2026-11-11）："资料库的数据时间，右边加一个刷新，这样可以手动获取最新的数据"。
 *
 * 这里守五件事：
 *  1. 按钮真的在数据时间右边（`#data-time` 之后），不是飘到别处；
 *  2. 一路通到底：`api.refreshData` -> `data:refresh` -> `maybeAutoUpdate({ priceOnly: true })`；
 *  3. **只刷价格**：任务/地图属于结构数据，重抓会触发整页 reload 把页签和搜索词冲掉；
 *  4. 不排队：后台正在跑一轮时返回 `busy`，别让两个脚本同时写同一个 dump；
 *  5. 时序：`nextPricesEvent()` 必须在 `refreshData()` **之前**挂上 ——
 *     主进程是先 `sendPricesUpdated()` 再返回 IPC，挂晚了就永远等不到（这是最容易写错的一处）。
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const REPO = path.join(__dirname, '..');
const read = (...p) => fs.readFileSync(path.join(REPO, ...p), 'utf8');

test('按钮在数据时间右边', () => {
  const html = read('renderer', 'library.html');
  const atTime = html.indexOf('id="data-time"');
  const atBtn = html.indexOf('id="data-refresh"');
  assert.ok(atTime > 0, '找不到 #data-time');
  assert.ok(atBtn > atTime, '「刷新」按钮必须排在 #data-time 之后（用户要求"数据时间右边"）');
  assert.match(html.slice(atBtn - 120, atBtn + 400), /title="[^"]*跳蚤价[^"]*"/,
    '按钮要有一句悬停说明（点下去会联网抓 8.5MB，用户得知道会发生什么）');
});

test('链路：api.refreshData -> data:refresh -> maybeAutoUpdate(priceOnly)', () => {
  const pre = read('preload.js');
  assert.match(pre, /refreshData:\s*\(\)\s*=>\s*ipcRenderer\.invoke\('data:refresh'\)/,
    'preload 没把 refreshData 暴露给渲染层');

  const main = read('main.js');
  const at = main.indexOf("ipcMain.handle('data:refresh'");
  assert.ok(at > 0, '主进程没有 data:refresh 处理器');
  const body = main.slice(at, at + 600);
  assert.match(body, /maybeAutoUpdate\(\{ priceOnly: true \}\)/, '手动刷新必须走价格那一路');
  assert.doesNotMatch(body, /priceOnly: false/, '别让按钮去抓任务/地图（会整页 reload）');
});

test('不排队：后台正在跑就回报 busy', () => {
  const main = read('main.js');
  const at = main.indexOf('async function maybeAutoUpdate');
  assert.ok(at > 0, '找不到 maybeAutoUpdate');
  const body = main.slice(at, at + 900);
  assert.match(body, /if \(autoUpdateRunning\) return \{ busy: true/,
    '正在跑的时候必须立刻返回 busy —— 两个 fetch 脚本同时写同一个 dump 会互相覆盖');
  // 正常跑完要把结果带回去，按钮才知道是"成功"还是"失败"
  assert.match(main.slice(at, at + 6000), /return \{\s*busy: false, okFiles: \[\.\.\.okFiles\], pricesUpdated,/,
    'maybeAutoUpdate 没把 pricesUpdated 返回出去，按钮分不清成功失败');
});

test('过期检查只读 fetchedAt，不整份 JSON.parse（30MB 同步解析会卡主进程）', () => {
  const main = read('main.js');
  const at = main.indexOf('async function maybeAutoUpdate');
  const body = main.slice(at, at + 2500);
  assert.match(body, /readFetchedAt\(p\)/, '过期检查没走只读文件头的 readFetchedAt');
  assert.ok(!/JSON\.parse\(fs\.readFileSync\(p/.test(body), '过期检查又整份 JSON.parse 了');
  assert.match(main, /function readFetchedAt\(file\)[\s\S]{0,200}readHead\(file, 64 \* 1024\)/, 'readFetchedAt 没只读文件头');
});

test('时序：先挂 prices:updated 监听，再调 refreshData', () => {
  const src = read('renderer', 'library.js');
  const at = src.indexOf('function wireDataRefresh');
  assert.ok(at > 0, '找不到 wireDataRefresh');
  const body = src.slice(at, at + 2000);
  const iWait = body.indexOf('const waiter = nextPricesEvent(');
  const iCall = body.indexOf('await api.refreshData()');
  assert.ok(iWait > 0 && iCall > 0, '找不到 nextPricesEvent / refreshData 的调用');
  assert.ok(iWait < iCall,
    'nextPricesEvent 必须在 refreshData 之前挂上：主进程先发事件再返回 IPC，挂晚了永远等不到');
});

test('事件没来要兜底重读，失败不能假装成功', () => {
  const src = read('renderer', 'library.js');
  const at = src.indexOf('function wireDataRefresh');
  const body = src.slice(at, at + 2000);
  assert.match(body, /if \(!got\) await invalidatePriceDumps\(\)/,
    '没等到 prices:updated 就得自己重读一次，否则按钮转完圈数据还是旧的');
  assert.match(body, /restore\('刷新失败'/, '抓取失败要说失败，不能显示"已更新"');
  assert.match(body, /res\.busy/, 'busy 分支没处理，会掉进"刷新失败"里误导用户');
});

test('样式：刷新中有转圈、成功后变绿，不挤动顶栏', () => {
  const css = read('renderer', 'library.css');
  assert.match(css, /\.data-refresh\.busy::before/, '缺少刷新中的转圈');
  assert.match(css, /@keyframes data-refresh-spin/, '缺少转圈动画');
  assert.match(css, /\.data-refresh\.done/, '缺少"已更新"的绿色状态');
  // 按钮文字会变（刷新/刷新中/已更新/刷新失败），得留出固定宽度 + 不折行，否则顶栏会抖
  const block = (css.match(/\.data-refresh \{[^}]*\}/) || [''])[0];
  assert.match(block, /white-space:\s*nowrap/, '按钮应该 nowrap，别让文字折行');
  assert.match(block, /min-width:\s*\d+px/, '按钮要有 min-width：文字一变宽度，右边的搜索框就跟着抖');
});
