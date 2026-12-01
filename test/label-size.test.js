/**
 * 地名文字大小：与"图标最小/最大大小"联动 + 调节范围。
 *
 * 以前 mapLabelFontSize 里写死 min 10 / max 44，跟三个滑杆完全脱钩：
 *   - 把"图标最大大小"调到 16，地名照样能长到 44，图上就是"小图标 + 大字"；
 *   - 放大到一定倍数后地名卡在 44 不动，看着像"不跟随缩放"。
 *
 * 现在：下限 = max(8, 图标最小大小)，上限 = 图标最大大小 × 3，全由设置决定。
 * 另外查设置页与 settings-live 两处的滑杆范围是否一致 —— 只改一处是很容易犯的错。
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const REPO = path.join(__dirname, '..');
const VIEW = path.join(REPO, 'renderer', 'common', 'map-view.js');
const HTML = path.join(REPO, 'renderer', 'map.html');
const LIVE = path.join(REPO, 'renderer', 'common', 'settings-live.js');

const load = () => import('../renderer/common/map-view.js');
const DEFAULT_LIMITS = { min: 4, max: 13 }; // main.js DEFAULTS 的出厂值

test('上限跟着"图标最大大小"走：翻倍设置 -> 上限翻倍', async () => {
  const { mapLabelFontSize } = await load();
  const a = mapLabelFontSize(100, 1, false, { min: 4, max: 13 });
  const b = mapLabelFontSize(100, 1, false, { min: 4, max: 26 });
  assert.strictEqual(a, 39); // 13 × 3
  assert.strictEqual(b, 78); // 26 × 3
});

test('下限不低于 8px，且可以被"图标最小大小"抬高', async () => {
  const { mapLabelFontSize } = await load();
  assert.strictEqual(mapLabelFontSize(0.01, 1, false, DEFAULT_LIMITS), 8, '缩到极小时地名不该低于 8px');
  assert.strictEqual(mapLabelFontSize(0.01, 1, false, { min: 20, max: 40 }), 20, '最小大小调到 20 时下限应跟到 20');
});

test('倍率拖到 0.1 时字号真的变小（下限跟着倍率走，别被 8px 托死）', async () => {
  const { mapLabelFontSize } = await load();
  const one = mapLabelFontSize(1, 1, false, DEFAULT_LIMITS);
  const tiny = mapLabelFontSize(1, 0.1, false, DEFAULT_LIMITS);
  assert.ok(tiny < one, '0.1 倍没比 1 倍小，说明被固定下限卡住了');
  // 下限会跟着倍率缩到 2px，但"图标最小大小"= 4 会把它抬到 4
  assert.strictEqual(tiny, 4, '0.1 倍应落到图标最小大小（4px）');
  assert.strictEqual(mapLabelFontSize(1, 0.1, false, { min: 2, max: 13 }), 2, '图标最小调到 2 时应能到 2px');
  // 0.5 倍也应该明显小于 1 倍（以前这段是死区）
  assert.ok(mapLabelFontSize(1, 0.5, false, DEFAULT_LIMITS) < one);
});

test('地名跟着缩放走：字号随 sf 递增，撞上限才停', async () => {
  const { mapLabelFontSize } = await load();
  const sizes = [0.5, 1, 1.5, 2, 3, 10].map((sf) => mapLabelFontSize(sf, 0.8, false, DEFAULT_LIMITS));
  for (let i = 1; i < sizes.length; i++) {
    assert.ok(sizes[i] >= sizes[i - 1], `sf 变大字号反而变小：${JSON.stringify(sizes)}`);
  }
  assert.ok(sizes[1] > sizes[0], 'sf 从 0.5 到 1 地名没变（说明被下限卡死了）');
  assert.ok(sizes[3] > sizes[2], 'sf 从 1.5 到 2 地名没变（说明被上限卡死了）');
  assert.strictEqual(sizes[5], 39, 'sf 极大时应停在上限 39');
});

test('地名文字大小倍率仍然生效（未被上限吃掉时）', async () => {
  const { mapLabelFontSize } = await load();
  const one = mapLabelFontSize(0.3, 1, false, DEFAULT_LIMITS);
  const two = mapLabelFontSize(0.3, 2, false, DEFAULT_LIMITS);
  assert.ok(two > one, '把"地名文字大小"调大，字号没变');
});

test('调用点把图标大小设置传进去了，且不再写死 10/44', () => {
  const src = fs.readFileSync(VIEW, 'utf8');
  assert.doesNotMatch(src, /const min = mini \? 8 : 10;/, '又退回写死的下限了');
  assert.doesNotMatch(src, /const max = mini \? 26 : 44;/, '又退回写死的上限了');
  assert.match(src, /mapLabelFontSize\(sf, this\.labelScale, this\.mini, \{ min: this\.markerMinSize, max: this\.markerMaxSize \}\)/,
    '调用点没把图标大小设置传进去');
});

test('设置页与 settings-live 的四个滑杆范围一致', () => {
  const html = fs.readFileSync(HTML, 'utf8');
  const live = fs.readFileSync(LIVE, 'utf8');
  const pairs = [
    ['set-marker-scale', 'markerScale'],
    ['set-marker-min', 'markerMinSize'],
    ['set-marker-max', 'markerMaxSize'],
    ['set-label-scale', 'labelScale'],
  ];
  for (const [id, key] of pairs) {
    const h = html.match(new RegExp(`id="${id}"[^>]*min="([\\d.]+)"[^>]*max="([\\d.]+)"`));
    const l = live.match(new RegExp(`path: '${key}'[^}]*min: ([\\d.]+), max: ([\\d.]+)`));
    assert.ok(h, `map.html 里找不到 ${id} 的 min/max`);
    assert.ok(l, `settings-live.js 里找不到 ${key} 的 min/max`);
    assert.deepStrictEqual([h[1], h[2]], [l[1], l[2]],
      `${key} 的滑杆范围两处不一致：map.html ${h[1]}~${h[2]}，settings-live ${l[1]}~${l[2]}`);
  }
});

test('调节范围已经扩大（别再缩回去）', () => {
  const live = fs.readFileSync(LIVE, 'utf8');
  const range = (key) => {
    const m = live.match(new RegExp(`path: '${key}'[^}]*min: ([\\d.]+), max: ([\\d.]+)`));
    return [Number(m[1]), Number(m[2])];
  };
  assert.deepStrictEqual(range('markerScale'), [0.4, 3]);
  assert.deepStrictEqual(range('markerMinSize'), [2, 40]);
  assert.deepStrictEqual(range('markerMaxSize'), [8, 120]);
  assert.deepStrictEqual(range('labelScale'), [0.1, 4]);
});
