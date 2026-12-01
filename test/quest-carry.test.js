'use strict';

/**
 * 任务栏最底端的「本图要带」汇总条。
 *
 * 需求（用户原话）："往任务栏最底端加一个，本图需要带的物品，不只记录钥匙，还要记录物品，
 * 比如标记器和摄像机，如果某个需要物品的目标或者次要目标取消勾选也要同步去掉"。
 *
 * 三个必须成立的点：
 *  1. 不只钥匙：放置/使用类任务物品 + "标记"目标要用的 MS2000 都要算进来；
 *  2. 跨任务合并：同一把钥匙/同一个物品只出现一次，数量累加；
 *  3. 同步删除：任务取消勾选、或某个目标（含次要目标）取消勾选，它的东西立刻消失。
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf-8');
const dump = require('../data/quests-dump.json');

const MAP = 'map-x';
const nameOf = (id) => (dump.items && dump.items[id]) || null;

/** 造一个落在本图上的目标 */
const onMap = (o) => ({ maps: [MAP], zones: [], spots: [], ...o });

test('mapBringList：钥匙按"或"分组、物品合并累加，且只算本图上的目标', () => {
  return (async () => {
    const { mapBringList } = await import('../renderer/common/quest-filter.js');
    const names = {
      'k-a': '宿舍306钥匙', 'k-b': '宿舍308钥匙', 'k-c': '机械钥匙',
      'i-plant': 'WIFI摄像头', 'i-use': '信号枪',
      // 渲染层用真实 id 查名字，这里必须用同一个 id 才能命中
      '5991b51486f77447b112d44f': 'MS2000指示器',
    };
    const itemName = (id) => names[id] || null;
    const tasks = [
      {
        id: 't1',
        name: '湿活',
        objectives: [
          // 同组两把钥匙 = 或关系；不同组 = 两把都要带
          onMap({ id: 'o1', type: 'findQuestItem', requiredKeys: [['k-a', 'k-b'], ['k-c']] }),
          // 放置类：要带进图
          onMap({ id: 'o2', type: 'plantItem', item: 'i-plant', count: 2 }),
          // 别的图上的目标：不算
          { id: 'o3', type: 'plantItem', item: 'i-use', count: 5, maps: ['other-map'], zones: [], spots: [] },
          // 没有地图归属（上交类）：天然被排掉
          { id: 'o4', type: 'giveItem', item: 'i-use', itemIds: ['i-use'], maps: [], zones: [], spots: [] },
        ],
      },
      {
        id: 't2',
        name: '标记任务',
        objectives: [
          // 同一个物品再来一次 -> 数量累加、任务名也合并
          onMap({ id: 'o5', type: 'plantItem', item: 'i-plant', count: 3 }),
          // "标记"类目标：文案里写了 MS2000 就要带指示器
          onMap({ id: 'o6', type: 'mark', text: '使用MS2000指示器标记钓鱼桌', count: 1 }),
          // 文案里没提工具的标记目标：不该硬塞
          onMap({ id: 'o7', type: 'mark', text: '标记一扇门' }),
        ],
      },
    ];

    const r = mapBringList(tasks, MAP, { checked: new Set(['t1', 't2']), itemName });
    assert.deepStrictEqual(
      r.keys.map((k) => k.names),
      [['机械钥匙'], ['宿舍306钥匙', '宿舍308钥匙']],
      '组内是"或"、组间是两条；按名字排序',
    );
    const wifi = r.items.find((i) => i.name === 'WIFI摄像头');
    assert.strictEqual(wifi.count, 5, '2 + 3 = 5，跨任务累加');
    assert.deepStrictEqual(wifi.tasks.sort(), ['标记任务', '湿活'].sort(), '要能看出是哪几个任务要的');
    assert.ok(r.items.some((i) => i.name === 'MS2000指示器'), 'mark 目标要带 MS2000');
    assert.strictEqual(r.items.filter((i) => i.name === 'MS2000指示器').length, 1, '只出现一次');
    assert.ok(!r.items.some((i) => i.name === '信号枪'), '别的图 / 上交类的不算');
    assert.strictEqual(r.empty, false);
    assert.strictEqual(r.unknown, 0);

    // 数量多的排前面（一眼看到最要紧的）
    assert.strictEqual(r.items[0].name, 'WIFI摄像头');
  })();
});

test('mapBringList：取消勾选任务 / 取消勾选目标（含次要目标）要同步去掉', () => {
  return (async () => {
    const { mapBringList } = await import('../renderer/common/quest-filter.js');
    const names = { 'k-a': '宿舍306钥匙', 'i-plant': 'WIFI摄像头', 'i-opt': '摄像机' };
    const itemName = (id) => names[id] || null;
    const tasks = [
      {
        id: 't1',
        name: '主线',
        objectives: [
          onMap({ id: 'o1', type: 'visit', requiredKeys: [['k-a']] }),
          onMap({ id: 'o2', type: 'plantItem', item: 'i-plant', count: 1 }),
        ],
      },
      {
        id: 't2',
        name: '支线',
        objectives: [
          // 次要目标（optional）：取消勾选后它的物品也要消失
          onMap({ id: 'o3', type: 'plantItem', item: 'i-opt', count: 1, optional: true }),
        ],
      },
    ];

    const all = mapBringList(tasks, MAP, { checked: new Set(['t1', 't2']), itemName });
    assert.strictEqual(all.keys.length, 1);
    assert.strictEqual(all.items.length, 2, '两个任务的东西都在');

    // 任务取消勾选 -> 它的钥匙/物品全消失
    const noT1 = mapBringList(tasks, MAP, { checked: new Set(['t2']), itemName });
    assert.strictEqual(noT1.keys.length, 0, '没勾 t1 就不该再要它的钥匙');
    assert.deepStrictEqual(noT1.items.map((i) => i.name), ['摄像机']);

    // 目标级取消勾选 -> 只掉那一条（次要目标同样生效）
    const noOpt = mapBringList(tasks, MAP, {
      checked: new Set(['t1', 't2']),
      hiddenObjectives: new Set(['o3']),
      itemName,
    });
    assert.strictEqual(noOpt.items.length, 1);
    assert.strictEqual(noOpt.items[0].name, 'WIFI摄像头');
    assert.strictEqual(noOpt.keys.length, 1, '别的目标不受影响');

    // 全部取消 -> empty（面板要整条隐藏）
    const none = mapBringList(tasks, MAP, {
      checked: new Set(['t1', 't2']),
      hiddenObjectives: new Set(['o1', 'o2', 'o3']),
      itemName,
    });
    assert.strictEqual(none.empty, true);
  })();
});

test('mapBringList："任意一种都行"的物品标出可选数量，脏输入不抛', () => {
  return (async () => {
    const { mapBringList } = await import('../renderer/common/quest-filter.js');
    // itemIds 有 8 个 = 8 种弹药包任意一种，只拿第一个当代表，另记 alt
    const task = {
      id: 't',
      name: '浑水摸鱼',
      objectives: [onMap({ id: 'o', type: 'plantItem', itemIds: ['a1', 'a2', 'a3'], itemTotal: 2 })],
    };
    const r = mapBringList([task], MAP, { checked: new Set(['t']), itemName: (id) => (id === 'a1' ? '7.62x51mm TCW SP 弹药包' : null) });
    assert.strictEqual(r.items.length, 1);
    assert.strictEqual(r.items[0].count, 2, 'itemTotal 优先');
    assert.strictEqual(r.items[0].alt, 3, '还有 3 种可选');

    // 查不到名字的记进 unknown，不显示裸 id
    const unk = mapBringList([task], MAP, { checked: new Set(['t']), itemName: () => null });
    assert.deepStrictEqual(unk.items, []);
    assert.ok(unk.unknown >= 1);
    assert.strictEqual(unk.empty, true);

    // 脏输入
    for (const bad of [null, undefined, {}, 'x', [null, 1, {}]]) {
      const r2 = mapBringList(bad, MAP, { checked: new Set(['t']), itemName: () => null });
      assert.strictEqual(r2.empty, true, `脏输入要安全返回：${JSON.stringify(bad)}`);
    }
    // itemName 抛异常也要兜住
    const r3 = mapBringList([task], MAP, { checked: new Set(['t']), itemName: () => { throw new Error('boom'); } });
    assert.strictEqual(r3.empty, true);
    // 不传 checked = 不按勾选过滤（给将来"全部任务"视图留的口子）
    assert.strictEqual(mapBringList([task], MAP, { itemName: (id) => id }).items.length, 1);
  })();
});

test('mapBringList：只写"标记第 N 辆 BMP-2"的目标也要算 MS2000，放干扰器的不算', async () => {
  const { mapBringList } = await import('../renderer/common/quest-filter.js');
  const MS = '5991b51486f77447b112d44f';
  const itemName = (id) => (id === MS ? 'MS2000指示器' : null);
  const tasks = [
    {
      id: 't1',
      name: '无中生有 - 储备站',
      objectives: [
        // 数据里没有 item/itemIds，只能从文案认；游戏里确实是用 MS2000 标记
        onMap({ id: 'o1', type: 'mark', text: '标记第一辆BMP-2步战车', count: 1 }),
        onMap({ id: 'o2', type: 'mark', text: '标记第二辆BMP-2步战车', count: 1 }),
        // 放信号干扰器：用的是干扰器，不是标记工具
        onMap({ id: 'o3', type: 'mark', text: '在海岸线的指定地点放置第一个信号干扰器', count: 1 }),
        // 只是"找到"，什么都不用带
        onMap({ id: 'o4', type: 'mark', text: '在灯塔的海边找到TerraGroup的货物', count: 1 }),
      ],
    },
  ];
  const r = mapBringList(tasks, MAP, { checked: new Set(['t1']), itemName });
  assert.strictEqual(r.items.length, 1, '只该有 MS2000 一样');
  assert.strictEqual(r.items[0].name, 'MS2000指示器');
  assert.strictEqual(r.items[0].count, 2, '两个标记目标 = 两个指示器');
});

test('真实数据：海关能汇总出钥匙 + 标记器/摄像机这类物品，取消勾选后同步减少', async () => {
  const { mapBringList } = await import('../renderer/common/quest-filter.js');
  const CUSTOMS = '56f40101d2720b2a4d8b45d6';
  const tasks = dump.tasks || [];

  // 挑一批"目标落在海关"的任务，模拟用户全勾上
  const onCustoms = tasks.filter((t) => (t.objectives || []).some((o) => (o.maps || []).includes(CUSTOMS))).slice(0, 60);
  assert.ok(onCustoms.length >= 10, `海关任务样本太少：${onCustoms.length}`);
  const checked = new Set(onCustoms.map((t) => t.id));

  const all = mapBringList(tasks, CUSTOMS, { checked, itemName: nameOf });
  assert.ok(all.keys.length >= 3, `海关应该有一堆钥匙，现在只有 ${all.keys.length}`);
  assert.ok(all.items.length >= 3, `海关应该有要带的物品，现在只有 ${all.items.length}`);
  for (const it of all.items) {
    assert.ok(typeof it.name === 'string' && it.name.trim(), '物品名字不能为空');
    assert.ok(it.count >= 1 && Number.isFinite(it.count));
  }
  // 用户点名的两样：标记器（MS2000）与摄像机
  assert.ok(all.items.some((i) => /MS2000|指示器/.test(i.name)), '标记器要在清单里');
  assert.ok(all.items.some((i) => /摄像头|摄像机/.test(i.name)), '摄像机要在清单里');

  // 取消勾选一半任务 -> 清单只会变短，不会冒出新的
  const half = new Set([...checked].slice(0, Math.floor(checked.size / 2)));
  const less = mapBringList(tasks, CUSTOMS, { checked: half, itemName: nameOf });
  assert.ok(less.items.length <= all.items.length);
  assert.ok(less.keys.length <= all.keys.length);

  // 取消勾选某个目标 -> 它独有的东西消失（拿第一个带物品的目标验）
  const victim = onCustoms
    .flatMap((t) => (t.objectives || []).map((o) => ({ t, o })))
    .find(({ o }) => ['plantItem', 'plantQuestItem', 'useItem'].includes(o.type) && (o.item || (o.itemIds || []).length) && (o.maps || []).includes(CUSTOMS));
  if (victim) {
    const hid = mapBringList(tasks, CUSTOMS, { checked, hiddenObjectives: new Set([victim.o.id]), itemName: nameOf });
    assert.ok(
      hid.items.length <= all.items.length && hid.items.reduce((s, i) => s + i.count, 0) <= all.items.reduce((s, i) => s + i.count, 0),
      '取消勾选目标后总量不能增加',
    );
    // 只有这一个任务带那个物品时，它必须彻底消失
    const before = all.items.find((i) => i.tasks.length === 1 && i.tasks[0] === victim.t.name);
    if (before) assert.ok(!hid.items.some((i) => i.name === before.name), `${before.name} 应该随目标取消勾选一起消失`);
  }
});

test('mapBringList：没有地图的"带入战局"次目标也要算，且不和消耗它的目标叠加', async () => {
  const { mapBringList } = await import('../renderer/common/quest-filter.js');
  const MS = '5991b51486f77447b112d44f';
  const itemName = (id) => (id === MS ? 'MS2000指示器' : null);

  // "将一个 MS2000 标记器带入战局"：findItem、maps 为空 —— 但它就是要带的东西
  const task = {
    id: 't1',
    name: '大都会之谜',
    maps: [MAP],
    objectives: [
      { id: 'o1', type: 'mark', text: '使用MS2000指示器标记货物所在区域', count: 1, maps: [MAP], zones: [], spots: [] },
      { id: 'o2', type: 'findItem', text: '将一个 MS2000 标记器带入战局', count: 1, maps: [], zones: [], spots: [] },
    ],
  };
  const r = mapBringList([task], MAP, { checked: new Set(['t1']), itemName });
  assert.strictEqual(r.items.length, 1);
  assert.strictEqual(r.items[0].name, 'MS2000指示器');
  assert.strictEqual(r.items[0].count, 1, '"带入战局"只是提醒，不能和"标记要用"叠加成 2 个');

  // 只有"带入战局"那一条时也要算（用户报的就是这个：次目标里检测到就该带 1 个）
  const only = mapBringList([{ ...task, objectives: [task.objectives[1]] }], MAP, { checked: new Set(['t1']), itemName });
  assert.strictEqual(only.items.length, 1, '没有地图归属的"带入战局"目标被漏掉了');
  assert.strictEqual(only.items[0].count, 1);

  // 取消勾选这个次目标 -> 整个任务没东西要带了
  const off = mapBringList([{ ...task, objectives: [task.objectives[1]] }], MAP, {
    checked: new Set(['t1']),
    hiddenObjectives: new Set(['o2']),
    itemName,
  });
  assert.strictEqual(off.empty, true, '取消勾选次目标后清单必须跟着清空');
});

test('mapBringList：文案提到摄像头才补，货物是别的东西时不硬塞', async () => {
  const { mapBringList } = await import('../renderer/common/quest-filter.js');
  const CAM = '5b4391a586f7745321235ab2';
  const GOLD = 'gold-rooster';
  const itemName = (id) => (id === CAM ? 'WIFI摄像头' : id === GOLD ? '金公鸡塑像' : null);
  const tasks = [
    {
      id: 't1',
      name: '金公鸡',
      maps: [MAP],
      objectives: [
        // 文案里有摄像头，但货物是雕像 —— 只带雕像，不带摄像头
        onMap({ id: 'o1', type: 'plantItem', text: '在森林 Prapor 安放 WI-FI 摄像头的地点藏匿金公鸡雕像', itemIds: [GOLD], itemTotal: 1 }),
      ],
    },
    {
      id: 't2',
      name: '装摄像头',
      maps: [MAP],
      objectives: [
        // 结构化数据里就是摄像头
        onMap({ id: 'o2', type: 'plantItem', text: '安装第一个 WI-FI 摄像头', itemIds: [CAM], itemTotal: 1 }),
        onMap({ id: 'o3', type: 'plantItem', text: '安装第二个 WI-FI 摄像头', itemIds: [CAM], itemTotal: 1 }),
        // 只有文案、没有 itemIds 的：也要按文案补
        onMap({ id: 'o4', type: 'visit', text: '在码头安装 WI-FI 摄像头', count: 1 }),
      ],
    },
  ];
  const r = mapBringList(tasks, MAP, { checked: new Set(['t1', 't2']), itemName });
  const cam = r.items.find((i) => i.name === 'WIFI摄像头');
  assert.ok(cam, '摄像头应该在清单里');
  assert.strictEqual(cam.count, 3, '两个结构化 + 一个纯文案 = 3');
  assert.ok(!r.items.some((i) => i.name === 'WIFI摄像头' && i.count === 4), '金公鸡那条不能额外算一个摄像头');
  assert.strictEqual(r.items.find((i) => i.name === '金公鸡塑像').count, 1);
});

test('接线：底栏挂在任务列表最下面、每次 refreshQuests 都重算、收起状态会记住', () => {
  const html = read('renderer/map.html');
  const carry = html.indexOf('id="quest-carry"');
  const list = html.indexOf('id="quest-list"');
  const foot = html.indexOf('class="quest-foot"');
  assert.ok(carry > list && carry < foot, '「本图要带」要在列表下面、状态栏上面（用户要求"最底端"）');
  assert.ok(html.includes('id="qcarry-head"') && html.includes('id="qcarry-body"') && html.includes('id="qcarry-count"'));

  const js = read('renderer/map.js');
  assert.ok(js.includes('mapBringList'), '要 import mapBringList');
  const importLine = js.match(/import \{([^}]*)\} from '\.\/common\/quest-filter\.js'/);
  assert.ok(importLine && importLine[1].includes('mapBringList'), 'import 行要包含 mapBringList');
  assert.ok(/function refreshQuests[\s\S]{0,2000}?renderQuestCarry\(\)/.test(js), 'refreshQuests 里要重算（勾选/取消勾选/切图都走它）');
  assert.ok(/function renderQuestCarry\(\)[\s\S]{0,1200}?hiddenObjectives: quest\.hiddenObjectives/.test(js), '渲染时要带上目标级取消勾选');
  assert.ok(js.includes('carryOpen'), '收起状态要能记在本机');
  assert.ok(js.includes('applyCarryCollapsed'), '收起/展开要有单独的实现');

  const main = read('main.js');
  assert.ok(/quests: \{[\s\S]{0,2400}?carryOpen/.test(main), '主进程默认设置里要有 carryOpen');

  const css = read('renderer/map.css');
  assert.ok(css.includes('.quest-carry'), '缺少 .quest-carry 样式');
  assert.ok(css.includes('.qcarry-chip'), '缺少物品/钥匙小标签样式');
  assert.ok(/\.quest-carry \{[\s\S]{0,160}?flex: 0 0 auto/.test(css), '底栏不能被列表挤走');
  assert.ok(/\.qcarry-body \{[\s\S]{0,160}?max-height/.test(css), '清单太长要自己滚，别把面板撑爆');
});
