'use strict';

/**
 * 雷达两个小按钮（右上「人居中」/ 右下「锁·解锁」）的**命中区域**。
 *
 * 雷达是点击穿透窗口：只有光标落进主进程认定的矩形里才临时
 * `setIgnoreMouseEvents(false)`。这个矩形一旦给大，按钮**外面**那几像素就点不透
 * （点不到游戏），用户 2026-11-16 报的就是这个：
 *   「鼠标放在"人居中"上方几个像素，不能透过小地图点到游戏内」「解锁按钮也一样」。
 *
 * 两个来源：
 *   1. `pad` 容差 —— 原来 6px，上下左右各多一圈；
 *   2. 渲染层还没上报时的**兜底矩形** —— 原来比按钮实际位置往上一截。
 *
 * 这里把数值钉死，别哪天为了"好点"又放宽。
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf-8');

/** 取主进程里那段命中判定（从 `const pad =` 到 `const onBar =`） */
function hitBlock() {
  const main = read('main.js');
  const a = main.indexOf('const pad =');
  assert.ok(a > 0, '找不到命中判定里的 const pad');
  const b = main.indexOf('const onBar =', a);
  assert.ok(b > a, '找不到 const onBar');
  return main.slice(a, b);
}

test('容差 pad 不能超过 3px（大了就会挡住游戏点击）', () => {
  const block = hitBlock();
  const m = block.match(/const pad = (\d+);/);
  assert.ok(m, 'pad 不是字面量数字了，断言失效');
  const pad = Number(m[1]);
  assert.ok(pad <= 3, `pad = ${pad}px，按钮上下会各多出一圈可点区域（用户报的"上方几个像素点不透"）`);
  assert.ok(pad >= 1, 'pad 太小会让按钮边缘因为亚像素抖动点不到');
});

test('「人居中」兜底矩形跟 CSS 对齐（right:2px / top:6px，高约 22px）', () => {
  const block = hitBlock();
  const m = block.match(/c\.y >= b\.y \+ (\d+) && c\.y <= b\.y \+ (\d+)\);/);
  assert.ok(m, '找不到「人居中」兜底的 y 范围');
  const top = Number(m[1]);
  const bottom = Number(m[2]);
  assert.strictEqual(top, 6, `兜底从 y+${top} 起算，CSS 是 top:6px`);
  assert.ok(bottom - top <= 26, `兜底高度 ${bottom - top}px，按钮实际只有 ~22px`);
});

test('「锁/解锁」兜底矩形跟 CSS 对齐（right/bottom:3px，约 52x21）', () => {
  const main = read('main.js');
  const m = main.match(/miniUnlockRect \|\| \{ x: b\.width - (\d+), y: b\.height - (\d+), w: (\d+), h: (\d+) \}/);
  assert.ok(m, '找不到「锁/解锁」的兜底矩形');
  const [, , yOff, , h] = m.map(Number);
  assert.strictEqual(yOff, 24, `兜底 y = height-${yOff}，CSS 是 bottom:3px + 高 21px`);
  assert.ok(h <= 22, `兜底高度 ${h}px，按钮实际约 21px`);
});

test('窗口尺寸变化后两个矩形都要重报', () => {
  const js = read('renderer/minimap.js');
  const at = js.indexOf('function syncDiscSize()');
  assert.ok(at > 0, '找不到 syncDiscSize');
  const end = js.indexOf('\n}', at);
  const block = js.slice(at, end);
  assert.match(block, /reportLockBarRect/, 'syncDiscSize 没重报「锁/解锁」矩形');
  assert.match(
    block,
    /reportCenterRect/,
    'syncDiscSize 没重报「人居中」矩形 —— 改过雷达窗口大小后判定还用旧坐标，按钮会点不透/点不到',
  );
});
