'use strict';

/**
 * 玩家箭头放大到 1.5 倍。
 *
 * 用户要求："玩家的大小增加到1.5倍"。
 *
 * 这个需求看着只是一处乘法，但实际有个坑：
 *   箭头尺寸是 `Math.max(下限, Math.min(上限, 基准 * pScale))` 三段钳制出来的。
 *   如果只把"基准"乘 1.5、忘了把上下限也乘 1.5，那么
 *     - 中等缩放时会被 `markerMaxSize * 0.7` 直接卡住（实际只大了 1.28 倍，用户会觉得没生效）；
 *     - 缩到最小时会被 `markerMinSize * 0.6` 卡住（一点都没变大）。
 *   所以这里既查"三处都乘了倍率"，也用数值扫一遍各种缩放/主图雷达，确认结果恰好是 1.5 倍。
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf-8');

const SRC = read('renderer/common/map-view.js');

/** 取出 `const size = Math.max(...);` 那一段源码（到 rot 那一行为止，避开嵌套括号的解析麻烦） */
function sizeExpr() {
  const start = SRC.indexOf('const size = Math.max(');
  assert.ok(start > 0, '没找到玩家箭头尺寸计算那一行（是不是被重写了？）');
  const end = SRC.indexOf('const rot =', start);
  assert.ok(end > start, '尺寸计算和朝向计算之间没找到边界');
  return SRC.slice(start, end);
}

test('倍率常量为 1.5，并且是从一处导出（主图/雷达共用）', () => {
  const m = /export const PLAYER_ARROW_SCALE = ([\d.]+);/.exec(SRC);
  assert.ok(m, '缺少导出的 PLAYER_ARROW_SCALE 常量');
  assert.strictEqual(Number(m[1]), 1.5);
  // 两个窗口都 import 同一个引擎，所以只要引擎里是 1.5 就都生效
  assert.match(read('renderer/map.js'), /from '\.\/common\/map-view\.js'/);
  assert.match(read('renderer/minimap.js'), /from '\.\/common\/map-view\.js'/);
});

test('下限、上限、基准三处都乘了倍率（少乘一处就会被钳制吃掉）', () => {
  const expr = sizeExpr();
  const hits = expr.match(/PLAYER_ARROW_SCALE/g) || [];
  assert.strictEqual(hits.length, 3, `倍率只出现在 ${hits.length} 处，应该是 3 处（min 钳制 / max 钳制 / 基准）`);
});

test('各种缩放下都恰好是原来的 1.5 倍（含主图与雷达）', () => {
  const expr = sizeExpr();
  const nums = expr.match(/\d+(?:\.\d+)?/g).map(Number);
  // 源码里出现的数字依次是 0.6 / 0.7 / 6 / 18（顺序改了也能兜住：取前四个）
  const [minK, maxK, miniBase, mainBase] = nums;
  assert.deepStrictEqual([minK, maxK, miniBase, mainBase], [0.6, 0.7, 6, 18], '尺寸系数被改过，请同步更新本测试');

  const markerMinSize = 9;
  const markerMaxSize = 22;
  const scale = 1.5;

  const calc = (mini, pScale, k) =>
    Math.max(markerMinSize * minK * k, Math.min(markerMaxSize * maxK * k, (mini ? miniBase : mainBase) * pScale * k));

  // 主图：pScale 被夹在 [0.3, ∞)，把从最小到放大 8 倍都扫一遍
  for (const pScale of [0.3, 0.5, 0.8, 1, 1.5, 2, 3, 5, 8]) {
    const before = calc(false, pScale, 1);
    const after = calc(false, pScale, scale);
    assert.ok(Math.abs(after / before - scale) < 1e-9, `主图 pScale=${pScale} 只放大了 ${(after / before).toFixed(3)} 倍`);
  }
  // 雷达：pScale 恒为 1
  const miniBefore = calc(true, 1, 1);
  const miniAfter = calc(true, 1, scale);
  assert.ok(Math.abs(miniAfter / miniBefore - scale) < 1e-9, `雷达只放大了 ${(miniAfter / miniBefore).toFixed(3)} 倍`);

  // 顺带记一下实际像素，方便以后 review 时知道"多大算大"
  const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} != ${b}`);
  assert.strictEqual(miniBefore, 6);
  assert.strictEqual(miniAfter, 9);
  near(calc(false, 1, 1), 15.4);
  near(calc(false, 1, scale), 23.1);
});

test('脉冲光圈跟着箭头一起放大，不额外放大（否则光晕会盖掉半个屏幕）', () => {
  const start = SRC.indexOf('class="player-pulse"');
  assert.ok(start > 0, '没找到玩家脉冲光圈');
  const line = SRC.slice(Math.max(0, start - 120), start + 60);
  assert.match(line, /r="\$\{size \* 0\.7\}"/, '光圈半径应仍按 size 的比例取，别写死数字');
});
