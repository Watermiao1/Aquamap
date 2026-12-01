'use strict';

/**
 * 图例每行右侧的两颗小按钮（用户 2026-11-15）：
 *   1) 「→」：在地图上**轮流定位**这一类的标记（按距玩家由近到远，点一次换一个）；
 *   2) 「Nx」：单独调**这一类**图标的大小，1x → 2x → 3x → 4x 循环，存进配置。
 *
 * 这里盯三件事：
 *   - 按钮真的接上了（不是只画了个壳）；
 *   - 倍率真的乘到图标尺寸上，且和全局"标记大小"是乘法关系；
 *   - 配置只收 1~4 的整数，雷达也吃同一份。
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf-8');

test('图例每行有「→」轮流定位与「Nx」倍率按钮', () => {
  const js = read('renderer/map.js');
  assert.match(js, /const legendCursor = new Map\(\);/, '没有记住"上次点到第几个"的游标');
  assert.match(js, /gotoBtn\.className = 'legend-goto'/, '没有「→」按钮');
  assert.match(js, /zoomBtn\.className = 'legend-zoom'/, '没有「Nx」按钮');
  // 箭头：取这一类的标记 -> 定位 -> 游标前移
  assert.match(js, /const marks = view\.markersOfGroup\(it\.id\);/, '箭头没有按图例项取标记');
  assert.match(js, /focusWorld\(m\.x, m\.z\);/, '箭头没有真的把地图移过去');
  assert.match(js, /legendCursor\.set\(it\.id, \(at \+ 1\) % marks\.length\);/, '游标没有循环前进');
  // 倍率：0.5 → 1 → 2 → 3 → 4 → 0.5（用户 2026-11-15 追加 0.5x）
  assert.match(js, /const SCALE_STEPS = \[0\.5, 1, 2, 3, 4\];/, '倍率档位表不是 0.5~4');
  assert.match(js, /const next = SCALE_STEPS\[\(at \+ 1\) % SCALE_STEPS\.length\];/, '倍率不是按档位循环');
  assert.match(js, /api\.setConfig\(\{ markerGroupScales: scales \}\)/, '倍率没有落盘');
});

test('点「→」定位后自动弹出该点的信息卡（左上角）', () => {
  const js = read('renderer/map.js');
  assert.match(js, /function openMarkerCard\(m\) \{/, '没有统一的"打开某个标记的卡"函数');
  assert.match(js, /if \(m\.questItem && m\.questZone\) showQuestCard\(m\.questItem, m\.questZone\);/,
    '任务区域/刷新点没有走任务详情卡');
  assert.match(js, /openMarkerCard\(m\);\s*\/\/ 定位过去的同时/, '箭头定位后没有弹卡');
});

test('任务区域/刷新点也能被箭头取到（它们不在 markerCache 里）', () => {
  const mv = read('renderer/common/map-view.js');
  assert.match(mv, /if \(groupKey === 'quest:zone' \|\| groupKey === 'quest:spot'\)/,
    'markersOfGroup 没处理任务组');
  assert.match(mv, /questItem: it, questZone: z/, '任务点没带上 item/zone，弹不出任务卡');
});

test('行是 <label>：两颗按钮都要拦事件，否则会顺带勾/取消勾这一行', () => {
  const js = read('renderer/map.js');
  const at = js.indexOf("gotoBtn.className = 'legend-goto'");
  assert.ok(at > 0);
  const seg = js.slice(at, at + 2200);
  const guards = (seg.match(/e\.preventDefault\(\);/g) || []).length;
  const stops = (seg.match(/e\.stopPropagation\(\);/g) || []).length;
  assert.ok(guards >= 2, `两颗按钮都要 preventDefault，实际 ${guards} 处`);
  assert.ok(stops >= 2, `两颗按钮都要 stopPropagation，实际 ${stops} 处`);
});

test('玩家 / 轨迹 / 标注 / 队友这些项不给箭头（它们不是地图上的图标点）', () => {
  const js = read('renderer/map.js');
  assert.match(js, /const noGoto = it\.id === 'player' \|\| it\.id === 'trail' \|\| it\.id === 'anno'/,
    '没有排除玩家/轨迹/标注');
  assert.match(js, /String\(it\.id\)\.startsWith\('peer:'\)/, '没有排除队友项');
});

test('倍率乘到图标尺寸上（全局「标记大小」× 单类倍率）', () => {
  const mv = read('renderer/common/map-view.js');
  assert.match(mv, /setMarkerGroupScales\(map\) \{/, '没有 setMarkerGroupScales');
  assert.match(mv, /markerGroupScale\(groupKey\) \{/, '没有查询单类倍率的方法');
  assert.match(mv, /const gScale = this\.markerGroupScale\(m\.group\);/, '图标尺寸没有乘单类倍率');
  assert.match(mv, /min\(this\.markerMaxSize, rawSize\)\) \* gScale/, '倍率没乘在钳制之后的尺寸上');
  assert.match(mv, /mapLabelFontSize\([^)]*\) \* gScale/, '地名文字也要跟着放大');
});

test('markersOfGroup：按距玩家由近到远排（没有玩家时保持原顺序）', () => {
  const mv = read('renderer/common/map-view.js');
  const at = mv.indexOf('markersOfGroup(groupKey) {');
  assert.ok(at > 0, '没有 markersOfGroup');
  // 2026-11-15：函数里又加了「任务区域/刷新点从 questItems 取」的分支，窗口放宽到 1600
  const seg = mv.slice(at, at + 1600);
  assert.ok(seg.includes('m.group === groupKey'), '没有按 group 过滤');
  assert.ok(seg.includes('Number.isFinite(m.x)'), '没有过滤掉坐标无效的标记');
  assert.ok(/Math\.hypot\(a\.x - me\.x, a\.z - me\.z\)/.test(seg), '没有按距玩家排序');
});

test('配置：默认空对象、只收 1~4 整数、雷达也吃同一份', () => {
  const main = read('main.js');
  assert.match(main, /markerGroupScales: \{\},/, '默认配置里没有 markerGroupScales');
  assert.match(main, /function isGroupScale\(n\) \{/, '没有倍率合法性判定');
  assert.match(main, /n === 0\.5 \|\| \(Number\.isInteger\(n\) && n >= 1 && n <= 4\)/,
    '倍率判定没包含 0.5 档 / 没夹在 4x 以内');
  const mini = read('renderer/minimap.js');
  assert.match(mini, /view\.setMarkerGroupScales\(s\.config\.markerGroupScales \|\| null\)/,
    '雷达没有应用同一份倍率');
});

test('两颗按钮有样式（小、不撑破图例行）', () => {
  const css = read('renderer/map.css');
  assert.match(css, /\.legend-goto, \.legend-zoom \{/, '没有按钮样式');
  assert.match(css, /\.legend-zoom\.on \{/, '倍率 >1 时没有高亮态');
  assert.match(css, /\.legend-goto:disabled \{/, '没有禁用态（这一类没有标记时）');
});

// ---------------------------------------------------------------------------
// 每张图各自记住缩放 —— 但记下来的值必须过合理性检查
//
// 用户 2026-11-30：「为啥我切换到工厂是这样的」（截图里地图缩成中间一个小方块）。
// 日志里那张图记着 saved=0.01，而整图适配是 6.35 —— 于是每次切过去都是一个点，
// 用户也不知道去哪清。
// ---------------------------------------------------------------------------
test('记住的缩放是坏值（远小于整图适配）就丢掉，用回默认视野', () => {
  const mv = read('renderer/common/map-view.js');
  assert.match(mv, /const minSane = this\.refScale \* 0\.4;/, '没有合理性下限');
  assert.match(mv, /const saved = savedRaw != null && savedRaw >= minSane \? savedRaw : null;/, '坏值没被丢掉');
  // 必须在算完 refScale 之后才能判，否则比的是 undefined
  const refAt = mv.indexOf('this.refScale = Math.max(fitScale, 0.02);');
  const minAt = mv.indexOf('const minSane = this.refScale * 0.4;');
  assert.ok(refAt > 0 && minAt > refAt, 'refScale 必须在判断之前算好');
});

test('缩放下限跟着"整图适配"走，不是全局 0.01', () => {
  const mv = read('renderer/common/map-view.js');
  const zoomAt = mv.slice(mv.indexOf('#zoomAt(mx, my, factor)'), mv.indexOf('#zoomAt(mx, my, factor)') + 900);
  assert.match(zoomAt, /const minScale = Math\.max\(0\.02, \(this\.refScale \|\| 0\) \* 0\.5\);/, '缩放下限还是写死的');
  assert.ok(!/Math\.max\(0\.01, Math\.min\(60/.test(zoomAt), '还在用全局 0.01 下限');
});

test('坏倍率不许被存下来（防御：容器没布局时算出来的值）', () => {
  const mv = read('renderer/common/map-view.js');
  // 注意要锚在**定义**上：`this.#rememberScale();` 这个调用点在前面出现过
  const defAt = mv.indexOf('#rememberScale() {');
  const rem = mv.slice(defAt, defAt + 700);
  assert.match(rem, /if \(s < Math\.max\(0\.02, \(this\.refScale \|\| 0\) \* 0\.4\)\) return;/, '存之前没校验');
});
