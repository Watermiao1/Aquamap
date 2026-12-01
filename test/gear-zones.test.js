'use strict';

/**
 * 防具「防护部位」的中文化。
 *
 * 用户原话（2026-11-11）："资料库「护甲」的防护区域应该换成简单的部位，而不是一堆英文"。
 * 数据源是英文碰撞体名（`Collider Type RibcageUp`、`Armor Zone Plate_Granit_SSAPI_side_left_high`），
 * 这里锁住三件事：能翻、能合并、不漏英文。
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const load = () => import('../renderer/common/gear-zones.js');

test('常见碰撞体 -> 简单部位', async () => {
  const { zonePart } = await load();
  assert.deepStrictEqual(zonePart('Collider Type RibcageUp'), { part: '胸部', detail: '上胸' });
  assert.deepStrictEqual(zonePart('Collider Type RibcageLow'), { part: '胸部', detail: '下胸' });
  assert.strictEqual(zonePart('Collider Type HeadCommon').part, '头部');
  assert.strictEqual(zonePart('Collider Type LeftUpperArm').part, '左上臂');
  assert.strictEqual(zonePart('Collider Type NeckBack').part, '颈部');
});

test('插板 -> 部位（型号不进正文）', async () => {
  const { zonePart } = await load();
  assert.deepStrictEqual(zonePart('Armor Zone Plate_Granit_SSAPI_side_left_high'), { part: '左侧', detail: '左侧插板' });
  assert.deepStrictEqual(zonePart('Armor Zone Plate_Korund_chest'), { part: '胸部', detail: '胸前插板' });
  assert.deepStrictEqual(zonePart('Armor Zone Plate_6B13_back'), { part: '背部', detail: '背后插板' });
});

test('同一部位的多个碰撞体合并成一条，并按身体顺序排', async () => {
  const { groupZones, zonesText } = await load();
  const list = [
    'Collider Type RibcageLow', 'Collider Type RibcageUp', 'Armor Zone Plate_Korund_chest',
    'Collider Type SpineTop', 'Collider Type NeckFront',
  ];
  const g = groupZones(list);
  assert.deepStrictEqual(g.map((x) => x.part), ['颈部', '胸部', '背部'], '顺序应该是 颈 -> 胸 -> 背');
  const chest = g.find((x) => x.part === '胸部');
  assert.deepStrictEqual(chest.details, ['下胸', '上胸', '胸前插板'], '胸部应该把三个碰撞体收在一起');
  assert.strictEqual(zonesText(list), '颈部 · 胸部 · 背部');
});

test('真实数据：383 件防具的部位全都能翻成中文（一个英文都不许漏）', async () => {
  const { zonePart, zonesText, groupZones } = await load();
  const eco = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/economy-dump.json'), 'utf-8'));
  const gear = eco.gear || [];
  assert.ok(gear.length > 300, '防具数量不对：' + gear.length);
  const bad = new Set();
  let withZones = 0;
  for (const g of gear) {
    const zones = g.zones || [];
    if (zones.length) withZones++;
    for (const z of zones) {
      const p = zonePart(z);
      if (!p.part || /[A-Za-z]/.test(p.part)) bad.add(z);
    }
    // 折过之后不能出现空串/undefined
    const txt = zonesText(zones);
    assert.ok(!/undefined|null/.test(txt), g.name + ' 的部位文字异常：' + txt);
    assert.strictEqual(groupZones(zones).length <= zones.length, true, g.name + ' 合并后数量反而变多了');
  }
  assert.deepStrictEqual([...bad], [], '这些部位没翻出来：' + [...bad].join(', '));
  assert.ok(withZones > 200, '带部位数据的防具太少：' + withZones);
});

test('认不出来的名字也不许原样吐一串英文前缀', async () => {
  const { zonePart } = await load();
  assert.deepStrictEqual(zonePart('Collider Type SomethingNew'), { part: 'SomethingNew', detail: 'SomethingNew' });
  assert.deepStrictEqual(zonePart('Armor Zone Plate_X_mystery'), { part: '插板', detail: 'X_mystery' });
  assert.deepStrictEqual(zonePart(''), { part: '', detail: '' });
  assert.deepStrictEqual(zonePart(null), { part: '', detail: '' });
});

test('资料库真的用上了这套映射（详情 + 列表两处）', () => {
  const lib = fs.readFileSync(path.join(ROOT, 'renderer/library.js'), 'utf-8');
  assert.match(lib, /import \{ groupZones, zonesText, zonesTitle \} from '\.\/common\/gear-zones\.js'/,
    'library.js 没引入 gear-zones');
  // 详情里不再直接吐原始 zone
  assert.doesNotMatch(lib, /for \(const z of zones\) tags \+= '<span class="tag">' \+ escapeHtml\(z\) \+ '<\/span>'/,
    '详情还在直接显示原始英文 zone');
  assert.match(lib, /for \(const gz of groupZones\(zones\)\)/, '详情没走 groupZones');
  // 列表那一列也写部位
  assert.match(lib, /const txt = zonesText\(r\.g\.zones\);/, '列表的「防护部位」列没写部位');
});
