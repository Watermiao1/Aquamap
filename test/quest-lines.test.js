'use strict';

/**
 * 任务线（renderer/common/quest-lines.js）：切链 + 系列合并 + 从勾选任务推断进度。
 *
 * 这一层的错法很隐蔽：线画出来了、进度条也在，但链的顺序错了（惩罚者 - 3 排在 - 1 前面）
 * 或者推断把"还没做的"勾成已完成 —— 玩家会照着错的进度去打任务。所以既验规则，
 * 也拿真实 dump 冒烟（503 条任务里那几条有名的长链必须整条串起来）。
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const load = () => import('../renderer/common/quest-lines.js');

const TRADERS = new Map([
  ['p', { id: 'p', name: 'Prapor' }],
  ['t', { id: 't', name: 'Therapist' }],
]);

/** 造一条 1->2->3 的链 + 一个孤立任务 + 一个分叉 */
function makeTasks() {
  return [
    { id: 'a1', name: '惩罚者 - 1', trader: 'p', level: 10, requires: [] },
    { id: 'a2', name: '惩罚者 - 2', trader: 'p', level: 14, requires: ['a1'] },
    { id: 'a3', name: '惩罚者 - 3', trader: 'p', level: 21, requires: ['a2'] },
    { id: 'b1', name: '新手上路', trader: 't', level: 1, requires: [] },
    // 分叉：b1 同时是 c1 / c2 的前置 -> c1、c2 各自成线，不能串成一条
    { id: 'c1', name: '卫生标准', trader: 't', level: 5, requires: ['b1'] },
    { id: 'c2', name: '疗养之旅 - 6', trader: 't', level: 30, requires: ['b1'] },
    // 汇合：d1 同时需要 c1 和 c2 -> 不进 c1/c2 的线
    { id: 'd1', name: '汇合任务', trader: 't', level: 35, requires: ['c1', 'c2'] },
  ];
}

test('切链：前置/后继都唯一的才串在一起，分叉点断开', async () => {
  const { buildQuestLines } = await load();
  const lines = buildQuestLines(makeTasks(), TRADERS);
  const find = (id) => lines.find((l) => l.tasks.some((t) => t.id === id));

  const a = find('a1');
  assert.deepStrictEqual(a.tasks.map((t) => t.id), ['a1', 'a2', 'a3'], '惩罚者 1→2→3 应该串成一条');
  assert.strictEqual(a.name, '惩罚者', '整条线共享去序号的名字');
  assert.strictEqual(a.series, true);
  assert.strictEqual(a.traderName, 'Prapor');

  // b1 有两个后继（c1 / c2）-> b1 自成一条；c1、c2 各自一条，不许串
  assert.deepStrictEqual(find('b1').tasks.map((t) => t.id), ['b1']);
  assert.deepStrictEqual(find('c1').tasks.map((t) => t.id), ['c1']);
  assert.deepStrictEqual(find('c2').tasks.map((t) => t.id), ['c2']);
  // 多前置的汇合任务也自成一条（前驱不唯一）
  assert.deepStrictEqual(find('d1').tasks.map((t) => t.id), ['d1']);
});

test('系列合并：靠名字就能认出来的单任务（惩罚者 - 1/2/3）即使缺前置也排成一条', async () => {
  const { buildQuestLines } = await load();
  const tasks = [
    { id: 'x3', name: '湿活 - 3', trader: 'p', level: 30, requires: [] },
    { id: 'x1', name: '湿活 - 1', trader: 'p', level: 20, requires: [] },
    { id: 'x2', name: '湿活 - 2', trader: 'p', level: 25, requires: [] },
  ];
  const lines = buildQuestLines(tasks, TRADERS);
  assert.strictEqual(lines.length, 1, '三条孤立任务应该合成一条系列线');
  assert.deepStrictEqual(lines[0].tasks.map((t) => t.id), ['x1', 'x2', 'x3'], '按结尾序号排序');
  assert.strictEqual(lines[0].name, '湿活');
  assert.strictEqual(lines[0].series, true);
});

test('系列按"去序号名字"合并，跨商人也并（dump 里 trader 字段经常填错）', async () => {
  const { buildQuestLines } = await load();
  const tasks = [
    { id: 'y1', name: '惩罚者 - 1', trader: 'p', level: 10, requires: [] },
    { id: 'y2', name: '惩罚者 - 2', trader: 't', level: 12, requires: [] },
    { id: 'z1', name: '孤零零', trader: 'p', level: 10, requires: [] },
  ];
  const lines = buildQuestLines(tasks, TRADERS);
  // 真实数据里「直播 - 1/2」挂在机械师、「直播 - 3/4/5」挂在猎人，
  // 「邮递员派特 - 1」在俄商、「- 2」在医生 —— 带序号就是同一个系列，按商人分只会把它撕开
  const punisher = lines.filter((l) => l.name.startsWith('惩罚者'));
  assert.strictEqual(punisher.length, 1, '带结尾序号的同名任务不该按商人拆开');
  assert.deepStrictEqual(punisher[0].tasks.map((t) => t.id), ['y1', 'y2']);
  assert.strictEqual(lines.filter((l) => l.name === '孤零零').length, 1, '只有一个任务的组不该被并');
});

test('没有序号的共同前缀只按商人合并（「万圣节：xx」在三个商人手里是三组任务）', async () => {
  const { buildQuestLines } = await load();
  const tasks = [
    { id: 'h1', name: '万圣节：初步成果', trader: 'p', requires: [] },
    { id: 'h2', name: '万圣节：敌情研究', trader: 'p', requires: [] },
    { id: 'h3', name: '万圣节：最后一搏', trader: 't', requires: [] },
  ];
  const lines = buildQuestLines(tasks, TRADERS);
  assert.strictEqual(lines.length, 2, '跨商人的同名前缀被粘成一条了');
  const prapor = lines.find((l) => l.traderName === 'Prapor');
  assert.strictEqual(prapor.name, '万圣节');
  assert.strictEqual(prapor.tasks.length, 2);
  assert.strictEqual(prapor.kind, 'group');
});

test('按前缀归堆的组不是顺序链：不参与"前面都算完成"的推断', async () => {
  const { buildQuestLines, inferDoneFromActive } = await load();
  // 真实数据里的「猎人之路 - 坏警察 / 正义 / 战利品…」彼此没有前置关系，
  // 它们只是同一个商人的同名前缀任务。站在第 3 个上，不能说前 2 个已经做完了。
  const tasks = [
    { id: 'r1', name: '猎人之路 - 坏警察', trader: 'p', level: 20, requires: [] },
    { id: 'r2', name: '猎人之路 - 正义', trader: 'p', level: 30, requires: [] },
    { id: 'r3', name: '猎人之路 - 战利品', trader: 'p', level: 40, requires: [] },
  ];
  const lines = buildQuestLines(tasks, TRADERS);
  assert.strictEqual(lines.length, 1);
  assert.strictEqual(lines[0].kind, 'group');
  assert.strictEqual(lines[0].sequential, false, '这种组不能标成顺序链');
  assert.strictEqual(inferDoneFromActive(lines, new Set(['r3'])).size, 0, '把不相邻的任务推成已完成了');
  // 真·顺序链（有前置关系）照样要推
  const chain = buildQuestLines([
    { id: 's1', name: '甲', trader: 'p', requires: [] },
    { id: 's2', name: '乙', trader: 'p', requires: ['s1'] },
    { id: 's3', name: '丙', trader: 'p', requires: ['s2'] },
  ], TRADERS);
  assert.strictEqual(chain[0].sequential, true);
  assert.deepStrictEqual([...inferDoneFromActive(chain, new Set(['s3']))], ['s1', 's2']);
});

test('重复条目（同名同级同目标数）合并成一个环节，进度不会算两遍', async () => {
  const { buildQuestLines, lineProgress } = await load();
  // dump 里「人靠衣装 - 1」有两份记录（两个 id）—— 以前会在线里变成两行一模一样的步骤
  const tasks = [
    { id: 'd1', name: '人靠衣装 - 1', trader: 'p', level: 27, requires: [], objectives: [{}, {}] },
    { id: 'd2', name: '人靠衣装 - 1', trader: 'p', level: 27, requires: [], objectives: [{}, {}] },
    { id: 'd3', name: '人靠衣装 - 2', trader: 'p', level: 42, requires: ['d1'], objectives: [{}, {}] },
  ];
  const lines = buildQuestLines(tasks, TRADERS);
  assert.strictEqual(lines.length, 1);
  const names = lines[0].tasks.map((t) => t.name);
  assert.deepStrictEqual(names, ['人靠衣装 - 1', '人靠衣装 - 2'], '重复条目没有被合并');
  assert.deepStrictEqual(lines[0].tasks[0].ids.sort(), ['d1', 'd2'], '别名 id 丢了');
  // 别名 id 命中也要算已完成（截图识别出来的可能是另一个 id）
  assert.strictEqual(lineProgress(lines[0], new Set(['d2'])).done, 1);
  assert.strictEqual(lineProgress(lines[0], new Set(['d1', 'd2'])).done, 1, '同一个任务被算了两遍');
});

test('脏数据：前置指向不存在的任务 / 成环，都不许丢任务、也不许死循环', async () => {
  const { buildQuestLines } = await load();
  const tasks = [
    { id: 'q1', name: '甲', trader: 'p', requires: ['missing'] },
    { id: 'q2', name: '乙', trader: 'p', requires: ['q3'] },
    { id: 'q3', name: '丙', trader: 'p', requires: ['q2'] }, // 环
  ];
  const lines = buildQuestLines(tasks, TRADERS);
  const all = lines.flatMap((l) => l.tasks.map((t) => t.id)).sort();
  assert.deepStrictEqual(all, ['q1', 'q2', 'q3'], '每个任务都必须出现在某条线里');
  for (const l of lines) assert.ok(l.tasks.length <= 40);
});

test('进度：done 计数 + 第一个没做完的环节', async () => {
  const { buildQuestLines, lineProgress } = await load();
  const lines = buildQuestLines(makeTasks(), TRADERS);
  const a = lines.find((l) => l.tasks[0].id === 'a1');
  const done = new Set(['a1', 'a2']);
  const p = lineProgress(a, done);
  assert.deepStrictEqual({ done: p.done, total: p.total }, { done: 2, total: 3 });
  assert.strictEqual(p.current.id, 'a3');
  // 全做完：current 为 null
  assert.strictEqual(lineProgress(a, new Set(['a1', 'a2', 'a3'])).current, null);
});

test('从勾选的任务推断进度：第一个还在任务栏里的环节之前 = 已完成', async () => {
  const { buildQuestLines, inferDoneFromActive } = await load();
  const lines = buildQuestLines(makeTasks(), TRADERS);
  // 玩家勾了「惩罚者 - 3」（任务栏里还在做）-> 推断 1、2 已完成，3 不算
  const inferred = inferDoneFromActive(lines, new Set(['a3']));
  assert.deepStrictEqual([...inferred].sort(), ['a1', 'a2']);
  // 只勾了第一环 -> 什么都没做完
  assert.strictEqual(inferDoneFromActive(lines, new Set(['a1'])).size, 0);
  // 没勾任何任务 -> 不推断（否则一装好就全是"已完成"）
  assert.strictEqual(inferDoneFromActive(lines, new Set()).size, 0);
  // 跨线互不影响：勾了 b1 不会把惩罚者那条线算成完成
  assert.strictEqual(inferDoneFromActive(lines, new Set(['b1'])).size, 0);
});

test('手动标第 N 环时"前面几环"要一起标：只给顺序线、且只给前面', async () => {
  const { buildQuestLines, stepsBefore } = await load();
  const lines = buildQuestLines(makeTasks(), TRADERS);
  const a = lines.find((l) => l.tasks[0].id === 'a1');
  // 点第 3 环 -> 前面是 1、2（不含自己）
  assert.deepStrictEqual(stepsBefore(a, 'a3').map((t) => t.id), ['a1', 'a2']);
  // 点第 2 环 -> 只有 1
  assert.deepStrictEqual(stepsBefore(a, 'a2').map((t) => t.id), ['a1']);
  // 第 1 环前面什么都没有
  assert.deepStrictEqual(stepsBefore(a, 'a1'), []);
  // 别名 id 也能定位到同一环
  const alias = buildQuestLines([
    { id: 'x1', name: '同名系列 - 1', trader: 'p', level: 1, requires: [] },
    { id: 'x2', name: '同名系列 - 2', trader: 'p', level: 2, requires: [] },
    { id: 'x2dup', name: '同名系列 - 2', trader: 'p', level: 2, requires: [] },
  ], TRADERS).find((l) => l.tasks.length === 2);
  if (alias && alias.tasks[1].ids && alias.tasks[1].ids.length > 1) {
    const anyAlias = alias.tasks[1].ids.find((id) => id !== alias.tasks[1].id);
    assert.deepStrictEqual(stepsBefore(alias, anyAlias).map((t) => t.id), [alias.tasks[0].id],
      '拿别名 id 来问也得认出这一环');
  }
  // 归堆组（彼此没有先后关系）一律不推
  assert.deepStrictEqual(stepsBefore({ sequential: false, tasks: [{ id: 'g1' }, { id: 'g2' }] }, 'g2'), []);
  // 找不到的 id / 空参数：空数组，不抛
  assert.deepStrictEqual(stepsBefore(a, '不存在的id'), []);
  assert.deepStrictEqual(stepsBefore(null, 'a1'), []);
});

test('stepsAfter：顺序线里后面的环节（stepsBefore 的镜像），归堆组一律不推', async () => {
  const { buildQuestLines, stepsAfter, stepsBefore } = await load();
  const lines = buildQuestLines(makeTasks(), TRADERS);
  const a = lines.find((l) => l.tasks[0].id === 'a1');
  // 点第 1 环 -> 后面是 2、3（不含自己）
  assert.deepStrictEqual(stepsAfter(a, 'a1').map((t) => t.id), ['a2', 'a3']);
  assert.deepStrictEqual(stepsAfter(a, 'a2').map((t) => t.id), ['a3']);
  // 最后一环后面什么都没有
  assert.deepStrictEqual(stepsAfter(a, 'a3'), []);
  // 和 stepsBefore 拼起来正好是"除自己以外的整条线"
  const all = [...stepsBefore(a, 'a2'), ...stepsAfter(a, 'a2')].map((t) => t.id).sort();
  assert.deepStrictEqual(all, ['a1', 'a3'], '前后两半拼起来应该覆盖除自己外的整条线');
  // 归堆组（彼此没有先后关系）一律不推
  assert.deepStrictEqual(stepsAfter({ sequential: false, tasks: [{ id: 'g1' }, { id: 'g2' }] }, 'g1'), []);
  // 找不到的 id / 空参数：空数组，不抛
  assert.deepStrictEqual(stepsAfter(a, '不存在的id'), []);
  assert.deepStrictEqual(stepsAfter(null, 'a1'), []);
});

test('显示名：只砍结尾序号，别把正常名字砍残', async () => {
  const { stripTrailingNumText } = await load();
  assert.strictEqual(stripTrailingNumText('惩罚者 - 3'), '惩罚者');
  assert.strictEqual(stripTrailingNumText('枪匠大师 - 13'), '枪匠大师');
  assert.strictEqual(stripTrailingNumText('湿活 - 1'), '湿活');
  assert.strictEqual(stripTrailingNumText('新手上路'), '新手上路');
  // 结尾不是"分隔符+数字"就不许动
  assert.strictEqual(stripTrailingNumText('再创新高！- 4（PVP）'), '再创新高！- 4（PVP）');
  assert.strictEqual(stripTrailingNumText(''), '');
  assert.strictEqual(stripTrailingNumText(null), '');
});

test('搜索：线名或任一环节名命中（全角/半角、空格都不影响）', async () => {
  const { buildQuestLines, lineMatchesQuery } = await load();
  const lines = buildQuestLines(makeTasks(), TRADERS);
  const a = lines.find((l) => l.tasks[0].id === 'a1');
  assert.strictEqual(lineMatchesQuery(a, ''), true);
  assert.strictEqual(lineMatchesQuery(a, '惩罚'), true);
  assert.strictEqual(lineMatchesQuery(a, '惩罚者-2'), true);
  assert.strictEqual(lineMatchesQuery(a, '新手'), false);
});

test('真实数据冒烟：惩罚者 1→6、枪匠大师 1→13 必须整条串起来，且一条任务都不许丢', async () => {
  const { buildQuestLines, inferDoneFromActive } = await load();
  const dump = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/quests-dump.json'), 'utf-8'));
  const traders = new Map((dump.traders || []).map((t) => [t.id, t]));
  const lines = buildQuestLines(dump.tasks || [], traders);

  const punisher = lines.find((l) => l.name === '惩罚者');
  assert.ok(punisher, '没找到惩罚者任务线');
  assert.deepStrictEqual(
    punisher.tasks.map((t) => t.name),
    ['惩罚者 - 1', '惩罚者 - 2', '惩罚者 - 3', '惩罚者 - 4', '惩罚者 - 5', '惩罚者 - 6']
  );

  const gunsmith = lines.find((l) => l.name === '枪匠大师');
  assert.ok(gunsmith, '没找到枪匠大师任务线');
  assert.strictEqual(gunsmith.tasks.length, 13);
  assert.strictEqual(gunsmith.tasks[0].name, '枪匠大师 - 1');
  assert.strictEqual(gunsmith.tasks[12].name, '枪匠大师 - 13');

  // 被 requires 切碎的系列必须重新接上（这几条以前都是两截）
  for (const [name, n] of [['塔科夫神射手', 7], ['医疗隐私', 6], ['临行密密缝', 4], ['湿活', 6], ['直播', 5]]) {
    const line = lines.find((l) => l.name === name);
    assert.ok(line, `没找到「${name}」任务线`);
    assert.strictEqual(line.tasks.length, n, `「${name}」只有 ${line.tasks.length} 环，应该 ${n} 环`);
  }

  // 每条原始任务的 id 都必须出现在某条线的 ids 里（重复条目合并成别名，不丢）
  const covered = new Set();
  for (const l of lines) for (const t of l.tasks) for (const id of t.ids || [t.id]) covered.add(id);
  const missing = (dump.tasks || []).filter((t) => t.id && t.name && !covered.has(String(t.id)));
  assert.deepStrictEqual(missing.map((t) => t.name), [], '有任务没进任何一条线');

  // 站在惩罚者 - 4 上：推断 1/2/3 已完成
  const p4 = punisher.tasks[3].id;
  const inferred = inferDoneFromActive(lines, new Set([p4]));
  const names = punisher.tasks.filter((t) => inferred.has(t.id)).map((t) => t.name);
  assert.deepStrictEqual(names, ['惩罚者 - 1', '惩罚者 - 2', '惩罚者 - 3']);
});
