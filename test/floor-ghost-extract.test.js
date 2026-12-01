'use strict';

/**
 * 撤离点不该被"其它楼层淡显"打成半透明。
 *
 * 用户反馈：工厂「3号门」的撤离点是半透明的，跟它同高度的也一样。
 *
 * 根因不在淡显开关，而在楼层判定用的高度：
 *   工厂 2nd Floor 的高度区间是 [3, 6]（floor-names 判定还带 ±0.5 容差），
 *   而 3号门 position.y = 3.17、0号门 = 2.85 —— 两个地面大门全落进"二层"，
 *   于是 offFloorStyle='ghost' 时被当成"不在当前层"淡显。
 *   海岸线「攀岩者之路」y = -1 同理，被 2nd Floor [-1, 2] 吞掉。
 *
 * 修法不是去改上游数据（dump 是抓取产物，会被 fetch:data 覆盖），
 * 而是承认"用不可靠的 y 去判断撤离点在几楼"这件事本身就没意义：
 * 撤离门开在楼梯间/通道口，人从哪一层都要走它。所以这几类点直接豁免楼层过滤。
 *
 * 最后两条测试故意钉住"上游数据仍然是错的"——如果哪天上游修好了，
 * 它们会红，那时才该回来考虑要不要保留豁免逻辑。
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const SRC = fs.readFileSync(path.join(ROOT, 'renderer/common/map-view.js'), 'utf-8');
const DUMP = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/maps-dump.json'), 'utf-8'));

const loadFloor = () => import('../renderer/common/floor-names.js');
const detailOf = (id) => DUMP.maps.find((m) => m.detail && m.detail.id === id).detail;

test('豁免集合包含撤离点/转移点/BTR，且被楼层过滤真正用上', () => {
  const m = /export const FLOOR_ALWAYS_GROUPS = new Set\(\[([\s\S]*?)\]\);/.exec(SRC);
  assert.ok(m, '缺少 FLOOR_ALWAYS_GROUPS 常量');
  for (const g of ['extract_pmc', 'extract_scav', 'extract_shared', 'transit', 'btrStop']) {
    assert.match(m[1], new RegExp(`'${g}'`), `豁免集合漏了 ${g}`);
  }
  // Boss 不豁免：用户 2026-11-21「boss 生成位置也要跟着楼层走，不在同一楼层要虚化」
  assert.ok(!/'boss'/.test(m[1]), 'Boss 又混进楼层豁免了（楼上的 Boss 会跟脚边的一样实）');
  // 过滤那一行必须真的跳过豁免分组（否则常量写了也白写）
  const line = /if \(floorTarget[^\n]*\)/.exec(SRC);
  assert.ok(line, '没找到楼层过滤那一行');
  assert.match(line[0], /!FLOOR_ALWAYS_GROUPS\.has\(m\.group\)/, '楼层过滤没有跳过豁免分组');
  assert.ok(!/isBossGroup/.test(line[0]), '楼层过滤又给 Boss 开了后门');
});

test('工厂：3号门的 pmc 那条高度确实会被判成二层（所以要靠豁免）', async () => {
  const { floorAtPoint } = await loadFloor();
  const t = detailOf('55f2d3fd4bdc2d5f408b4567'); // 工厂
  // 上游把同一扇门按阵营拆成两条：scav y=1.59（地面）、pmc y=3.17（落进二层区间）
  const gates = t.extracts.filter((x) => x.name === '3号门');
  assert.strictEqual(gates.length, 2, '3号门应该还是 pmc/scav 两条，数据变了');
  const pmc = gates.find((x) => x.faction === 'pmc');
  assert.ok(pmc, '没找到 pmc 那条 3号门');
  assert.strictEqual(pmc.position.y, 3.17, `pmc 3号门的 y 变了（${pmc.position.y}），请复核这条测试`);
  const hit = floorAtPoint(t.layers, pmc.position.x, pmc.position.z, pmc.position.y);
  assert.ok(hit, 'pmc 3号门现在不命中任何楼层了 —— 上游数据可能已修好，可以回来删豁免');
  assert.strictEqual(hit.svgLayer, 'Second_Floor', `pmc 3号门现在被判成 ${hit.svgLayer}，判定口径变了`);
});

test('海岸线：攀岩者之路同样被二层吞掉（同类问题）', async () => {
  const { floorAtPoint } = await loadFloor();
  const t = detailOf('5704e554d2720bac5b8b456e'); // 海岸线
  const e = t.extracts.find((x) => x.name === '攀岩者之路');
  assert.ok(e, '海岸线缺撤离点「攀岩者之路」，数据变了');
  const hit = floorAtPoint(t.layers, e.position.x, e.position.z, e.position.y);
  assert.ok(hit && hit.svgLayer === 'Second_Floor', '攀岩者之路不再被判成二层了，可以回来删豁免');
});
