'use strict';

/**
 * 任务线「完成之后把任务栏勾选挪到下一环」（`activeShiftOnDone`）。
 *
 * 用户原话（2026-11-11）：
 *   "我点击完成惩罚者-4（当前任务），应该会自动取消勾选惩罚者-4(当前任务)，
 *    并勾选（后置任务）惩罚者-5"。
 *
 * 以前 `qlSetTaskDone` 只写进度（questLine.done），从不碰任务栏勾选（quest.checked），
 * 于是做完的那一环还勾着、下一环没人勾 —— 地图上一直画着做完的任务，新任务又不显示。
 * 这个文件只验"该取消谁、该勾谁"这条判定（纯函数），DOM 那半边在 renderer/map.js 的
 * `qlAdvanceActive`，靠 tools/verify-* 验收。
 */

const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const fs = require('node:fs');

const { activeShiftOnDone, buildQuestLines } = require('../renderer/common/quest-lines.js');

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

test('顺序线：完成第 2 环 -> 取消它自己、勾上第 3 环（用户要的那一下）', () => {
  const shift = activeShiftOnDone(line(['a', 'b', 'c']), 'b', new Set(['a', 'b']), new Set());
  assert.deepStrictEqual(shift.uncheck, ['b']);
  assert.strictEqual(shift.check, 'c');
  assert.strictEqual(shift.finish, false, '中间环不是"整条线收尾"');
});

test('最后一环：整条线收尾 —— 前面每一环都取消勾选，没有"下一个"', () => {
  // 用户原话（2026-11-11）："一整条线最后的任务点击了完成，那么前面的所有任务
  // 都取消勾选，并且自动完成"。
  const shift = activeShiftOnDone(line(['a', 'b', 'c']), 'c', new Set(['a', 'b', 'c']), new Set());
  assert.strictEqual(shift.finish, true);
  assert.deepStrictEqual(shift.uncheck, ['a', 'b', 'c'], '整条线每一环都要从任务栏里摘掉');
  assert.strictEqual(shift.check, null, '最后一环后面没有下一环，不该勾任何东西');
});

test('最后一环的别名 id 也要一起取消勾选', () => {
  const l = {
    id: 'L3',
    sequential: true,
    tasks: [
      { id: 'a1', ids: ['a1', 'a2'], name: 'A' },
      { id: 'b1', ids: ['b1', 'b2'], name: 'B' },
    ],
  };
  const shift = activeShiftOnDone(l, 'b2', new Set(['a1', 'b1']), new Set());
  assert.strictEqual(shift.finish, true);
  assert.deepStrictEqual(shift.uncheck, ['a1', 'a2', 'b1', 'b2']);
});

test('只有一环的线：也算收尾（和自己那一环等价，不会出错）', () => {
  const shift = activeShiftOnDone(line(['a']), 'a', new Set(['a']), new Set());
  assert.deepStrictEqual(shift.uncheck, ['a']);
  assert.strictEqual(shift.check, null);
});

test('别名 id：取消勾选要把这一环的所有 id 都摘掉（dump 里同一任务有多份记录）', () => {
  const l = {
    id: 'L2',
    sequential: true,
    tasks: [
      { id: 'a1', ids: ['a1', 'a2'], name: 'A' },
      { id: 'b1', ids: ['b1'], name: 'B' },
    ],
  };
  // 用别名 id 来问，也要认得出是同一环
  const shift = activeShiftOnDone(l, 'a2', new Set(['a1', 'a2']), new Set());
  assert.deepStrictEqual(shift.uncheck, ['a1', 'a2']);
  assert.strictEqual(shift.check, 'b1');
  assert.strictEqual(shift.finish, false);
});

test('跳着做（1、3 已完成，完成 1）：下一个是 2，不是把它勾回已完成的那一环', () => {
  const shift = activeShiftOnDone(line(['a', 'b', 'c', 'd']), 'a', new Set(['a', 'c']), new Set());
  assert.strictEqual(shift.check, 'b');
  // 做完 3 之后，下一个是 4（2 已经被跳过不管）
  const shift2 = activeShiftOnDone(line(['a', 'b', 'c', 'd']), 'c', new Set(['a', 'c']), new Set());
  assert.strictEqual(shift2.check, 'd');
});

test('「不想做/失败」的环节跳过：放弃了的任务不该被自动勾进任务栏', () => {
  const shift = activeShiftOnDone(line(['a', 'b', 'c']), 'a', new Set(['a']), new Set(['b']));
  assert.strictEqual(shift.check, 'c');
});

test('后面全是「不想做/失败」/ 已完成的：没有下一个可勾', () => {
  const shift = activeShiftOnDone(line(['a', 'b', 'c']), 'a', new Set(['a', 'c']), new Set(['b']));
  assert.strictEqual(shift.check, null);
});

test('归堆组（sequential: false）：只取消勾选，不凭空指定"下一环"', () => {
  const g = line(['g1', 'g2', 'g3'], { sequential: false });
  const shift = activeShiftOnDone(g, 'g1', new Set(['g1']), new Set());
  assert.deepStrictEqual(shift.uncheck, ['g1']);
  assert.strictEqual(shift.check, null, '组里彼此没有先后关系，勾谁是凭空造顺序');
  assert.strictEqual(shift.finish, false, '组没有"最后一环"，不许整条线收尾');
  // 组里最后一行也不是尾巴（它只是"列表里的最后一项"，不是"这条线的终点"）
  const last = activeShiftOnDone(g, 'g3', new Set(['g3']), new Set());
  assert.deepStrictEqual(last.uncheck, ['g3']);
  assert.strictEqual(last.finish, false);
});

test('空输入 / 不在线上：什么都不动（不炸）', () => {
  const none = { uncheck: [], check: null, finish: false };
  assert.deepStrictEqual(activeShiftOnDone(null, 'a', new Set(), new Set()), none);
  assert.deepStrictEqual(activeShiftOnDone(line(['a']), '', new Set(), new Set()), none);
  assert.deepStrictEqual(activeShiftOnDone(line(['a']), '不存在', new Set(), new Set()), none);
  // done / ignored 传 null 也当空集
  assert.strictEqual(activeShiftOnDone(line(['a', 'b']), 'a', null, null).check, 'b');
});

// ---------------------------------------------------------------------------
// 真实数据：用户报的那一条 —— 惩罚者 - 4 完成 -> 惩罚者 - 5 接上
// ---------------------------------------------------------------------------
const ROOT = path.join(__dirname, '..');
const dump = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'quests-dump.json'), 'utf-8'));
const lines = buildQuestLines(dump.tasks || [], new Map());

test('真实数据：完成「惩罚者 - 4」-> 取消它的勾、勾上「惩罚者 - 5」', () => {
  const punisher = lines.find((l) => l.name === '惩罚者');
  assert.ok(punisher, '数据里应该有「惩罚者」系列线');
  const p4 = punisher.tasks.find((t) => t.name === '惩罚者 - 4');
  const p5 = punisher.tasks.find((t) => t.name === '惩罚者 - 5');
  assert.ok(p4 && p5, '惩罚者线里应该有 4 和 5');

  // 完成 4 之后：done 里是 1..4
  const done = new Set(punisher.tasks.slice(0, 4).flatMap((t) => (t.ids && t.ids.length ? t.ids : [t.id])));
  const shift = activeShiftOnDone(punisher, p4.id, done, new Set());
  assert.ok(shift.uncheck.includes(String(p4.id)), '惩罚者 - 4 必须被取消勾选');
  assert.strictEqual(shift.check, String(p5.id), `下一个应该是惩罚者 - 5，实际 ${shift.check}`);
  assert.strictEqual(shift.finish, false);
});

test('真实数据：完成「惩罚者 - 6」（最后一环）-> 整条线 1~6 全部取消勾选 + 收尾', () => {
  const punisher = lines.find((l) => l.name === '惩罚者');
  const p6 = punisher.tasks[punisher.tasks.length - 1];
  assert.ok(/惩罚者\s*-\s*6/.test(p6.name), `最后一环应该是惩罚者 - 6，实际 ${p6.name}`);
  const allIds = punisher.tasks.flatMap((t) => (t.ids && t.ids.length ? t.ids : [t.id])).map(String);
  const shift = activeShiftOnDone(punisher, p6.id, new Set(allIds), new Set());
  assert.strictEqual(shift.finish, true, '最后一环做完 = 整条线做完');
  assert.strictEqual(shift.check, null);
  for (const id of allIds) assert.ok(shift.uncheck.includes(id), `第 ${id} 环没被取消勾选`);
});
