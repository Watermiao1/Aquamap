'use strict';

/**
 * 任务关系图（连线图）的纯逻辑：
 *   1. 边的方向必须是"前置 → 后继"（画反了就是"做完之后才能接前置"，纯胡扯）；
 *   2. 数据里缺 id 的前置、自环都要丢掉（否则图上有点不动的幽灵节点）；
 *   3. 搜索要带出祖先 + 后代闭包 —— 用户要的正是「收藏家 → 好几条前置」这种汇合；
 *   4. 列号 = 到根的**最长路径**（必须等最慢的那个前置），有环也不许死循环。
 *
 * 布局本身（坐标）只做"单调递增 + 不重叠"这种粗断言：像素级的东西交给眼睛看。
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const load = () => import('../renderer/common/quest-graph.js');

const T = (id, name, requires, extra) => ({ id, name, requires: requires || [], trader: 'tr', level: 10, ...extra });
const TRADERS = new Map([['tr', { id: 'tr', name: 'Therapist' }]]);

test('建图：边是"前置 → 后继"，缺 id 的前置和自环都被丢掉', async () => {
  const { buildQuestGraph } = await load();
  const g = buildQuestGraph([
    T('a', 'A'),
    T('b', 'B', ['a']),
    T('c', 'C', ['a', 'b', 'missing-id']),
    T('d', 'D', ['d']), // 自环（脏数据）
  ], TRADERS);
  assert.strictEqual(g.byId.size, 4);
  const pairs = g.edges.map((e) => `${e.from}>${e.to}`).sort();
  assert.deepStrictEqual(pairs, ['a>b', 'a>c', 'b>c'], '边集不对（方向反了 / 幽灵节点没滤掉）');
  assert.deepStrictEqual(g.reqs.get('c'), ['a', 'b'], 'C 的前置应该是 A、B');
  assert.deepStrictEqual([...g.succ.get('a')].sort(), ['b', 'c'], 'A 的后继应该是 B、C');
  assert.deepStrictEqual(g.reqs.get('d'), [], '自环没被丢掉');
  // 商人名要翻译出来（图上节点要显示商人）
  assert.strictEqual(g.byId.get('a').traderName, 'Therapist');
});

test('画哪些节点：没搜索 = 所有"有连线"的任务，孤立任务不上图', async () => {
  const { buildQuestGraph, graphIdsFor } = await load();
  const g = buildQuestGraph([
    T('a', 'A'), T('b', 'B', ['a']), T('lone', '孤零零'),
  ], TRADERS);
  const { ids, focus } = graphIdsFor(g, '');
  assert.deepStrictEqual([...ids].sort(), ['a', 'b'], '孤立任务不该出现在连线图里');
  assert.strictEqual(focus.size, 0);
});

test('搜索：命中 + 全部祖先和后代（只画命中的话一根线都没有）', async () => {
  const { buildQuestGraph, graphIdsFor } = await load();
  const g = buildQuestGraph([
    T('a', 'A'), T('b', 'B', ['a']), T('c', 'C', ['b']), T('z', 'Z', ['c']), T('other', '无关任务'),
  ], TRADERS);
  const { ids, focus } = graphIdsFor(g, 'c');
  assert.deepStrictEqual([...focus], ['c']);
  assert.deepStrictEqual([...ids].sort(), ['a', 'b', 'c', 'z'], '祖先/后代没带全');
  // 搜不到：空集（渲染层会给提示，不能画个空图让人以为坏了）
  assert.strictEqual(graphIdsFor(g, '不存在的任务').ids.size, 0);
});

test('布局：列号 = 到根的最长路径，两条分支汇合时汇合点排在最后', async () => {
  const { buildQuestGraph, graphIdsFor, layoutQuestGraph, NODE_W, NODE_H, COL_GAP, TITLE_W } = await load();
  // a → b → d，a → c → d：d 必须等 b、c 都完成，所以 d 在第 2 列（不是第 1 列）
  const g = buildQuestGraph([
    T('a', 'A'), T('b', 'B', ['a']), T('c', 'C', ['a']), T('d', 'D', ['b', 'c']),
  ], TRADERS);
  const { ids } = graphIdsFor(g, '');
  const L = layoutQuestGraph(g, ids);
  const at = (id) => L.nodes.find((n) => n.id === id);
  assert.strictEqual(at('a').depth, 0);
  assert.strictEqual(at('b').depth, 1);
  assert.strictEqual(at('c').depth, 1);
  assert.strictEqual(at('d').depth, 2, '汇合点没有排在所有前置之后');
  assert.strictEqual(L.cols, 3);
  // 同一列不能重叠
  assert.notStrictEqual(at('b').y, at('c').y, '同列两个节点叠在一起了');
  // 坐标按网格走：左边先让出 TITLE_W 一列（线标题的位置，用户 2026-11-12）
  assert.strictEqual(at('d').x, TITLE_W + 2 * (NODE_W + COL_GAP));
  assert.strictEqual(L.edges.length, 4);
  assert.strictEqual(L.width, TITLE_W + 3 * NODE_W + 2 * COL_GAP);
  assert.ok(L.height >= NODE_H, '高度算错了');
});

test('脏数据里的环不会死循环', async () => {
  const { buildQuestGraph, graphIdsFor, layoutQuestGraph } = await load();
  const g = buildQuestGraph([
    T('a', 'A', ['c']), T('b', 'B', ['a']), T('c', 'C', ['b']),
  ], TRADERS);
  const { ids } = graphIdsFor(g, '');
  const L = layoutQuestGraph(g, ids);
  assert.strictEqual(L.nodes.length, 3, '环里的任务被丢了');
  for (const n of L.nodes) assert.ok(Number.isFinite(n.depth) && n.depth >= 0);
});

test('边画成正交折线：只走横竖，没有斜线', async () => {
  const { edgePath } = await load();
  // 往下走：从前置底边中点下来 → 横过去 → 进后继（用户 2026-11-13 的手画示意）
  // 2026-11-15：竖线改走**列间空隙**（源右沿 + COL_GAP/2 = 20px），不再走两列正中
  assert.strictEqual(edgePath({ x1: 100, y1: 20, x2: 300, y2: 60 }), 'M100,20 H120 V60 H300');
  // 同一行：一根横线，不留多余拐点
  assert.strictEqual(edgePath({ x1: 100, y1: 20, x2: 300, y2: 20 }), 'M100,20 H300');
  // 不许出现斜线指令（L 直接连线 / 贝塞尔 C、Q）
  for (const e of [{ x1: 0, y1: 0, x2: 100, y2: 50 }, { x1: 5, y1: 9, x2: 205, y2: 39 }, { x1: 5, y1: 90, x2: 205, y2: 39 }]) {
    assert.ok(!/[LCQ]/.test(edgePath(e)), `出现了非正交指令：${edgePath(e)}`);
  }
});

test('真数据冒烟：503 个任务、222 条前置关系，收藏家确实有 5 条前置汇进来', async () => {
  const { buildQuestGraph, graphIdsFor, layoutQuestGraph } = await load();
  const dump = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'quests-dump.json'), 'utf-8'));
  const traders = new Map((dump.traders || []).map((t) => [t.id, t]));
  const g = buildQuestGraph(dump.tasks, traders);
  assert.ok(g.byId.size > 490, `任务数不对（${g.byId.size}）`);
  assert.ok(g.edges.length > 180, `前置关系太少（${g.edges.length}）—— dump 是不是坏了`);

  const collector = [...g.byId.values()].find((n) => n.name.includes('收藏家'));
  assert.ok(collector, 'dump 里找不到「收藏家」');
  assert.strictEqual((g.reqs.get(collector.id) || []).length, 5, '收藏家的前置不是 5 个');

  // 搜索收藏家：它自己 + 5 条前置的整条祖先链，必须明显多于 5 个节点（这才叫"连线图"）
  const { ids, focus } = graphIdsFor(g, '收藏家');
  assert.ok(focus.has(collector.id));
  assert.ok(ids.size >= 10, `收藏家的祖先闭包太小（${ids.size}）—— 搜索没有往上带前置`);
  const L = layoutQuestGraph(g, ids);
  assert.ok(L.cols >= 3, `收藏家的图只有 ${L.cols} 列，前置没连上`);
  // 收藏家在最后一列（所有前置都在它左边）
  const last = L.nodes.find((n) => n.id === collector.id);
  assert.strictEqual(last.depth, L.cols - 1, '收藏家没有排在最右边');
  for (const e of L.edges) {
    const from = L.nodes.find((n) => n.id === e.from);
    const to = L.nodes.find((n) => n.id === e.to);
    assert.ok(from.depth < to.depth, `边 ${e.from}>${e.to} 画反了（前置跑到后继右边）`);
  }
});

test('布局：没有前置的根任务要贴到自己后继的前一列（用户 2026-11-11 报的「天神射手」）', async () => {
  const { buildQuestGraph, layoutQuestGraph, graphIdsFor } = await load();
  // 一条 a→b→c→d 的长链，外加一个孤零零的根 x，它唯一的后继就是 d。
  // 只按"到根的最长路径"排的话 x 会落在第 0 列，跟 d 之间横跨整张图 —— 用户原话：
  // "有一个天神射手任务，它摆放位置应该是收藏家前一列，而不是第一列"。
  const g2 = buildQuestGraph([
    T('a', 'A'), T('b', 'B', ['a']), T('c', 'C', ['b']), T('d', 'D', ['c', 'x']),
    T('x', 'X'),
  ], TRADERS);
  const { ids } = graphIdsFor(g2, '');
  const L = layoutQuestGraph(g2, ids);
  const at = (id) => L.nodes.find((n) => n.id === id);
  assert.strictEqual(at('d').depth, 3, 'D 应该在最后一列');
  assert.strictEqual(at('x').depth, 2, 'X 没有贴到 D 的前一列（还在第 0 列？）');
  assert.strictEqual(at('c').depth, 2, 'C 不该被挤走');
  assert.strictEqual(L.cols, 4, '列数不该因为贴右而变多');
  for (const e of L.edges) assert.ok(at(e.from).depth < at(e.to).depth, `边 ${e.from}>${e.to} 画反了`);

  // 贴右不能把节点挪到它前置的左边：y 有前置 a，就不能贴到 a 左边去
  const g3 = buildQuestGraph([
    T('a', 'A'), T('b', 'B', ['a']), T('c', 'C', ['b']), T('d', 'D', ['c']),
    T('y', 'Y', ['a']),
  ], TRADERS);
  const L3 = layoutQuestGraph(g3, graphIdsFor(g3, '').ids);
  const at3 = (id) => L3.nodes.find((n) => n.id === id);
  assert.ok(at3('y').depth > at3('a').depth, 'Y 被贴到了自己前置 A 的左边/同一列');
});

test('真数据：天神射手就在收藏家的前一列（不是第 0 列）', async () => {
  const { buildQuestGraph, graphIdsFor, layoutQuestGraph } = await load();
  const dump = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'quests-dump.json'), 'utf-8'));
  const g = buildQuestGraph(dump.tasks, new Map((dump.traders || []).map((t) => [t.id, t])));
  const god = [...g.byId.values()].find((n) => n.name === '天神射手');
  const collector = [...g.byId.values()].find((n) => n.name.includes('收藏家'));
  assert.ok(god && collector, 'dump 里找不到天神射手 / 收藏家');
  assert.deepStrictEqual(g.reqs.get(god.id), [], '天神射手在数据里应该是没有前置的根任务');
  assert.deepStrictEqual(g.succ.get(god.id), [collector.id], '天神射手的后继应该只有收藏家');

  const L = layoutQuestGraph(g, graphIdsFor(g, '收藏家').ids);
  const a = L.nodes.find((n) => n.id === god.id);
  const b = L.nodes.find((n) => n.id === collector.id);
  assert.strictEqual(b.depth, L.cols - 1, '收藏家没有排在最右边');
  assert.strictEqual(a.depth, b.depth - 1, `天神射手在第 ${a.depth} 列，应该在收藏家前一列（${b.depth - 1}）`);
});

test('推断：勾了 6，前面的 1~5 全算完成（图闭包）', async () => {
  const { buildQuestGraph, inferDoneFromGraph } = await load();
  const g = buildQuestGraph([
    T('a1', '塔科夫神射手 - 1'),
    T('a2', '塔科夫神射手 - 2', ['a1']),
    T('a3', '塔科夫神射手 - 3', ['a2']),
    T('a4', '塔科夫神射手 - 4', ['a3']),
    T('a5', '塔科夫神射手 - 5', ['a4']),
    T('a6', '塔科夫神射手 - 6', ['a5']),
  ], TRADERS);
  const done = inferDoneFromGraph(g, new Set(['a6']));
  assert.deepStrictEqual([...done].sort(), ['a1', 'a2', 'a3', 'a4', 'a5'], '祖先没推全');
  // 在做的那一环本身不算"已完成"
  assert.ok(!done.has('a6'), '在做的那一环被标成已完成了');
  // 没勾任何任务：不推
  assert.strictEqual(inferDoneFromGraph(g, new Set()).size, 0);
});

test('推断：链被重名条目切断时，系列兜底照样把前面的补齐（用户实测的坑）', async () => {
  const { buildQuestGraph, inferDoneFromGraph } = await load();
  // dump 里「塔科夫神射手 - 5」有两条同名记录（两个 id），6 只接在 b5 上，
  // 于是 4 有两个后继 -> 切链在 4 处断开，光靠图只能推出 b5，1~4 全漏。
  const g = buildQuestGraph([
    T('a1', '塔科夫神射手 - 1'),
    T('a2', '塔科夫神射手 - 2', ['a1']),
    T('a3', '塔科夫神射手 - 3', ['a2']),
    T('a4', '塔科夫神射手 - 4', ['a3']),
    T('b5', '塔科夫神射手 - 5', ['a4']),
    T('x5', '塔科夫神射手 - 5', ['a4']), // 重复条目：没有后继
    T('a6', '塔科夫神射手 - 6', ['b5']),
  ], TRADERS);
  const done = inferDoneFromGraph(g, new Set(['a6']));
  for (const id of ['a1', 'a2', 'a3', 'a4', 'b5', 'x5']) {
    assert.ok(done.has(id), `${id} 没被推断成已完成（系列兜底没生效）`);
  }
});

test('推断：没有结尾序号的同名任务不算一个系列（「新起点」四个阶段不能互相当前置）', async () => {
  const { buildQuestGraph, inferDoneFromGraph } = await load();
  const g = buildQuestGraph([
    T('n1', '新起点', [], { level: 25 }),
    T('n2', '新起点', [], { level: 30 }),
    T('n3', '新起点', [], { level: 35 }),
    T('n4', '新起点', [], { level: 40 }),
  ], TRADERS);
  const done = inferDoneFromGraph(g, new Set(['n4']));
  assert.strictEqual(done.size, 0, '没有序号的同名任务被当成系列了');
});

test('推断：系列按商人分开（不同商人的同名系列互不干扰）', async () => {
  const { buildQuestGraph, inferDoneFromGraph } = await load();
  const g = buildQuestGraph([
    T('p1', '测试系列 - 1', [], { trader: 'p' }),
    T('p2', '测试系列 - 2', [], { trader: 'p' }),
    T('q1', '测试系列 - 1', [], { trader: 'q' }),
    T('q2', '测试系列 - 2', [], { trader: 'q' }),
  ], new Map([['p', { id: 'p', name: 'Prapor' }], ['q', { id: 'q', name: 'Therapist' }]]));
  const done = inferDoneFromGraph(g, new Set(['p2']));
  assert.deepStrictEqual([...done], ['p1'], '把别的商人的同名系列也勾了');
});

test('推断：真数据里勾「塔科夫神射手 - 6」，1~5 必须全被勾上', async () => {
  const { buildQuestGraph, inferDoneFromGraph } = await load();
  const dump = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'quests-dump.json'), 'utf-8'));
  const g = buildQuestGraph(dump.tasks, new Map((dump.traders || []).map((t) => [t.id, t])));
  const six = [...g.byId.values()].find((n) => n.name === '塔科夫神射手 - 6');
  assert.ok(six, 'dump 里找不到「塔科夫神射手 - 6」');
  const done = inferDoneFromGraph(g, new Set([six.id]));
  const names = [...done].map((id) => g.byId.get(id).name);
  for (const n of ['塔科夫神射手 - 1', '塔科夫神射手 - 2', '塔科夫神射手 - 3', '塔科夫神射手 - 4', '塔科夫神射手 - 5']) {
    assert.ok(names.includes(n), `${n} 没被推断成已完成（用户实测报的就是这个）`);
  }
});

test('requiresClosure：往上爬全部硬前置，不含自己，缺 id 的脏数据不影响', async () => {
  const { buildQuestGraph, requiresClosure } = await load();
  const g = buildQuestGraph([
    T('a', 'A'),
    T('b', 'B', ['a']),
    T('c', 'C', ['a', 'b', 'missing-id']),
    T('d', 'D', ['c']),
    T('x', 'X'), // 无关任务
  ], TRADERS);

  // 传递闭包：D -> C -> {A, B} -> A
  assert.deepStrictEqual([...requiresClosure(g, 'd')].sort(), ['a', 'b', 'c'], 'D 的前置闭包不对');
  // 不含自己
  assert.ok(!requiresClosure(g, 'd').has('d'), '闭包里混进了起点自己');
  // 没有前置的任务：空集合（不是 null，调用方直接 for...of）
  assert.strictEqual(requiresClosure(g, 'x').size, 0);
  // 多起点 + 数组形式
  assert.deepStrictEqual([...requiresClosure(g, ['c', 'b'])].sort(), ['a'], '多起点时没排除起点自身');
  // 脏输入不许抛
  assert.strictEqual(requiresClosure(null, 'd').size, 0);
  assert.strictEqual(requiresClosure(g, null).size, 0);
  assert.strictEqual(requiresClosure(g, []).size, 0);
  assert.strictEqual(requiresClosure(g, 'not-exist').size, 0, '不存在的 id 应该返回空而不是幽灵节点');
});

test('requiresClosure：真数据里「收藏家」的 5 个前置全能爬出来', async () => {
  const { buildQuestGraph, requiresClosure } = await load();
  const dump = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'quests-dump.json'), 'utf-8'));
  const g = buildQuestGraph(dump.tasks, new Map((dump.traders || []).map((t) => [t.id, t])));
  const node = [...g.byId.values()].find((n) => n.name === '收藏家');
  assert.ok(node, 'dump 里找不到「收藏家」');
  const pre = requiresClosure(g, node.id);
  assert.ok(pre.size >= 5, `收藏家的前置只爬到 ${pre.size} 个，明显不对`);
  // 每一个都必须在图里（否则地图/列表会引用到不存在的任务）
  for (const id of pre) assert.ok(g.byId.has(id), `前置闭包里混进了不存在的 id: ${id}`);
});

test('successorClosure：往下爬全部后置，不含自己，和 requiresClosure 方向相反', async () => {
  const { buildQuestGraph, requiresClosure, successorClosure } = await load();
  const g = buildQuestGraph([
    T('a', 'A'),
    T('b', 'B', ['a']),
    T('c', 'C', ['a', 'b', 'missing-id']),
    T('d', 'D', ['c']),
    T('x', 'X'), // 无关任务
  ], TRADERS);

  // A 在最上游：后面 B、C、D 全都接不到
  assert.deepStrictEqual([...successorClosure(g, 'a')].sort(), ['b', 'c', 'd'], 'A 的后置闭包不对');
  // 不含自己
  assert.ok(!successorClosure(g, 'a').has('a'), '闭包里混进了起点自己');
  // 最下游没有后置
  assert.strictEqual(successorClosure(g, 'd').size, 0);
  // 和 requiresClosure 正好相反
  assert.ok(requiresClosure(g, 'd').has('a') && successorClosure(g, 'a').has('d'), '两个方向对不上');
  // 多起点 + 数组形式：起点自身要排掉
  assert.deepStrictEqual([...successorClosure(g, ['b', 'c'])].sort(), ['d'], '多起点时没排除起点自身');
  // 脏输入不许抛
  assert.strictEqual(successorClosure(null, 'a').size, 0);
  assert.strictEqual(successorClosure(g, null).size, 0);
  assert.strictEqual(successorClosure(g, []).size, 0);
  assert.strictEqual(successorClosure(g, 'not-exist').size, 0, '不存在的 id 应该返回空而不是幽灵节点');
});

test('isolatedIds：只认"画出来这批里一条边都没有"的节点', async () => {
  const { buildQuestGraph, isolatedIds } = await load();
  const g = buildQuestGraph([
    T('a', 'A'),
    T('b', 'B', ['a']),
    T('x', 'X'),   // 孤立
    T('y', 'Y'),   // 孤立
  ], TRADERS);

  const all = new Set(g.byId.keys());
  assert.deepStrictEqual([...isolatedIds(g, all)].sort(), ['x', 'y'], '整张图里的孤立任务算错了');

  // 只看子集：B 的边指向没画出来的 A，那 B 在图上就是个孤零零的点，也得算进去
  assert.deepStrictEqual([...isolatedIds(g, new Set(['b', 'x']))].sort(), ['b', 'x'],
    '判据应该看"这批画出来的节点之间有没有边"，不是看整张图');

  // 脏输入不许抛
  assert.strictEqual(isolatedIds(null, all).size, 0);
  assert.strictEqual(isolatedIds(g, null).size, 0);
  assert.strictEqual(isolatedIds(g, []).size, 0);
});

/** 一组节点的外接矩形（用来验"隐形矩形"）；返回 {x0,y0,x1,y1} */
function boxOf(L, ids, W, H) {
  const ns = L.nodes.filter((n) => ids.indexOf(n.id) >= 0);
  const xs = ns.map((n) => n.x);
  const ys = ns.map((n) => n.y);
  return { x0: Math.min(...xs), x1: Math.max(...xs) + W, y0: Math.min(...ys), y1: Math.max(...ys) + H };
}
/** 两个矩形的间距（各自轴向上的空隙，取欧氏距离） */
function boxGap(a, b) {
  const dx = Math.max(0, a.x0 - b.x1, b.x0 - a.x1);
  const dy = Math.max(0, a.y0 - b.y1, b.y0 - a.y1);
  return Math.hypot(dx, dy);
}

test('分带布局：终点不同的线各占一个大矩形，互不重叠', async () => {
  const { buildQuestGraph, layoutQuestGraph, NODE_W, NODE_H } = await load();
  const g = buildQuestGraph([
    T('a1', 'A1'), T('a2', 'A2', ['a1']), T('a3', 'A3', ['a2']),
    T('b1', 'B1'), T('b2', 'B2', ['b1']), T('b3', 'B3', ['b2']),
  ], TRADERS);
  const ids = new Set(g.byId.keys());
  const lines = [['a1', 'a2', 'a3'], ['b1', 'b2', 'b3']];
  const L = layoutQuestGraph(g, ids, { lines });

  const A = boxOf(L, lines[0], NODE_W, NODE_H);
  const B = boxOf(L, lines[1], NODE_W, NODE_H);
  assert.ok(boxGap(A, B) > 0, `两个矩形重叠了：A=${JSON.stringify(A)} B=${JSON.stringify(B)}`);
});

test('多线汇合终点：两/三/五条前置线的共同终点在上下跨度中间，不贴第一条前置', async () => {
  const { buildQuestGraph, layoutQuestGraph, NODE_H } = await load();
  for (const count of [2, 3, 5]) {
    const tasks = [], lines = [], ends = [];
    for (let i = 0; i < count; i++) {
      const root = `r${i}`, end = `e${i}`;
      tasks.push(T(root, `分支${i} - 1`), T(end, `分支${i} - 2`, [root]));
      lines.push([root, end]); ends.push(end);
    }
    tasks.push(T('collector', '共同终点', ends), T('other1', '独立 - 1'), T('other2', '独立 - 2', ['other1']));
    lines.push(['collector'], ['other1', 'other2']);
    const g = buildQuestGraph(tasks, TRADERS);
    const L = layoutQuestGraph(g, new Set(g.byId.keys()), { lines });
    const sink = L.nodes.find(n => n.id === 'collector');
    const parents = L.nodes.filter(n => ends.includes(n.id));
    assert.strictEqual(sink.y, (Math.min(...parents.map(n => n.y)) + Math.max(...parents.map(n => n.y))) / 2, `${count}条线没有上下居中`);
    for (const n of parents) assert.ok(n.x < sink.x, '前置应在汇合点左边');
    const sinkEdges = L.edges.filter(e => e.to === sink.id);
    assert.strictEqual(sinkEdges.length, count, '居中不应吞掉任何前置边');
    for (const e of sinkEdges) assert.strictEqual(e.y2, sink.y + NODE_H / 2, '箭头终点必须跟随新坐标');
    const other = L.nodes.find(n => n.id === 'other1');
    assert.strictEqual(other.y - Math.max(...L.nodes.filter(n => n.group === sink.group).map(n => n.y + NODE_H)), 32, '独立组净距不变');
  }
});

test('多线终点：真实收藏家在全部可见前置线的中间，搜索和完整图都适用', async () => {
  const { buildQuestGraph, layoutQuestGraph, graphIdsFor, NODE_H } = await load();
  const { buildQuestLines } = await import('../renderer/common/quest-lines.js');
  const dump = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/quests-dump.json'), 'utf8'));
  const traders = new Map(dump.traders.map(t => [t.id, t]));
  const g = buildQuestGraph(dump.tasks, traders);
  const lines = buildQuestLines(dump.tasks, traders).map(l => l.tasks.flatMap(t => t.ids || [t.id]));
  for (const query of ['', '收藏家']) {
    const ids = graphIdsFor(g, query).ids;
    const L = layoutQuestGraph(g, ids, { lines });
    const sink = L.nodes.find(n => n.name === '收藏家');
    const parents = L.nodes.filter(n => g.reqs.get(sink.id).includes(n.id));
    assert.strictEqual(parents.length, 5);
    assert.strictEqual(sink.y, (Math.min(...parents.map(n => n.y)) + Math.max(...parents.map(n => n.y))) / 2, `视图${query || '全部'}收藏家未居中`);
    for (const n of L.nodes) {
      if (n.id === sink.id) continue;
      assert.ok(n.x !== sink.x || n.y + NODE_H <= sink.y || sink.y + NODE_H <= n.y, `收藏家与${n.name}重叠`);
    }
  }
});

test('多线终点：部分前置不可见及别名不会扭曲中间排，单条链仍与前置对齐', async () => {
  const { buildQuestGraph, layoutQuestGraph } = await load();
  const g = buildQuestGraph([T('a', 'A'), T('alias', 'A副本'), T('b', 'B'), T('hidden', '不可见前置'), T('sink', '终点', ['a', 'alias', 'b', 'hidden'])], TRADERS);
  const L = layoutQuestGraph(g, new Set(['a', 'b', 'sink']), { lines: [['a'], ['b'], ['sink']], alias: new Map([['alias', 'a']]) });
  const at = id => L.nodes.find(n => n.id === id);
  assert.strictEqual(at('sink').y, (at('a').y + at('b').y) / 2);
  assert.strictEqual(L.edges.length, 2, '别名前置只能算一次');
  const single = layoutQuestGraph(g, new Set(['a', 'sink']), { lines: [['a'], ['sink']] });
  assert.strictEqual(single.nodes.find(n => n.id === 'sink').y, single.nodes.find(n => n.id === 'a').y, '只有一条可见前置时不要凭空居中');
});

test('多线终点：中间排被同列节点占用时就近避让，不允许半行矩形重叠', async () => {
  const { buildQuestGraph, layoutQuestGraph, NODE_W, NODE_H, ROW_GAP } = await load();
  const g = buildQuestGraph([T('a', 'A'), T('a2', 'A2', ['a']), T('b', 'B'), T('b2', 'B2', ['b']), T('c', 'C'), T('c2', 'C2', ['c']), T('sink', '终点', ['a2', 'b2', 'c2']), T('obstacle', '占位', ['b2'])], TRADERS);
  const L = layoutQuestGraph(g, new Set(g.byId.keys()), { lines: [['a', 'a2'], ['b', 'b2', 'obstacle'], ['c', 'c2'], ['sink']] });
  const sink = L.nodes.find(n => n.id === 'sink');
  const parents = L.nodes.filter(n => ['a2', 'b2', 'c2'].includes(n.id));
  const mid = (Math.min(...parents.map(n => n.y)) + Math.max(...parents.map(n => n.y))) / 2;
  const obstacle = L.nodes.find(n => n.id === 'obstacle');
  assert.strictEqual(obstacle.y, mid, '必须真实覆盖中间被占位的场景');
  assert.ok(Math.abs(sink.y - mid) <= NODE_H + ROW_GAP, '应选择离中间最近的可用位置');
  for (const n of L.nodes) {
    if (n.id === sink.id) continue;
    assert.ok(n.x + NODE_W <= sink.x || sink.x + NODE_W <= n.x || n.y + NODE_H <= sink.y || sink.y + NODE_H <= n.y, '居中产生矩形重叠');
  }
});

test('类似多线中途汇合也居中，后面同排单链一起移动而不是立刻折回原行', async () => {
  const { buildQuestGraph, layoutQuestGraph } = await load();
  const g = buildQuestGraph([T('a1', 'A - 1'), T('a2', 'A - 2', ['a1']), T('b1', 'B - 1'), T('b2', 'B - 2', ['b1']), T('join', '汇合', ['a2', 'b2']), T('tail1', '接续 - 1', ['join']), T('tail2', '接续 - 2', ['tail1'])], TRADERS);
  const L = layoutQuestGraph(g, new Set(g.byId.keys()), { lines: [['a1', 'a2'], ['b1', 'b2'], ['join', 'tail1', 'tail2']] });
  const at = id => L.nodes.find(n => n.id === id);
  const middle = (at('a2').y + at('b2').y) / 2;
  for (const id of ['join', 'tail1', 'tail2']) assert.strictEqual(at(id).y, middle, `${id}应同排居中`);
  assert.strictEqual(L.edges.length, g.edges.length);
});

test('连续多次汇合按前置位置从左向右处理，不依赖任务数据录入顺序', async () => {
  const { buildQuestGraph, layoutQuestGraph } = await load();
  const g = buildQuestGraph([T('join2', '二次汇合', ['join1', 'c2']), T('end', '最终任务', ['join2']), T('a1', 'A - 1'), T('a2', 'A - 2', ['a1']), T('b1', 'B - 1'), T('b2', 'B - 2', ['b1']), T('join1', '首次汇合', ['a2', 'b2']), T('c1', 'C - 1'), T('c2', 'C - 2', ['c1'])], TRADERS);
  const L = layoutQuestGraph(g, new Set(g.byId.keys()), { lines: [['a1', 'a2'], ['b1', 'b2'], ['c1', 'c2'], ['join1', 'join2', 'end']] });
  const at = id => L.nodes.find(n => n.id === id);
  assert.strictEqual(at('join1').y, (at('a2').y + at('b2').y) / 2);
  assert.strictEqual(at('join2').y, (Math.min(at('a1').y, at('b1').y, at('c1').y) + Math.max(at('a1').y, at('b1').y, at('c1').y)) / 2);
  assert.strictEqual(at('end').y, at('join2').y);
});

test('分带布局：组间净距固定32px，不被网格取整放大到72px', async () => {
  const { buildQuestGraph, layoutQuestGraph, NODE_W, NODE_H } = await load();
  const g = buildQuestGraph([T('a1', '甲 - 1'), T('a2', '甲 - 2', ['a1']), T('b1', '乙 - 1'), T('b2', '乙 - 2', ['b1'])], TRADERS);
  const lines = [['a1', 'a2'], ['b1', 'b2']];
  const L = layoutQuestGraph(g, new Set(g.byId.keys()), { lines });
  const boxes = lines.map(ids => boxOf(L, ids, NODE_W, NODE_H)).sort((a, b) => a.y0 - b.y0);
  assert.strictEqual(boxes[1].y0 - boxes[0].y1, 32);
  assert.strictEqual(L.edges.length, 2);
});

test('分带布局：终点相同的线归到同一个大矩形里（不会隔十万八千里）', async () => {
  const { buildQuestGraph, layoutQuestGraph, NODE_W, NODE_H } = await load();
  // 两条线都汇到同一个终点 Z：a1→a2→Z、b1→b2→Z
  const g = buildQuestGraph([
    T('a1', 'A1'), T('a2', 'A2', ['a1']),
    T('b1', 'B1'), T('b2', 'B2', ['b1']),
    T('z', 'Z', ['a2', 'b2']),
    T('c1', 'C1'), T('c2', 'C2', ['c1']),   // 另一条终点不同的线，用来当参照
  ], TRADERS);
  const ids = new Set(g.byId.keys());
  const lines = [['a1', 'a2', 'z'], ['b1', 'b2', 'z'], ['c1', 'c2']];
  const L = layoutQuestGraph(g, ids, { lines });

  const A = boxOf(L, ['a1', 'a2'], NODE_W, NODE_H);
  const B = boxOf(L, ['b1', 'b2'], NODE_W, NODE_H);
  const C = boxOf(L, ['c1', 'c2'], NODE_W, NODE_H);

  const ab = boxGap(A, B);
  assert.ok(ab <= 80, `同终点的两条线隔了 ${ab}px，应该挤在一个框里`);
  assert.ok(boxGap(A, C) > 0, '不同终点的线重叠了');
});

test('分带布局：接得上的两条线挨在一起（下/右都可以，不被别的线插在中间）', async () => {
  const { buildQuestGraph, layoutQuestGraph, NODE_W, NODE_H } = await load();
  // A1→A2 之后接 B1（B1 的前置是 A2），C 是完全无关的一条
  const g = buildQuestGraph([
    T('a1', 'A1'), T('a2', 'A2', ['a1']),
    T('b1', 'B1', ['a2']), T('b2', 'B2', ['b1']),
    T('c1', 'C1'), T('c2', 'C2', ['c1']),
  ], TRADERS);
  const ids = new Set(g.byId.keys());
  const lines = [['a1', 'a2'], ['b1', 'b2'], ['c1', 'c2']];
  const L = layoutQuestGraph(g, ids, { lines });

  const A = boxOf(L, ['a1', 'a2'], NODE_W, NODE_H);
  const B = boxOf(L, ['b1', 'b2'], NODE_W, NODE_H);
  const C = boxOf(L, ['c1', 'c2'], NODE_W, NODE_H);

  const ab = boxGap(A, B);
  assert.ok(ab <= 80, `接得上的两条线隔了 ${ab}px（应该贴在一起）`);
  assert.ok(boxGap(A, C) > 0, '无关的两条线重叠了');
});

test('布局：单步任务排在主图下方、铺成一个长方形，不跟主图重叠', async () => {
  const { buildQuestGraph, layoutQuestGraph, isolatedIds, NODE_W, NODE_H } = await load();
  const g = buildQuestGraph([
    T('a', 'A'),
    T('b', 'B', ['a']),
    T('c', 'C', ['b']),
    T('x1', 'X1'), T('x2', 'X2'), T('x3', 'X3'), T('x4', 'X4'),
  ], TRADERS);

  const ids = new Set(g.byId.keys());
  const iso = isolatedIds(g, ids);
  const L = layoutQuestGraph(g, ids, { isolated: iso });

  assert.strictEqual(L.nodes.length, ids.size, '单步任务被吞掉了');
  const main = L.nodes.filter((n) => !n.single);
  const singles = L.nodes.filter((n) => n.single);
  assert.strictEqual(singles.length, 4);

  // 全部在主图**下方**（用户 2026-11-12："把所有单步任务排列在下方"）
  const maxMainBottom = Math.max(...main.map((n) => n.y + NODE_H));
  for (const n of singles) assert.ok(n.y >= maxMainBottom, `单步任务 ${n.name} 没排到主图下方`);

  // 铺成矩形网格：只有 1 行时不谈列数；多颗时行×列要盖住全部
  const xs = new Set(singles.map((n) => n.x));
  const ys = new Set(singles.map((n) => n.y));
  assert.ok(xs.size * ys.size >= singles.length, '单步任务没有排成规整的网格');
  for (const n of singles) assert.ok(n.x >= 0 && n.x < L.width, `${n.name} 的 x 超出画布`);

  // 没有边连到单步任务
  for (const e of L.edges) assert.ok(!iso.has(e.from) && !iso.has(e.to), '单步任务不该有边');

  // 画布得罩住最右边/最下边的节点，否则右下角滚不到
  const maxX = Math.max(...L.nodes.map((n) => n.x));
  const maxY = Math.max(...L.nodes.map((n) => n.y));
  assert.ok(L.width >= maxX + NODE_W, `画布宽度 ${L.width} 盖不住最右边的节点（x=${maxX}）`);
  assert.ok(L.height >= maxY + NODE_H, `画布高度 ${L.height} 盖不住最下边的节点（y=${maxY}）`);
});

test('布局：只画单步任务时也不能算出 -Infinity 宽高（Math.max() 空数组的坑）', async () => {
  const { buildQuestGraph, layoutQuestGraph, isolatedIds } = await load();
  const g = buildQuestGraph([T('x', 'X'), T('y', 'Y')], TRADERS);
  const ids = new Set(['x', 'y']);
  const L = layoutQuestGraph(g, ids, { isolated: isolatedIds(g, ids) });
  assert.ok(Number.isFinite(L.width) && L.width > 0, `宽度算成了 ${L.width}`);
  assert.ok(Number.isFinite(L.height) && L.height > 0, `高度算成了 ${L.height}`);
  assert.strictEqual(L.nodes.length, 2);
});

test('真数据：单步任务（没有前置也没有后继）有 200 多个，补进来之后图明显变高且一条边都不连', async () => {
  const { buildQuestGraph, graphIdsFor, layoutQuestGraph, isolatedIds } = await load();
  const dump = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'quests-dump.json'), 'utf-8'));
  const g = buildQuestGraph(dump.tasks, new Map((dump.traders || []).map((t) => [t.id, t])));

  const iso = isolatedIds(g, new Set(g.byId.keys()));
  assert.ok(iso.size > 200, `单步任务只有 ${iso.size} 个，看着不对`);

  const picked = graphIdsFor(g, '', []);
  const base = layoutQuestGraph(g, picked.ids);
  const withIso = layoutQuestGraph(g, new Set([...picked.ids, ...iso]), { isolated: iso });
  // 单步任务排在主图下方（一块矩形），所以撑高而不是撑宽
  assert.ok(withIso.height > base.height, '把单步任务补进来之后画布没变高');
  assert.strictEqual(withIso.edges.length, base.edges.length, '单步任务不该带来任何边');
  assert.strictEqual(withIso.nodes.length, picked.ids.size + iso.size);
});

test('连线不穿过任务框：同行中间有节点时从行间空隙绕行', async () => {
  const { edgePath, NODE_W, NODE_H } = await load();
  const y = NODE_H / 2;
  const nodes = [{ x: 100, y: 0 }, { x: 300, y: 0 }, { x: 500, y: 0 }];
  // 100 和 500 之间隔着 300 那个节点 -> 必须绕行（有竖段）
  const detour = edgePath({ from: 'a', to: 'c', x1: 100 + NODE_W, y1: y, x2: 500, y2: y }, nodes);
  assert.match(detour, /V/, '中间有节点挡路时应该绕行（要有竖段）');
  assert.ok(/H\d+ V\d+ H\d+ V\d+ H\d+/.test(detour), `绕行路径形状不对：${detour}`);
  // 中间没节点 -> 还是一根横线
  const straight = edgePath({ from: 'a', to: 'c', x1: 100 + NODE_W, y1: y, x2: 500, y2: y }, [{ x: 100, y: 0 }, { x: 500, y: 0 }]);
  assert.strictEqual(straight, `M${100 + NODE_W},${y} H500`);
});
