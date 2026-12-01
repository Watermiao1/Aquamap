'use strict';

/**
 * 每张地图各自记住缩放倍率，切图时恢复。
 *
 * 需求演进：
 *   1) 用户："工厂的默认缩放太小" -> 先做成"换图不重置缩放"；
 *   2) 再确认："记录每个地图调整的倍率，每次切换地图调用" —— 全局保留一个倍率不够用，
 *      从小图切到大图会只剩一小块。所以按 detail.id 各存一份。
 *
 * 规则：
 *   - 切到某张图：有记录就用记录，没有就"整图适配"（首次来这张图）；
 *   - 用户缩放（滚轮 / 自动缩放）后防抖 400ms 写回这张图；
 *   - refScale（图标大小基准）每张图按自己的整图适配算 —— 否则换到尺寸差很多的图时
 *     view.scale / refScale 会差几十倍，图标直接炸开；
 *   - 雷达窗口不参与（它的缩放由半径决定，见 minimap.js#centerOnMap）。
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf-8');
const SRC = read('renderer/common/map-view.js');

/** setMap 里"视野"那一段 */
function viewportBlock() {
  const start = SRC.indexOf('// 视野中心回到新图中心');
  assert.ok(start > 0, '没找到 setMap 的视野段');
  const end = SRC.indexOf('this.#renderTransform();', start);
  assert.ok(end > start);
  return SRC.slice(start, end);
}

test('切图时优先用这张图记住的倍率，没有就"整图适配 × 2"（视野装地图一半）', () => {
  const block = viewportBlock();
  // 2026-11-30：读记录改叫 savedRaw（要先过合理性检查再用），默认倍率基准改成 refScale
  assert.match(block, /const savedRaw = this\.scaleStore \? this\.scaleStore\.get\(detail\.id\) : null;/, '没读该图的记录');
  assert.match(block, /const fallback = Math\.min\(60, Math\.max\(this\.refScale \* DEFAULT_ZOOM_FACTOR, 0\.02\)\);/, '首次进入的默认倍率没按"整图适配 × 倍率"算');
  assert.match(block, /this\.view\.scale = saved != null \? saved : fallback;/, '有记录时没用记录');
  // 倍率常量 = 2（地图的一半），单独导出一处，别散落在代码里
  const m = /export const DEFAULT_ZOOM_FACTOR = ([\d.]+);/.exec(SRC);
  assert.ok(m, '缺少 DEFAULT_ZOOM_FACTOR 常量');
  assert.strictEqual(Number(m[1]), 2, '默认缩放应该是整图适配的 2 倍（地图的一半）');
});

test('refScale 每张图按自己的适配值算（不能沿用上一张图）', () => {
  const block = viewportBlock();
  assert.match(block, /this\.refScale = Math\.max\(fitScale, 0\.02\);/, 'refScale 没按当前图重算');
  assert.ok(!/this\.refScale = this\.view\.scale;/.test(block), 'refScale 又跟着 view.scale 走了（放大过的图会把图标基准带歪）');
});

test('只有用户手势才写记录：滚轮/双击写，程序自动缩放不写', () => {
  // 滚轮缩放走 #zoomAt -> #retarget（只重画、不发 onViewChange），这是"没能记住"的元凶
  const z = /#zoomAt\(mx, my, factor\) \{[\s\S]*?\n  \}/.exec(SRC);
  assert.ok(z, '缺少 #zoomAt');
  assert.match(z[0], /this\.#rememberScale\(\);/, '滚轮缩放没有记录倍率（用户反馈的"没能记住"就是这条）');
  assert.match(z[0], /this\.userZoomed = true;/, '用户缩放后没标记"这张图用户自己定了倍率"');
  assert.match(z[0], /this\.onUserZoom/, '没有通知雷达切到"手动倍率优先"');

  // 关键回归：程序自己的缩放（定位自动缩放 / 雷达按半径重设 / 定位到某点）不能写记录。
  // 以前这三条路径都写，用户调好的倍率被自动值覆盖 -> "重启后记录又丢了"。
  const emit = /#emitView\(\) \{[\s\S]*?\n  \}/.exec(SRC);
  assert.ok(emit, '缺少 #emitView');
  assert.ok(!/#rememberScale/.test(emit[0]), '#emitView 又写记录了（拖动/跟随会把用户倍率覆盖掉）');
  const svp = /setViewport\(vp\) \{[\s\S]*?\n  \}/.exec(SRC);
  assert.ok(svp, '缺少 setViewport');
  assert.ok(!/#rememberScale/.test(svp[0]), 'setViewport 又写记录了（自动缩放会把用户倍率覆盖掉）');

  const r = /#rememberScale\(\) \{[\s\S]*?\n  \}/.exec(SRC);
  assert.ok(r, '缺少 #rememberScale');
  assert.match(r[0], /if \(!this\.scaleStore \|\| !this\.detail\) return;/, '没有 store / 没有当前图时必须直接返回');
  assert.match(r[0], /this\.scaleStore\.set\(this\.detail\.id, s\)/, '没有写入记录');
  assert.ok(!/setTimeout\(/.test(r[0]), '又加回防抖了：调完立刻关软件就会丢');
});

test('同步写 + 有诊断日志（调完立刻关软件也不丢，出问题能查）', () => {
  // 滚轮一格一个事件，频率很低，没必要防抖；防抖反而留下"调完马上关就丢"的窗口
  assert.ok(!/_scaleTimer|_pendingScale|flushScale/.test(SRC), '还留着防抖定时器');
  assert.match(SRC, /#diag\(`save \$\{this\.detail\.id\} = \$\{v\}`\)/, '写入后没打诊断日志');
  assert.match(SRC, /#diag\(`setMap \$\{detail\.id\} saved=/, 'setMap 没打"读到了什么记录"的日志');
  // 日志要走 IPC 进 app.log（渲染层 console 在主进程日志里看不到）
  assert.match(read('main.js'), /ipcMain\.on\('app:log'/, '主进程没接渲染层日志');
  assert.match(read('preload.js'), /logToApp:/, 'preload 没暴露 logToApp');
});

test('主窗口和雷达窗口各用一份记录，键不同（两套倍率含义不一样）', () => {
  assert.match(read('renderer/map.js'), /new MapView\(\$\('#map-root'\), \{ scaleStore: createScaleStore\(window\.localStorage\) \}\)/, '主窗口没接上');
  const mini = read('renderer/minimap.js');
  assert.match(mini, /new MapView\(document\.getElementById\('mini-root'\), \{ mini: true, scaleStore: miniScales \}\)/, '雷达窗口没接上');
  assert.match(mini, /createScaleStore\(window\.localStorage, 'mapScales\.mini\.v1'\)/, '雷达和主窗口共用了一个键，会互相覆盖');
});

test('雷达切图/回退视野时恢复该图的倍率，而不是永远回标准视野', () => {
  const mini = read('renderer/minimap.js');
  assert.match(mini, /function centerOnMap\(scaleOverride\)/, 'centerOnMap 不支持传入倍率');
  assert.match(mini, /centerOnMap\(miniScales\.get\(detail\.id\)\)/, '雷达换图后没恢复该图倍率');
  assert.match(mini, /function savedMiniScale\(\)/, '缺少 savedMiniScale');
  // "没有玩家"的几个回退路径也要用记录，否则切图后一推送就被打回标准视野
  const hits = mini.match(/centerOnMap\(savedMiniScale\(\)\)/g) || [];
  assert.ok(hits.length >= 3, `只有 ${hits.length} 处回退用了记录，应该至少 3 处`);
});
