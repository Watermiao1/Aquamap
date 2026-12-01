'use strict';

/**
 * 顶栏「固定地图方向」：从"可切换" → "永久固定" → **按钮彻底删掉**。
 *
 * 用户原话（2026-11-12）："永久固定地图方向，永远正北"，随后又说
 * "固定地图方向的按钮没删，设置里的也没删" —— 所以按钮和设置项都不该再出现在界面上，
 * 状态永久为「正北朝上」，不给用户任何关掉的入口。
 *
 * 这几条钉住两件事：
 *   1) 界面里找不到「固定地图方向」按钮、也找不到「随角色朝向旋转」设置项；
 *   2) 任何路径都不能把主地图转起来（初始化 / 设置补丁 / 定位恢复视口）。
 *
 * 雷达（minimap.js）是另一个 MapView 实例，2026-11-12 起也一起固定为正北。
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf-8');

const html = read('renderer/map.html');
const js = read('renderer/map.js');
const mv = read('renderer/common/map-view.js');
const mini = read('renderer/minimap.js');
const live = read('renderer/common/settings-live.js');

test('界面里已经没有「固定地图方向」按钮和「随朝向旋转」设置项', () => {
  assert.ok(!/id="btn-rotate"/.test(html), 'map.html 里还留着 #btn-rotate 按钮');
  assert.ok(!html.includes('固定地图方向'), 'map.html 里还有「固定地图方向」字样');
  assert.ok(!/id="set-mini-rotate"/.test(html), '设置里还留着 #set-mini-rotate 复选框');
  assert.ok(!html.includes('随角色朝向旋转'), '设置里还有「随角色朝向旋转」文案');
  assert.ok(!live.includes('set-mini-rotate'), 'settings-live 里还挂着 #set-mini-rotate');
  assert.ok(!live.includes("'miniRotate'"), 'settings-live 里还在写 miniRotate');
  // 样式也别留悬空选择器
  assert.ok(!read('renderer/map.css').includes('#btn-rotate'), 'map.css 里还留着 #btn-rotate 的样式');
  // "车头朝上"这个说法不再出现在界面上
  assert.ok(!html.includes('车头朝上'), 'map.html 里不该再有"车头朝上"');
  assert.ok(!read('README.md').includes('车头朝上'), 'README 里不该再有"车头朝上"');
});

test('主窗口：任何路径都不能把地图转起来', () => {
  assert.ok(!/onToggle\('#btn-rotate'/.test(js), '还留着按钮的切换监听');
  // 元素已经从 map.html 删了。残留的兼容写法必须带可选链（?.），否则 init 会抛错；
  // 只禁"硬操作"，允许 $('#btn-rotate')?.xxx 这种安全写法。
  assert.ok(!/\$\('#btn-rotate'\)(?!\?)/.test(js), 'map.js 还在硬操作 #btn-rotate（元素已经删了，会抛错）');
  assert.ok(!/api\.setConfig\(\{ rotateWithHeading:/.test(js), '还在写 rotateWithHeading');
  // 初始化：不看配置，直接锁死
  assert.match(js, /view\.setViewMode\(\{ rotate: false \}\)/, '初始化没把旋转关掉');
  assert.ok(!/const fixedDirection = state\.cfg\.rotateWithHeading/.test(js), '初始化还在读 rotateWithHeading');
  // 设置补丁推来 true 也要忽略
  const patch = js.slice(js.indexOf("if ('rotateWithHeading' in patch)"), js.indexOf("if ('miniVisible' in patch)"));
  assert.match(patch, /view\.setViewMode\(\{ rotate: false \}\)/, '设置补丁里的 rotateWithHeading 没被忽略');
  assert.ok(!/setViewMode\(\{ rotate: !!patch\.rotateWithHeading \}\)/.test(patch), '设置补丁还能把地图转起来');
  // 定位/聚焦时恢复视口，rot 必须硬写 0（别把上次旋转角带回来）
  assert.match(js, /view\.setViewport\(\{ cx: p\.x, cy: p\.y, scale, rot: 0 \}\)/, '定位时没把 rot 固定为 0');
});

test('雷达也固定正北：老配置里的 miniRotate 一律忽略', () => {
  assert.ok(!/s\.config\.miniRotate/.test(mini), 'minimap.js 还在读 miniRotate（设置项已经删了）');
  assert.match(mini, /const nextRotate = false;/, 'minimap.js 应该把旋转恒定为 false');
});

test('MapView：旋转角只在"随朝向旋转"时非 0，且切换后立刻重画', () => {
  assert.match(mv, /#targetRotation\(\)\s*\{[\s\S]{0,200}?this\.rotate && this\.heading/,
    '#targetRotation 应该只在 rotate 且拿到 heading 时给角度');
  assert.match(mv, /#targetRotation\(\)\s*\{[\s\S]{0,220}?: 0;/, '否则固定 0（正北朝上）');
  // 只切方向（follow 关着 / 标注模式里）也要立刻重画，不能等下一次定位
  assert.match(mv, /else if \(rotate !== undefined\) this\.#applyRotation\(\)/,
    '切换固定方向后要立刻按新角度重画');
  assert.match(mv, /#applyRotation\(\)\s*\{[\s\S]{0,200}?#renderTransform\(\)/, '#applyRotation 里要真正重画');
  assert.ok(!mv.includes('#centerOnPlayer(recompute)'), '那个没人用的 recompute 参数应该已经删掉');
});
