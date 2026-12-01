'use strict';

/**
 * 楼层判定（"这个保险箱在几楼"）。
 *
 * 这一层的坑全在口径上：只按高度区间判定的话，海关的 Underground 区间写着
 * [-1000, 0.5]，地面上的箱子会被全说成"地下"。所以判定必须和自动切层一致 ——
 * 高度命中 **且**（有 bounds 时）点也落在区域矩形里；都不命中 = 基础层（地面）。
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const load = () => import('../renderer/common/floor-names.js');

test('楼层中文名：认得的给中文，认不出的原样，空值给空串', async () => {
  const { floorLabel, FLOOR_ZH } = await load();
  assert.strictEqual(floorLabel('2nd Floor'), '二层');
  assert.strictEqual(floorLabel('Ground_Level'), '地面层');
  assert.strictEqual(floorLabel('Underground'), '地下');
  assert.strictEqual(floorLabel('Weird Deck'), 'Weird Deck');
  assert.strictEqual(floorLabel(null), '');
  assert.strictEqual(floorLabel(undefined), '');
  // 破冰船那批英文甲板名也要有中文（上游只给英文）
  assert.strictEqual(floorLabel('Infirmary'), '医务室');
  assert.ok(Object.keys(FLOOR_ZH).length >= 25, '名字表被删减了？');
});

test('高度 + 区域矩形：落在矩形外不算这一层（否则地面上的箱子会被说成地下）', async () => {
  const { floorAtPoint } = await load();
  const layers = [
    { name: 'Underground', svgLayer: 'U', extents: [{ height: [-1000, 0.5], bounds: [[[0, 0], [10, 10]]] }] },
    { name: '2nd Floor', svgLayer: 'F2', extents: [{ height: [2, 6] }] }, // 没 bounds：只看高度
  ];
  // 高度在区间里，但点在矩形外 -> 不算地下
  assert.strictEqual(floorAtPoint(layers, 100, 100, 0), null);
  // 点在矩形里 -> 地下
  assert.strictEqual(floorAtPoint(layers, 5, 5, 0).name, 'Underground');
  // 没 bounds 的层只看高度
  assert.strictEqual(floorAtPoint(layers, 100, 100, 4).name, '2nd Floor');
  // 高度不在任何区间
  assert.strictEqual(floorAtPoint(layers, 5, 5, 50), null);
  // 脏数据不炸
  assert.strictEqual(floorAtPoint(null, 0, 0, 0), null);
  assert.strictEqual(floorAtPoint(layers, 0, 0, NaN), null);
});

test('楼层显示名：单层地图不说话，多层地图没命中就说"地面层"', async () => {
  const { floorLabelAtPoint } = await load();
  const single = [{ name: 'Ground_Level', svgLayer: 'G', extents: [] }];
  assert.strictEqual(floorLabelAtPoint(single, 'Ground_Level', 0, 0, 0), '');

  const multi = [
    { name: '2nd Floor', svgLayer: 'F2', extents: [{ height: [2, 6] }] },
    { name: 'Underground', svgLayer: 'U', extents: [{ height: [-1000, 0.5], bounds: [[[0, 0], [1, 1]]] }] },
  ];
  assert.strictEqual(floorLabelAtPoint(multi, 'Ground_Level', 100, 100, 4), '二层');
  assert.strictEqual(floorLabelAtPoint(multi, 'Ground_Level', 100, 100, 0), '地面层');
  assert.strictEqual(floorLabelAtPoint(multi, null, 100, 100, 0), '');
});

test('真数据冒烟：海关的保险箱能分出地面层/二层，且不会全被算成地下', async () => {
  const { floorLabelAtPoint } = await load();
  const dump = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/maps-dump.json'), 'utf-8'));
  const detail = dump.maps.map((m) => m.detail).find((d) => d && d.name === '海关');
  assert.ok(detail, '地图数据里没有海关');
  const layers = (detail.layers || []).map((l) => ({ name: l.name, svgLayer: l.svgLayer, extents: l.extents || [] }));
  assert.ok(layers.length > 1, '海关应该是多层地图');

  const safes = (detail.lootContainers || []).filter((c) => /safe/.test((c.lootContainer || {}).normalizedName || ''));
  assert.ok(safes.length >= 5, `海关的保险箱太少（${safes.length}）`);
  const labels = safes.map((s) => floorLabelAtPoint(layers, detail.svgLayer, s.position.x, s.position.z, s.position.y));
  // 每个保险箱都要有个说法（多层的图不该出现空标签）
  assert.ok(labels.every((t) => t), `有保险箱没算出楼层：${JSON.stringify(labels)}`);
  // 地面层的保险箱不该被算成"地下"（Underground 的区间 [-1000, 0.5] 就是那个坑）
  const groundSafes = safes.filter((s) => Math.abs(s.position.y) < 0.5);
  assert.ok(groundSafes.length > 0, '样本里没有地面高度的保险箱，这条测试就没意义了');
  for (const s of groundSafes) {
    assert.notStrictEqual(
      floorLabelAtPoint(layers, detail.svgLayer, s.position.x, s.position.z, s.position.y),
      '地下',
      `地面高度的保险箱被判成地下（y=${s.position.y}）`
    );
  }
});
