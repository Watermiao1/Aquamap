'use strict';

/**
 * 任务线「下一个」环节（`nextStepOf`）：点完一环之后，下一环该被自动标出来。
 *
 * 用户要求："任务线点击完成，自动把下一个任务标记"。
 * 标记本身在渲染层（`renderer/map.js` 的 `renderQuestLines` 加 `.ql-step.next` + 「下一个」标签，
 * 点完再滚过去闪一下），这里只验"哪一环算下一个"这条判定 —— 它是纯函数，边界比 DOM 多。
 */

const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const fs = require('node:fs');

const { nextStepOf, buildQuestLines } = require('../renderer/common/quest-lines.js');

/** 造一条顺序线：steps = ['a','b','c'] */
function line(steps, extra = {}) {
  return {
    id: 'L1',
    name: '测试线',
    sequential: true,
    tasks: steps.map((id) => ({ id, ids: [id], name: `任务${id}` })),
    ...extra,
  };
}

test('顺序线：没做任何一环时，下一个是第一环', () => {
  assert.strictEqual(nextStepOf(line(['a', 'b', 'c']), new Set()).id, 'a');
});

test('顺序线：做完第一环，下一个自动变成第二环（这就是用户要的那一下）', () => {
  const l = line(['a', 'b', 'c']);
  assert.strictEqual(nextStepOf(l, new Set(['a'])).id, 'b');
  assert.strictEqual(nextStepOf(l, new Set(['a', 'b'])).id, 'c');
});

test('全做完了：没有下一个（返回 null，不是回到第一环）', () => {
  assert.strictEqual(nextStepOf(line(['a', 'b']), new Set(['a', 'b'])), null);
});

test('跳着做完（1、3 完成，2 没做）：下一个是 2，不是 4', () => {
  assert.strictEqual(nextStepOf(line(['a', 'b', 'c', 'd']), new Set(['a', 'c'])).id, 'b');
});

test('「不想做/失败」的环节跳过：那一环放弃了，不该被标成"下一个"', () => {
  const l = line(['a', 'b', 'c']);
  const ignored = new Set(['b']);
  assert.strictEqual(nextStepOf(l, new Set(['a']), ignored).id, 'c');
});

test('整条线都「不想做/失败」：没有下一个', () => {
  const l = line(['a', 'b']);
  assert.strictEqual(nextStepOf(l, new Set(), new Set(['a', 'b'])), null);
});

test('归堆组（sequential: false）没有"下一个"：组里没有先后关系', () => {
  const g = line(['a', 'b', 'c'], { sequential: false });
  assert.strictEqual(nextStepOf(g, new Set()), null, '组里挑一个标"下一个"等于凭空造顺序');
});

test('别名 id：同一任务的任意一个 id 命中都算做完', () => {
  const l = {
    id: 'L2',
    sequential: true,
    tasks: [
      { id: 'a1', ids: ['a1', 'a2'], name: 'A' },
      { id: 'b1', ids: ['b1'], name: 'B' },
    ],
  };
  assert.strictEqual(nextStepOf(l, new Set(['a2'])).id, 'b1');
});

test('空输入不炸', () => {
  assert.strictEqual(nextStepOf(null, new Set()), null);
  assert.strictEqual(nextStepOf({ tasks: [] }, new Set()), null);
  // done 传 null/undefined 当作"一环都没做"（调用方偶尔只传两个参数）
  assert.strictEqual(nextStepOf(line(['a']), null).id, 'a');
  assert.strictEqual(nextStepOf(line(['a']), undefined).id, 'a');
});

// ---------------------------------------------------------------------------
// 真实数据：惩罚者/塔科夫神射手这种系列线，必须真的能算出"下一环"
// ---------------------------------------------------------------------------
const ROOT = path.join(__dirname, '..');
const dump = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'quests-dump.json'), 'utf-8'));
const lines = buildQuestLines(dump.tasks || [], new Map());

test('真实数据：顺序线标完第一环之后，"下一个"就是第二环', () => {
  const seq = lines.find((l) => l.sequential !== false && l.tasks.length >= 3);
  assert.ok(seq, '数据里应该有至少 3 环的顺序线');
  const first = seq.tasks[0];
  const next = nextStepOf(seq, new Set([String(first.id)]));
  assert.ok(next, `${seq.name} 标完第一环后应该还有下一个`);
  assert.strictEqual(next.id, seq.tasks[1].id, `期望第 2 环，实际 ${next.name}`);
});

test('真实数据：整条线全标完成之后没有下一个', () => {
  const seq = lines.find((l) => l.sequential !== false && l.tasks.length >= 2);
  const all = new Set(seq.tasks.flatMap((t) => (t.ids && t.ids.length ? t.ids : [t.id])));
  assert.strictEqual(nextStepOf(seq, all), null);
});
