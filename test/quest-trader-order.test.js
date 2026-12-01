'use strict';

/**
 * 商人顺序 / 显示名（用户 2026-11-15 定稿）：
 *   "任务线的任务顺序可以按照商人顺序排列，依据起始任务的商人来排列
 *    俄商-医生-黑商(fence)（顺便给他改名黑商）-skier-美商（peacekeeper）-
 *    机械师-ragman-jaegar-BTR-灯塔-竞技场裁判
 *    并且修改归类为：其他的任务商人分组，实际上两个里面的任务都是BTR的"
 *
 * 后续追加：连线图也要按商人顺序（"连线图呢…"）；任务栏商人分组标题要吸顶。
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const order = () => import('../renderer/common/trader-order.js');
const lines = () => import('../renderer/common/quest-lines.js');
const filter = () => import('../renderer/common/quest-filter.js');

const SLUGS = ['prapor', 'therapist', 'fence', 'skier', 'peacekeeper',
  'mechanic', 'ragman', 'jaeger', 'btr-driver', 'lightkeeper', 'ref'];
const NAMES = ['俄商', '医生', '黑商', '滑雪者', '维和者',
  '机械师', '拉格曼', '猎人', 'BTR 司机', '灯塔商人', '竞技场裁判'];

test('TRADER_ORDER 就是用户给的 11 个商人，顺序不能动', async () => {
  const m = await order();
  assert.deepStrictEqual(m.TRADER_ORDER, SLUGS);
  for (let i = 0; i < SLUGS.length; i += 1) {
    assert.strictEqual(m.traderOrderIndex({ slug: SLUGS[i] }), i);
    assert.strictEqual(m.traderOrderIndex(SLUGS[i]), i);
  }
  assert.strictEqual(m.traderOrderIndex({ slug: 'survivor' }), SLUGS.length, '没在清单里的排最后');
});

test('fence 显示成「黑商」，其余商人保持上游名字', async () => {
  const m = await order();
  assert.strictEqual(m.traderDisplayName({ slug: 'fence', name: '商人' }), '黑商');
  assert.strictEqual(m.traderDisplayName({ slug: 'prapor', name: '俄商' }), '俄商');
  assert.strictEqual(m.traderDisplayName(null), '');
});

test('真实数据：任务线按起始任务商人顺序出现，fence 显示黑商', async () => {
  const dump = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'quests-dump.json'), 'utf-8'));
  const traders = new Map(dump.traders.map((t) => [t.id, t]));
  const { buildQuestLines } = await lines();
  const got = [];
  for (const l of buildQuestLines(dump.tasks, traders)) {
    if (!got.includes(l.traderName)) got.push(l.traderName);
  }
  assert.deepStrictEqual(got, NAMES, `任务线商人顺序不对：${got.join(' → ')}`);
});

test('真实数据：任务栏分组也是同一个顺序', async () => {
  const dump = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'quests-dump.json'), 'utf-8'));
  const traders = new Map(dump.traders.map((t) => [t.id, t]));
  const { groupTasks } = await filter();
  const groups = groupTasks(dump.tasks, traders);
  assert.deepStrictEqual(groups.map((g) => g.trader.name), NAMES);
  assert.ok(!groups.some((g) => g.trader.name === '其他'), '不该还留着「其他」分组');
});

test('没标商人的任务 / 任务线归到 BTR（用户："其他"里的都是 BTR）', async () => {
  const { btrTraderId } = await order();
  const { groupTasks } = await filter();
  const { buildQuestLines } = await lines();
  const traders = new Map([
    ['p', { id: 'p', slug: 'prapor', name: '俄商' }],
    ['b', { id: 'b', slug: 'btr-driver', name: 'BTR 司机' }],
  ]);
  assert.strictEqual(btrTraderId(traders), 'b');
  const tasks = [
    { id: 'x1', name: '无商人的任务 A', trader: '', level: 1, requires: [] },
    { id: 'x2', name: '无商人的任务 B', trader: '', level: 2, requires: [] },
    { id: 'p1', name: '俄商任务', trader: 'p', level: 1, requires: [] },
  ];
  const groups = groupTasks(tasks, traders);
  const btrGroup = groups.find((g) => g.trader.id === 'b');
  assert.ok(btrGroup, '未知商人的任务没有并进 BTR 组');
  assert.strictEqual(btrGroup.count, 2, '两个「其他」任务都该归到 BTR');
  assert.ok(!groups.some((g) => g.trader.name === '其他'));
  const ls = buildQuestLines(tasks, traders);
  for (const l of ls.filter((x) => x.tasks[0].id.startsWith('x'))) {
    assert.strictEqual(l.traderId, 'b', '无商人的任务线没有归到 BTR');
    assert.strictEqual(l.traderName, 'BTR 司机');
  }
});

test('连线图：节点带商人顺序，独立的线按商人顺序自上而下', async () => {
  const { buildQuestGraph, layoutQuestGraph } = await import('../renderer/common/quest-graph.js');
  const traders = new Map([
    ['t1', { id: 't1', slug: 'therapist', name: '医生' }],
    ['t2', { id: 't2', slug: 'prapor', name: '俄商' }],
    ['t3', { id: 't3', slug: 'fence', name: '商人' }],
  ]);
  // 三条互不相连的两节点线，任务/商人顺序故意和 TRADER_ORDER 相反
  const tasks = [
    { id: 'a1', name: '医生任务 1', trader: 't1', level: 1, requires: [] },
    { id: 'a2', name: '医生任务 2', trader: 't1', level: 2, requires: ['a1'] },
    { id: 'b1', name: '俄商任务 1', trader: 't2', level: 1, requires: [] },
    { id: 'b2', name: '俄商任务 2', trader: 't2', level: 2, requires: ['b1'] },
    { id: 'c1', name: '黑商任务 1', trader: 't3', level: 1, requires: [] },
    { id: 'c2', name: '黑商任务 2', trader: 't3', level: 2, requires: ['c1'] },
  ];
  const g = buildQuestGraph(tasks, traders);
  assert.strictEqual(g.byId.get('c1').traderName, '黑商', 'fence 在连线图里也要显示黑商');
  assert.strictEqual(g.byId.get('b1').traderOrder, 0, '俄商应排第 0');
  assert.strictEqual(g.byId.get('a1').traderOrder, 1, '医生应排第 1');
  assert.strictEqual(g.byId.get('c1').traderOrder, 2, '黑商应排第 2');

  const L = layoutQuestGraph(g, new Set(['a1', 'a2', 'b1', 'b2', 'c1', 'c2']), {
    lines: [['a1', 'a2'], ['b1', 'b2'], ['c1', 'c2']],
    isolated: new Set(),
    pinned: new Set(),
  });
  const topDown = [...L.nodes].sort((x, y) => x.y - y.y || x.x - y.x).map((n) => n.traderName);
  const firstSeen = [];
  for (const name of topDown) if (!firstSeen.includes(name)) firstSeen.push(name);
  assert.deepStrictEqual(firstSeen, ['俄商', '医生', '黑商'], '连线图没有按商人顺序聚拢：' + firstSeen.join(' → '));
});

test('任务栏商人分组标题吸顶（sticky），且底色不透明', () => {
  const css = fs.readFileSync(path.join(ROOT, 'renderer', 'map.css'), 'utf-8');
  const at = css.indexOf('.quest-trader-head {');
  assert.ok(at > 0, '找不到 .quest-trader-head');
  const block = css.slice(at, css.indexOf('}', at));
  assert.match(block, /position:\s*sticky/, '没有吸顶');
  assert.match(block, /top:\s*0/, '没有贴顶');
  assert.match(block, /background:\s*var\(--panel2\)/, 'sticky 底色必须不透明，否则内容会透出来');
  assert.ok(!/background:\s*rgba\(255,\s*255,\s*255,\s*0\.05\)/.test(block), '还在用半透明底色');
  assert.match(block, /z-index:\s*\d+/, '没给层级，会被任务行盖住');
});


test('勾选任务不再整表重建（任务栏不跳）', () => {
  const js = fs.readFileSync(path.join(ROOT, 'renderer', 'map.js'), 'utf-8');
  assert.ok(js.includes('function updateQuestGroupCount(row)'), '没有局部更新分组计数的函数');
  assert.ok(js.includes('function refreshQuestStatLight()'), '没有轻量状态栏更新');
  assert.ok(js.includes('updateQuestGroupCount(row);'), '勾选事件没有调用局部更新');
  assert.ok(js.includes('if (quest.ui.checkedOnly) {'), '「只看已勾选」分支丢了');
  // 勾选事件里必须只在 checkedOnly 分支才 refreshQuests()
  const at = js.indexOf('updateQuestGroupCount(row);');
  assert.ok(at > 0);
  const seg = js.slice(Math.max(0, at - 600), at + 400);
  assert.ok(seg.includes('if (quest.ui.checkedOnly) {'), '普通勾选还在无条件重画列表');
  assert.ok(!/setQuestChecked\(task\.id, box\.checked\);\s*row\.classList\.toggle\('checked', box\.checked\);\s*refreshQuests\(\);/.test(js),
    '勾选后还是直接 refreshQuests()（会跳）');
});

test('商人标题 hover 不透明、任务栏顶部不留缝', () => {
  const css = fs.readFileSync(path.join(ROOT, 'renderer', 'map.css'), 'utf-8');
  const hoverAt = css.indexOf('.quest-trader-head:hover');
  assert.ok(hoverAt > 0);
  const hover = css.slice(hoverAt, css.indexOf('}', hoverAt));
  assert.ok(hover.includes('#223047'), 'hover 背景必须是不透明实色');
  assert.ok(!hover.includes('rgba'), 'hover 还在用半透明（吸顶时会透出下面的内容）');

  const listAt = css.indexOf('.quest-list {');
  const listBlock = css.slice(listAt, css.indexOf('}', listAt));
  assert.ok(listBlock.includes('padding: 0 6px 10px'), '任务栏 padding-top 必须是 0，否则吸顶标题上方会漏一条缝');

  const headAt = css.indexOf('.quest-trader-head {');
  const head = css.slice(headAt, css.indexOf('}', headAt));
  assert.ok(head.includes('border-radius: 0 0 6px 6px'), '吸顶标题上边不能留圆角（圆角缺口会透出内容）');
});


test('设置页：自动展开已删除，任务区域透明度移到「定位与显示」', () => {
  const html = fs.readFileSync(path.join(ROOT, 'renderer', 'map.html'), 'utf-8');
  assert.ok(!html.includes('set-quest-auto-open'), '自动展开的设置项还在');
  assert.ok(!html.includes('任务标记'), '「任务标记」栏还在');
  assert.ok(html.includes('任务区域透明度'), '没有改名成「任务区域透明度」');
  const posAt = html.indexOf('<h3>定位与显示</h3>');
  const opAt = html.indexOf('id="set-quest-opacity"');
  const hideoutAt = html.indexOf('<h3>藏身处设施等级</h3>');
  assert.ok(posAt > 0 && opAt > posAt && opAt < hideoutAt, '透明度滑块没落在「定位与显示」里');
  const js = fs.readFileSync(path.join(ROOT, 'renderer', 'map.js'), 'utf-8');
  assert.ok(!js.includes('autoOpen'), 'autoOpen 的代码还在');
});

test('任务区域透明度对任务物品刷新点也生效', () => {
  const mv = fs.readFileSync(path.join(ROOT, 'renderer', 'common', 'map-view.js'), 'utf-8');
  const spotAt = mv.indexOf("c.setAttribute('class', 'quest-spot')");
  assert.ok(spotAt > 0, '找不到刷新点绘制');
  const seg = mv.slice(Math.max(0, spotAt - 900), spotAt);
  assert.ok(seg.includes("c.setAttribute('fill-opacity', String(op))"), '刷新点还是写死的透明度');
  assert.ok(!seg.includes("fill-opacity', '0.18'"), '刷新点还在用 0.18');
});


test('雷达设置：点击穿透/显示标注/显示半径三项已删，说明文字也删了', () => {
  const html = fs.readFileSync(path.join(ROOT, 'renderer', 'map.html'), 'utf-8');
  for (const id of ['set-mini-click-through', 'set-mini-annos', 'set-mini-radius']) {
    assert.ok(!html.includes(id), '设置项还在：' + id);
  }
  assert.ok(!html.includes('雷达没有按钮'), '雷达那段说明还在');
  const live = fs.readFileSync(path.join(ROOT, 'renderer', 'common', 'settings-live.js'), 'utf-8');
  for (const key of ['miniClickThrough', 'miniAnnos', 'miniRadius']) {
    assert.ok(!live.includes(key), 'settings-live 还在映射：' + key);
  }
  const mini = fs.readFileSync(path.join(ROOT, 'renderer', 'minimap.js'), 'utf-8');
  for (const key of ['miniAnnosMode', 'radiusDirty', 'radiusInited', 'refitRadius']) {
    assert.ok(!mini.includes(key), 'minimap.js 还留着：' + key);
  }
});

test('雷达：Alt 手势已移除（拖动/改大小只剩普通拖动）', () => {
  // 用户 2026-11-15："小地图不要设置成 alt 可以改变行为，移除"。
  // 注意 startMiniDrag 不能删 —— 它是未锁定时**普通拖动窗口**的实现。
  const js = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf-8');
  assert.ok(!js.includes('let altDown'), '还在跟踪 Alt 状态');
  assert.ok(!js.includes('nudgeMiniSize'), 'Alt+滚轮调尺寸还在');
  assert.ok(!/altDown && cursorOnDisc/.test(js), '滚轮/鼠标还在判断 Alt');
  assert.ok(js.includes('function startMiniDrag('), '普通拖动窗口的实现被误删了');
});

test('设置页：关于/关闭在标题右上角', () => {
  const html = fs.readFileSync(path.join(ROOT, 'renderer', 'map.html'), 'utf-8');
  const h2At = html.indexOf('<h2>高级设置');
  assert.ok(h2At > 0);
  const h2End = html.indexOf('</h2>', h2At);
  const head = html.slice(h2At, h2End);
  assert.ok(head.includes('id="settings-about"'), '「关于」没在标题里');
  assert.ok(head.includes('id="settings-close"'), '「关闭」没在标题里');
  assert.ok(head.includes('settings-top-actions'), '没有右上角容器');
  const css = fs.readFileSync(path.join(ROOT, 'renderer', 'map.css'), 'utf-8');
  assert.ok(css.includes('.settings-top-actions { position: absolute;'), '右上角按钮没有绝对定位');
});


test('任务线：只有 -2 没有 -1 的也算同一条线（挖矿 / 挖矿 - 2）', async () => {
  const { buildQuestLines } = await import('../renderer/common/quest-lines.js');
  const dump = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'quests-dump.json'), 'utf-8'));
  const traders = new Map(dump.traders.map((t) => [t.id, t]));
  const hit = buildQuestLines(dump.tasks, traders).filter((l) => l.tasks.some((t) => /挖矿/.test(t.name)));
  assert.strictEqual(hit.length, 1, '「挖矿」和「挖矿 - 2」被拆成了多条线');
  assert.strictEqual(hit[0].name, '挖矿', '线名应该用起始任务的完整名字');
  assert.deepStrictEqual(hit[0].tasks.map((t) => t.name), ['挖矿', '挖矿 - 2']);
});

test('折叠商人组后把该组标题对齐到任务栏顶部', () => {
  const js = fs.readFileSync(path.join(ROOT, 'renderer', 'map.js'), 'utf-8');
  assert.ok(js.includes('const willCollapse = !quest.collapsedTraders.has(group.trader.id);'));
  assert.ok(js.includes('sec.getBoundingClientRect().top - list.getBoundingClientRect().top + list.scrollTop'),
    '折叠后没有按内容坐标重新对齐滚动位置');
});


test('连线图：主图与单步任务之间有虚线分隔和「单步任务」标签', () => {
  const js = fs.readFileSync(path.join(ROOT, 'renderer', 'map.js'), 'utf-8');
  assert.ok(js.includes('class="qg-single-sep"'), '没有分隔线元素');
  assert.ok(js.includes('<span>单步任务</span>'), '分隔线上没有「单步任务」');
  const css = fs.readFileSync(path.join(ROOT, 'renderer', 'map.css'), 'utf-8');
  assert.ok(css.includes('.qg-single-sep'), '分隔线没有样式');
  assert.ok(css.includes('border-top: 1px dashed'), '分隔线不是虚线');
});

test('连线图工具栏：隐藏已完成在只看进行中右边', () => {
  const js = fs.readFileSync(path.join(ROOT, 'renderer', 'map.js'), 'utf-8');
  const at = js.indexOf('const hideDoneBtn');
  assert.ok(at > 0, '没有连线图的隐藏已完成按钮');
  const seg = js.slice(at, at + 900);
  assert.ok(seg.includes('${scopeBtn}${hideDoneBtn}'), '按钮没排在「只看进行中」右边');
  assert.ok(js.includes("const hd = $('#qg-hidedone');"), '没有绑定点击');
});

test('任务详情卡：去掉失效的「定位到这里」，关闭按钮调大', () => {
  const js = fs.readFileSync(path.join(ROOT, 'renderer', 'map.js'), 'utf-8');
  assert.ok(!js.includes('id="qc-goto"'), '「定位到这里」按钮还在');
  assert.ok(!js.includes("querySelector('#qc-goto')"), '还有 qc-goto 的绑定残留');
  const css = fs.readFileSync(path.join(ROOT, 'renderer', 'map.css'), 'utf-8');
  const at = css.indexOf('.info-card .close {');
  const block = css.slice(at, css.indexOf('}', at));
  assert.ok(block.includes('font-size: 24px'), '关闭按钮没有调大');
});

test('单步任务分隔线要够显眼（5px 实色 + 16px 加粗标签）', () => {
  // 用户 2026-11-15 两次说"太不明显"：第一次改的 CSS 因为换行符没匹配上、静默没生效，
  // 而测试只断言"有这个 class"——所以这里把粗细/字号钉死，别再让它悄悄退回 1px。
  const css = fs.readFileSync(path.join(ROOT, 'renderer', 'map.css'), 'utf-8');
  const at = css.indexOf('.qg-single-sep {');
  assert.ok(at > 0, '找不到 .qg-single-sep');
  const block = css.slice(at, css.indexOf('}', at));
  assert.match(block, /border-top: 5px dashed var\(--accent\)/, '分隔线不是 5px 实色虚线');
  assert.ok(!/border-top: 1px/.test(block), '分隔线又退回 1px 了');
  const spanAt = css.indexOf('.qg-single-sep span {');
  const spanBlock = css.slice(spanAt, css.indexOf('}', spanAt));
  assert.match(spanBlock, /font-size: 16px/, '「单步任务」标签不是 16px');
  assert.match(spanBlock, /font-weight: 800/, '「单步任务」标签没加粗');
});

test('「不想做/失败」在任务线里画红色删除线（列表 + 连线图）', () => {
  // 用户 2026-11-15："如果是不想做/失败，任务线内的任务上画类似于「已完成」的线，但是是红色的"
  const css = fs.readFileSync(path.join(ROOT, 'renderer', 'map.css'), 'utf-8');
  const stepAt = css.indexOf('.ql-step.ignored .ql-step-name {');
  assert.ok(stepAt > 0, '列表里没有 .ql-step.ignored 样式');
  const stepBlock = css.slice(stepAt, css.indexOf('}', stepAt));
  assert.match(stepBlock, /text-decoration: line-through/, '列表里没有删除线');
  assert.match(stepBlock, /#f87171/, '删除线不是红色');
  const nodeAt = css.indexOf('.qg-node.ignored .qg-main {');
  assert.ok(nodeAt > 0, '连线图节点没有 ignored 样式');
  const nodeBlock = css.slice(nodeAt, css.indexOf('}', nodeAt));
  assert.match(nodeBlock, /line-through/, '连线图节点没有删除线');
  const js = fs.readFileSync(path.join(ROOT, 'renderer', 'map.js'), 'utf-8');
  assert.match(js, /if \(ignored\) cls\.push\('ignored'\)/, '连线图节点没加 ignored class');
});
