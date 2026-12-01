'use strict';

/**
 * OCR 查价浮窗的位置。
 *
 * 用户报的："查价窗口跑到屏幕外去了"。原因是位置写死成"光标右下方固定偏移"：
 * 贴着屏幕右边/下边按 Ctrl+Alt+Q 时，窗口有一半在屏幕外，看着就像没查出来。
 * 这里锁死三条：完整落在工作区内、下方放不下就翻到上方、左右放不下就贴边。
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf-8');
const { placePopup } = require('../src/popup-position.js');

const WA = { x: 0, y: 0, width: 1920, height: 1040 }; // 1080 屏去掉任务栏
const SIZE = { w: 360, h: 200 };

/** 完整落在工作区里（宽/高都比屏幕小的前提下） */
function inside(pos, size, wa) {
  return pos.x >= wa.x && pos.y >= wa.y
    && pos.x + size.w <= wa.x + wa.width
    && pos.y + size.h <= wa.y + wa.height;
}

test('屏幕中间：默认在光标下方、水平居中', () => {
  assert.deepStrictEqual(placePopup({ x: 900, y: 500 }, SIZE, WA, { gap: 6 }), { x: 720, y: 506 });
});

test('贴着下边：翻到光标上方（不能掉出屏幕）', () => {
  const pos = placePopup({ x: 900, y: 1000 }, SIZE, WA, { gap: 6 });
  assert.ok(inside(pos, SIZE, WA), `跑出屏幕了：${JSON.stringify(pos)}`);
  assert.ok(pos.y + SIZE.h <= 1000, '应该整体挪到光标上方');
});

test('贴着右下角：两个方向一起收', () => {
  const pos = placePopup({ x: 1915, y: 1035 }, SIZE, WA, { gap: 6 });
  assert.deepStrictEqual(pos, { x: 1560, y: 829 });
  assert.ok(inside(pos, SIZE, WA));
});

test('贴着左边：贴左而不是负坐标', () => {
  const pos = placePopup({ x: 12, y: 300 }, SIZE, WA, { gap: 6 });
  assert.strictEqual(pos.x, 0);
  assert.ok(inside(pos, SIZE, WA));
});

test('上下都放不下（屏幕太矮）：贴底边，仍然完整可见', () => {
  const wa = { x: 0, y: 0, width: 1920, height: 210 };
  const pos = placePopup({ x: 900, y: 200 }, SIZE, wa, { gap: 6 });
  assert.strictEqual(pos.y, 10, 'bottom - h');
  assert.ok(inside(pos, SIZE, wa));
});

test('多显示器（工作区在负坐标）：夹在那一块屏里', () => {
  const wa = { x: -1920, y: 0, width: 1920, height: 1040 }; // 副屏在左边
  const pos = placePopup({ x: -10, y: 100 }, SIZE, wa, { gap: 6 });
  assert.ok(inside(pos, SIZE, wa), `跑出副屏了：${JSON.stringify(pos)}`);
  assert.strictEqual(pos.x, -360, '贴副屏右边');
});

test('浮窗比屏幕还大：贴左上角，不出现负偏移', () => {
  const pos = placePopup({ x: 500, y: 500 }, { w: 2400, h: 2000 }, WA, { gap: 6 });
  assert.deepStrictEqual(pos, { x: 0, y: 0 });
});

test('扫一遍边界：任何光标位置都不能把窗口推出屏幕', () => {
  const wa = { x: 0, y: 0, width: 1920, height: 1040 };
  for (const cx of [-50, 0, 1, 180, 960, 1739, 1740, 1919, 2000]) {
    for (const cy of [-50, 0, 1, 100, 840, 841, 1039, 1100]) {
      const pos = placePopup({ x: cx, y: cy }, SIZE, wa, { gap: 6 });
      assert.ok(inside(pos, SIZE, wa), `光标 (${cx},${cy}) -> ${JSON.stringify(pos)} 出界`);
    }
  }
});

test('接线：查价浮窗用的是 placePopup，不再有写死的 -180 偏移', () => {
  const main = read('main.js');
  assert.match(main, /require\('\.\/src\/popup-position'\)/, 'main.js 没引入 popup-position');
  assert.match(main, /placePopup\(pt, \{ w: ww, h: wh \}/, '查价浮窗没有按工作区夹位置');
  assert.ok(!/pt\.x - 180/.test(main), '还留着写死的 -180 偏移（贴着屏幕边就会跑出去）');
  // 尺寸要从窗口真实尺寸来（内容行数不同高度不同）
  assert.match(main, /win\.getSize\(\)/, '没读窗口真实尺寸');
});
