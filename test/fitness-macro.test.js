'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { FITNESS_MACRO_DELAYS, normalizeFitnessDelays, runFitnessMacro } = require('../src/fitness-macro');

test('延迟表是 15 个合法毫秒值（具体数值允许用户随时微调）', () => {
  assert.strictEqual(FITNESS_MACRO_DELAYS.length, 15);
  for (const v of FITNESS_MACRO_DELAYS) {
    assert.ok(Number.isFinite(v) && v >= 0 && v <= 60000, `非法延迟：${v}`);
  }
});

test('自定义延迟：15 个合法值保留；长度/非法值回默认', () => {
  const custom = Array.from({ length: 15 }, (_, i) => 100 + i);
  assert.deepStrictEqual(normalizeFitnessDelays(custom), custom);
  assert.deepStrictEqual(normalizeFitnessDelays([1, 2]), [...FITNESS_MACRO_DELAYS]);
  assert.deepStrictEqual(normalizeFitnessDelays(['x', ...custom.slice(1)]), [...FITNESS_MACRO_DELAYS]);
  assert.deepStrictEqual(normalizeFitnessDelays(custom.map((v) => v + 0.6)), custom.map((v) => v + 1));
});

test('先按 F，再按 15 个延迟依次左键', async () => {
  const events = [];
  const ok = await runFitnessMacro({
    pressF: async () => { events.push('F'); return 'ok'; },
    leftClick: async () => { events.push('click'); return 'ok'; },
    wait: async (ms) => { events.push(`wait:${ms}`); },
  });
  assert.strictEqual(ok, true);
  assert.strictEqual(events[0], 'F');
  const clicks = events.filter((e) => e === 'click');
  assert.strictEqual(clicks.length, 15);
  const waits = events.filter((e) => e.startsWith('wait:')).map((e) => Number(e.slice(5)));
  assert.deepStrictEqual(waits, [...FITNESS_MACRO_DELAYS]);
});

test('按 F 失败时一次左键都不点', async () => {
  let clicks = 0;
  const ok = await runFitnessMacro({
    pressF: async () => 'skip:not-foreground',
    leftClick: async () => { clicks++; return 'ok'; },
    wait: async () => {},
  });
  assert.strictEqual(ok, false);
  assert.strictEqual(clicks, 0);
});

test('中途游戏失焦（leftClick 返回 skip）就中止，不继续点', async () => {
  let clicks = 0;
  const ok = await runFitnessMacro({
    pressF: async () => 'ok',
    leftClick: async () => { clicks++; return clicks === 3 ? 'skip:not-foreground' : 'ok'; },
    wait: async () => {},
  });
  assert.strictEqual(ok, false);
  assert.strictEqual(clicks, 3, '第 3 次失败后不该继续第 4 次');
});
