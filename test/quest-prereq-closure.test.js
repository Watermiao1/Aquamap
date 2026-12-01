'use strict';

/**
 * 前置闭包（`prereqClosure`）：一个任务完成时，它**前面**的任务必须全部跟着完成。
 *
 * 回归背景（用户报的"逻辑错误"）：以前 qlMarkPrereqs 每标一环都用 `cascade: false` 停手，
 * 只走一轮"顺序线 + requires 祖先"，于是**前置的前置**会漏：
 *   完成 `对空遮断` → 标上它的前置 `电池换新`（这任务有 2 个后置，所以单独成线），
 *   但 `电池换新` 上游的 `横插一杠 / 半满半空 / 缔结友谊 …` 一整串没标上。
 * 一个前置有几个后置，跟"它是不是前置"毫无关系 —— 只要有一个后置做完了，它就做完了。
 *
 * 这个测试拿**真实任务库**验三件事：
 *   1. 闭包是闭合的：闭包里每个任务的前置也都在闭包里（递归到位，不会半路停）；
 *   2. 每个任务的 requires 祖先 + 同线前面的环，一个都不少；
 *   3. 有多个后置的前置（分叉点），任何一个后置完成都能把它带上。
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const dump = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'quests-dump.json'), 'utf8'));
const tasks = dump.tasks || [];

let mod = null;
async function load() {
  if (mod) return mod;
  const lines = await import('../renderer/common/quest-lines.js');
  const graph = await import('../renderer/common/quest-graph.js');
  const traderMap = new Map((dump.traders || []).map((t) => [t.id, t]));
  const builtLines = lines.buildQuestLines(tasks, traderMap);
  const builtGraph = graph.buildQuestGraph(tasks, traderMap);
  mod = {
    ...graph,
    lines: builtLines,
    graph: builtGraph,
    idx: graph.lineIndexOf(builtLines),
    nameOf: (id) => ((builtGraph.byId.get(String(id)) || {}).name || String(id)),
    idsOf: (step) => (step.ids && step.ids.length ? step.ids : [step.id]).map(String),
  };
  return mod;
}

test('前置闭包是闭合的：闭包里每个任务的前置也都在闭包里', async () => {
  const m = await load();
  const { prereqClosure, lines, graph, idx, idsOf } = m;
  const { stepsBefore } = await import('../renderer/common/quest-lines.js');
  let bad = [];
  for (const t of tasks) {
    const id = String(t.id);
    const c = prereqClosure(lines, graph, [id], idx);
    for (const cur of c) {
      for (const r of graph.reqs.get(cur) || []) {
        if (!c.has(r)) bad.push(`${t.name} 的闭包缺 ${m.nameOf(r)}（${m.nameOf(cur)} 的前置）`);
      }
      const hit = idx.get(cur);
      if (!hit) continue;
      for (const step of stepsBefore(hit.line, cur)) {
        for (const x of idsOf(step)) {
          if (!c.has(x)) bad.push(`${t.name} 的闭包缺 ${m.nameOf(x)}（${m.nameOf(cur)} 同线前面的环）`);
        }
      }
    }
    if (bad.length > 6) break;
  }
  assert.deepStrictEqual(bad.slice(0, 6), [], '闭包没有爬到不动点，前置的前置会漏');
});

test('requires 祖先与同线前面的环，一个都不少', async () => {
  const m = await load();
  const { prereqClosure, lines, graph, idx, idsOf } = m;
  const { stepsBefore } = await import('../renderer/common/quest-lines.js');
  for (const t of tasks) {
    const id = String(t.id);
    const c = prereqClosure(lines, graph, [id], idx);
    // 图上祖先
    const stack = [...(graph.reqs.get(id) || [])];
    const seen = new Set();
    while (stack.length) {
      const x = stack.pop();
      if (seen.has(x)) continue;
      seen.add(x);
      for (const r of graph.reqs.get(x) || []) stack.push(r);
    }
    for (const a of seen) assert.ok(c.has(a), `${t.name} 少了 requires 祖先 ${m.nameOf(a)}`);
    // 同线前面的环
    const hit = idx.get(id);
    if (hit) {
      for (const step of stepsBefore(hit.line, id)) {
        for (const x of idsOf(step)) assert.ok(c.has(x), `${t.name} 少了同线前面的 ${m.nameOf(x)}`);
      }
    }
    assert.ok(!c.has(id), `${t.name} 的前置闭包里混进了自己`);
  }
});

test('有多个后置的前置：任何一个后置完成都要把它带上', async () => {
  const m = await load();
  const { prereqClosure, lines, graph, idx } = m;
  const branchPoints = [...graph.succ.entries()].filter(([, kids]) => kids.length > 1);
  assert.ok(branchPoints.length > 0, '真实数据里应该有分叉点（否则这个用例没意义）');
  let checked = 0;
  for (const [pid, kids] of branchPoints) {
    for (const kid of kids) {
      const c = prereqClosure(lines, graph, [kid], idx);
      assert.ok(c.has(pid),
        `${m.nameOf(kid)} 完成时没带上它的前置 ${m.nameOf(pid)}（该前置有 ${kids.length} 个后置）`);
      checked++;
    }
  }
  assert.ok(checked > 20, `只检查了 ${checked} 条分叉边，样本太少`);
});

test('具体回归：对空遮断完成时，电池换新上游那一串也要标上', async () => {
  const m = await load();
  const { prereqClosure, lines, graph, idx } = m;
  const hit = tasks.find((t) => t.name === '对空遮断');
  assert.ok(hit, '数据里找不到「对空遮断」（改名了就更新这个用例）');
  const c = prereqClosure(lines, graph, [hit.id], idx);
  const names = new Set([...c].map((x) => m.nameOf(x)));
  // 电池换新是直接前置；后面这 5 个是它上游、**只走一轮会漏掉**的那串（旧 bug 的实际表现）
  for (const n of ['电池换新', '横插一杠', '半满半空', '稳定业务', '投石问路', '再次延误', '必然回应', '风火轮 - 再次出发']) {
    assert.ok(names.has(n), `对空遮断 的前置闭包里缺「${n}」`);
  }
});

test('边界：空输入 / 不存在的 id / 环，都不炸也不死循环', async () => {
  const m = await load();
  const { prereqClosure, lines, graph } = m;
  assert.strictEqual(prereqClosure(lines, graph, []).size, 0);
  assert.strictEqual(prereqClosure(lines, graph, '').size, 0);
  assert.strictEqual(prereqClosure(null, null, ['x']).size, 0);
  assert.strictEqual(prereqClosure(lines, graph, ['不存在的id']).size, 0);

  // 造一个环：A → B → A，闭包必须收敛
  const cyc = {
    byId: new Map([['A', { id: 'A', name: 'A', requires: ['B'] }], ['B', { id: 'B', name: 'B', requires: ['A'] }]]),
    reqs: new Map([['A', ['B']], ['B', ['A']]]),
    succ: new Map([['A', ['B']], ['B', ['A']]]),
  };
  const c = prereqClosure([], cyc, ['A']);
  assert.deepStrictEqual([...c].sort(), ['B'], '有环时应该只返回另一头，且不能卡死');
});
