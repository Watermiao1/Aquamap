'use strict';

/**
 * 钥匙「地图内刷新点」索引（src/key-spawns.js）。
 *
 * 用户反馈："钥匙的获取位置，点击地图上的钥匙图标，就应该能在左上角出来的信息窗口里面看到；
 * 如果是地图内搜的，也要找到位置，不能不写。"
 *
 * 数据来源是 maps-dump 的 lootLoose（一个点位 = 会随机刷出 items 里某几件的位置）。
 * 这里既验纯函数的边界（重复点、非钥匙物品、排序），也拿真实 dump 抽查几把常见钥匙，
 * 免得上游改结构之后卡片里悄悄变成"一片空白"。
 */

const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const fs = require('node:fs');

const { buildKeySpawnIndex, buildKeySpawnResult, spawnsFor, groupSpawnsByMap, DEDUP_M, MAX_KEYS_PER_POINT } = require('../src/key-spawns.js');
const mapsData = require('../src/maps-data.js');

const ROOT = path.join(__dirname, '..');
const KEY_A = 'key-a';
const KEY_B = 'key-b';
const NOT_KEY = 'junk-item';

/** 造一份最小 maps：两张图，各带 lootLoose */
function fakeMaps() {
  return [
    {
      id: 'm1',
      name: '图一',
      detail: {
        id: 'm1',
        name: '图一',
        lootLoose: [
          { items: [{ id: KEY_A }, { id: NOT_KEY }], position: { x: 10, y: 1, z: 20 }, highValue: true },
          // 同一个点被上游重复收录（坐标差 0.2m）——必须折成一条
          { items: [{ id: KEY_A }], position: { x: 10.2, y: 1, z: 20 }, highValue: true },
          { items: [{ id: KEY_A }], position: { x: 50, y: 1, z: 60 } },
          { items: [{ id: KEY_B }, { id: KEY_A }], position: { x: 5, y: 0, z: 5 } },
        ],
      },
    },
    {
      id: 'm2',
      name: '图二',
      detail: {
        id: 'm2',
        name: '图二',
        lootLoose: [
          { items: [{ id: KEY_A }], position: { x: -3, y: 2, z: -4 } },
          // 没有 position 的脏数据：跳过，不能让它把卡片撑崩
          { items: [{ id: KEY_A }], position: null },
        ],
      },
    },
  ];
}

const KEY_IDS = new Set([KEY_A, KEY_B]);

test('同一把钥匙的重复点位（坐标差 < 0.5m）只留一条', () => {
  const idx = buildKeySpawnIndex(fakeMaps(), KEY_IDS);
  const list = spawnsFor(idx, KEY_A);
  const atM1 = list.filter((p) => p.mapId === 'm1');
  // 图一里 (10,20) 与 (10.2,20) 是同一个点 -> 折成 1 条，加 (50,60) 与 (5,5) 共 3 条
  assert.strictEqual(atM1.length, 3, `期望 3 条，实际 ${atM1.length}：${JSON.stringify(atM1)}`);
  assert.strictEqual(atM1.filter((p) => Math.abs(p.x - 10) <= DEDUP_M).length, 1);
});

test('不是钥匙的物品不会被收进索引', () => {
  const idx = buildKeySpawnIndex(fakeMaps(), KEY_IDS);
  assert.strictEqual(idx.has(NOT_KEY), false);
});

test('一个点位上刷多把钥匙：每把都能查到（同一个位置）', () => {
  const idx = buildKeySpawnIndex(fakeMaps(), KEY_IDS);
  const a = spawnsFor(idx, KEY_A).find((p) => p.x === 5 && p.z === 5);
  const b = spawnsFor(idx, KEY_B).find((p) => p.x === 5 && p.z === 5);
  assert.ok(a && b, '同一个点上的两把钥匙都该有记录');
});

test('没有 position / 坐标非数字的点位直接跳过', () => {
  const idx = buildKeySpawnIndex(fakeMaps(), KEY_IDS);
  for (const p of spawnsFor(idx, KEY_A)) {
    assert.ok(Number.isFinite(p.x) && Number.isFinite(p.z), `脏点位漏进来了: ${JSON.stringify(p)}`);
  }
});

test('排序稳定：先按图名，再按 x/z（卡片里的编号不会乱跳）', () => {
  const idx = buildKeySpawnIndex(fakeMaps(), KEY_IDS);
  const list = spawnsFor(idx, KEY_A);
  const keys = list.map((p) => `${p.mapName}|${p.x}|${p.z}`);
  const sorted = [...keys].sort((a, b) => {
    const [an, ax, az] = a.split('|'); const [bn, bx, bz] = b.split('|');
    return an.localeCompare(bn, 'zh') || (Number(ax) - Number(bx)) || (Number(az) - Number(bz));
  });
  assert.deepStrictEqual(keys, sorted);
});

test('groupSpawnsByMap：按图归并并计数', () => {
  const groups = groupSpawnsByMap([
    { mapId: 'm1', mapName: '图一', x: 1, z: 1 },
    { mapId: 'm1', mapName: '图一', x: 2, z: 2 },
    { mapId: 'm2', mapName: '图二', x: 3, z: 3 },
  ]);
  assert.deepStrictEqual(groups.map((g) => [g.mapId, g.count, g.points.length]), [['m1', 2, 2], ['m2', 1, 1]]);
});

test('空输入不炸：没有 keyIds / 没有地图 / 没有索引', () => {
  assert.strictEqual(buildKeySpawnIndex(fakeMaps(), new Set()).size, 0);
  assert.strictEqual(buildKeySpawnIndex([], KEY_IDS).size, 0);
  assert.deepStrictEqual(spawnsFor(null, KEY_A), []);
  assert.deepStrictEqual(spawnsFor(new Map(), null), []);
  assert.deepStrictEqual(groupSpawnsByMap(null), []);
});

// ---------------------------------------------------------------------------
// 真实数据：换数据后如果 lootLoose 结构变了，这里会立刻红（而不是卡片里悄悄空白）
// ---------------------------------------------------------------------------
mapsData.load(path.join(ROOT, 'data', 'maps-dump.json'));
const econ = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'economy-dump.json'), 'utf-8'));
const realKeyIds = new Set((econ.items || [])
  .filter((it) => it && Array.isArray(it.types) && it.types.includes('keys'))
  .map((it) => it.id));
const realIndex = buildKeySpawnIndex(mapsData.get().maps, realKeyIds);

test('真实数据：钥匙分类和刷新点都能建起来', () => {
  assert.ok(realKeyIds.size > 100, `钥匙表只有 ${realKeyIds.size} 把，数据不对`);
  // 过滤掉"随机战利品堆"之后只剩二十来把有精确点位（见 MAX_KEYS_PER_POINT 的注释）
  assert.ok(realIndex.size > 20, `只有 ${realIndex.size} 把钥匙有刷新点，lootLoose 结构可能变了`);
});

test('真实数据：一个点刷几十把钥匙的"战利品堆"不算任何一把钥匙的刷点', () => {
  // 用户原话（2026-11-11）："所有钥匙为什么都能在街区那五个点摸到啊，哈哈哈哈哈"。
  // 街区有 5 个 highValue 点，每个挂着 57~80 把钥匙（外加一堆高价值杂物），
  // 坐标全挤在一小块 —— 不滤的话 102 把有点位的钥匙里 91 把都被挂上去。
  const maps = mapsData.get().maps;
  const streets = maps.find((m) => /street/i.test(String((m.detail && m.detail.key) || m.key || '')));
  assert.ok(streets, '找不到塔科夫街区，这条测不到东西了');
  const keyCountOf = (p) => new Set((p.items || [])
    .map((x) => (x && x.id) || x).filter((id) => realKeyIds.has(id))).size;
  const big = (streets.detail.lootLoose || []).filter((p) => p && p.position && keyCountOf(p) > MAX_KEYS_PER_POINT);
  assert.ok(big.length >= 3, `街区只有 ${big.length} 个泛刷点，数据变了？`);

  // 这些点的坐标一个都不许出现在索引里
  const bigKey = new Set(big.map((p) => p.position.x + ',' + p.position.z));
  const leaked = [];
  for (const [keyId, list] of realIndex) {
    for (const p of list) {
      if (/街区/.test(p.mapName) && bigKey.has(p.x + ',' + p.z)) leaked.push(keyId);
    }
  }
  assert.deepStrictEqual(leaked.slice(0, 5), [], `${leaked.length} 把钥匙仍挂在那几个泛刷点上`);

  // 只在这几个点出现过的钥匙，现在应该是"没有精确点位"（诚实留白，而不是假坐标）
  const whale = spawnsFor(realIndex, '64ccc1fe088064307e14a6f7'); // “白鲸”餐厅经理办公室钥匙
  assert.strictEqual(whale.length, 0, `白鲸钥匙还挂着 ${whale.length} 个点：${whale.map((p) => p.mapName).join('、')}`);
});

test('边界：单点恰好 MAX_KEYS_PER_POINT 把钥匙保留，多一把就整点跳过', () => {
  const mk = (n) => {
    const ids = Array.from({ length: n }, (_, i) => `k${i}`);
    const keyIds = new Set(ids);
    const maps = [{
      id: 'm1', name: '图一',
      detail: { id: 'm1', name: '图一', lootLoose: [{ items: ids.map((id) => ({ id })), position: { x: 1, y: 0, z: 1 } }] },
    }];
    return buildKeySpawnIndex(maps, keyIds);
  };
  assert.strictEqual(mk(MAX_KEYS_PER_POINT).size, MAX_KEYS_PER_POINT, '恰好等于阈值时不该被滤掉');
  assert.strictEqual(mk(MAX_KEYS_PER_POINT + 1).size, 0, '超过阈值必须整点跳过');
});

test('真实数据：刷新点的地图 id 必须都是真实存在的图（否则"其他图"按钮点了没反应）', () => {
  const known = new Set(mapsData.listMaps().map((m) => m.id));
  for (const [keyId, list] of realIndex) {
    for (const p of list) {
      assert.ok(known.has(p.mapId), `${keyId} 的点位挂在不存在的图 ${p.mapId} 上`);
    }
  }
});

test('真实数据：实验室钥匙卡·红 在海关/实验室有散落点（用户点得到的那类钥匙）', () => {
  const groups = groupSpawnsByMap(spawnsFor(realIndex, '5c1d0efb86f7744baf2e7b7b'));
  const names = groups.map((g) => g.mapName);
  assert.ok(names.includes('海关'), `海关没有点位：${names.join('、')}`);
  assert.ok(names.includes('实验室'), `实验室没有点位：${names.join('、')}`);
  assert.ok(groups.every((g) => g.count > 0 && g.points.every((p) => Number.isFinite(p.x) && Number.isFinite(p.z))));
});

test('真实数据：只能从随机战利品堆摸的钥匙进 chance，有精确点位的不进', () => {
  // 用户 2026-11-11："只能随机战利品堆摸的钥匙就别标记了，写个'随缘摸出'得了"。
  const built = buildKeySpawnResult(mapsData.get().maps, realKeyIds);
  assert.ok(built.chance.size > 50, `随缘集合只有 ${built.chance.size} 把，数据不对`);
  assert.ok(built.chance.has('64ccc1fe088064307e14a6f7'), '白鲸钥匙应该算"随缘"');
  assert.ok(!built.chance.has('5c1d0f4986f7744bb01837fa'),
    '实验室钥匙卡·黑有精确点位，不该同时算随缘（否则卡片里既给点又写随缘）');
  // 两个集合互斥
  for (const id of built.chance) {
    assert.ok(!built.index.has(id), `${id} 同时在"有点位"和"随缘"两个集合里`);
  }
});

test('假数据：既在泛刷点里、又有自己精确点位的钥匙，只算"有点位"', () => {
  const many = Array.from({ length: MAX_KEYS_PER_POINT + 5 }, (_, i) => `p${i}`);
  const maps = [{
    id: 'm1', name: '图一',
    detail: {
      id: 'm1', name: '图一',
      lootLoose: [
        { items: [{ id: 'kA' }], position: { x: 1, y: 0, z: 1 } },          // kA 自己的点位
        { items: many.map((id) => ({ id })).concat([{ id: 'kA' }]), position: { x: 9, y: 0, z: 9 } }, // 泛刷点（也含 kA）
      ],
    },
  }];
  const keyIds = new Set(['kA', ...many]);
  const r = buildKeySpawnResult(maps, keyIds);
  assert.strictEqual(spawnsFor(r.index, 'kA').length, 1, 'kA 应该只留自己那个点（泛刷点不算）');
  assert.strictEqual(r.chance.has('kA'), false, 'kA 有点位，不该进随缘');
  assert.strictEqual(r.chance.has('p0'), true, '只在泛刷点里的 p0 应该进随缘');
  assert.strictEqual(spawnsFor(r.index, 'p0').length, 0, 'p0 不该有坐标');
});
