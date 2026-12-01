'use strict';

/**
 * 同一扇撤离门被上游拆成 pmc/scav 两条 —— 合并成一条共享撤离点。
 *
 * 用户反馈：「工厂 3号门的撤离点，跟它一个高度也是半透明的」。
 * 根因有两层：
 *   1) 上游对同一扇门给了两条记录（id 相同、faction 一 pmc 一 scav、坐标差 2.4m），
 *      渲染出来是两个几乎重叠的标记；
 *   2) 两条的 y 不一样（1.59 / 3.17），pmc 那条正好落进工厂 2nd Floor 的高度区间 [3,6]，
 *      于是同一个门一个实心、一个半透明。
 *
 * 这个测试同时钉住"合并规则"和"合并后高度落回地面"。
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const DUMP = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/maps-dump.json'), 'utf-8'));
const loadMerge = () => import('../renderer/common/extract-merge.js');

const detailOf = (id) => DUMP.maps.find((m) => m.detail && m.detail.id === id).detail;

test('工厂 3号门：pmc + scav 合并成一条 shared，高度回到地面', async () => {
  const { mergeExtractFactions } = await loadMerge();
  const t = detailOf('55f2d3fd4bdc2d5f408b4567');
  const merged = mergeExtractFactions(t.extracts);
  const gates = merged.filter((e) => e.name === '3号门');
  assert.strictEqual(gates.length, 1, `3号门应该合并成 1 条，实际 ${gates.length} 条`);
  const g = gates[0];
  assert.strictEqual(g.faction, 'shared');
  assert.strictEqual(g.position.y, (1.59 + 3.17) / 2, '合并后高度应取中点');
  assert.ok(g.position.y < 3, '合并后高度必须落回地面（< 2nd Floor 的下限 3）');
  assert.deepStrictEqual(g.mergedFactions.sort(), ['pmc', 'scav']);
  // 轮廓不能丢（渲染层要画门框）
  assert.ok(Array.isArray(g.outline) && g.outline.length >= 4, '合并后 outline 丢了');
});

test('其它三组重复撤离点也会合并（立交桥铁路 / 森林 UN路障 / 森林 郊区）', async () => {
  const { mergeExtractFactions } = await loadMerge();
  const cases = [
    ['5714dbc024597771384a510d', '铁路撤离点'],
    ['5704e3c2d2720bac5b8b4567', 'UN路障'],
    ['5704e3c2d2720bac5b8b4567', '郊区'],
  ];
  for (const [id, name] of cases) {
    const t = detailOf(id);
    const before = t.extracts.filter((e) => e.name === name).length;
    assert.strictEqual(before, 2, `${t.name}「${name}」应该本来是 2 条，数据变了`);
    const after = mergeExtractFactions(t.extracts).filter((e) => e.name === name);
    assert.strictEqual(after.length, 1, `${t.name}「${name}」没合并`);
    assert.strictEqual(after[0].faction, 'shared');
  }
});

test('id 不同但同名同坐标的也要合并（用户反馈「部分撤离点会显示两边」）', async () => {
  const { mergeExtractFactions } = await loadMerge();
  // 上游把这两个出口拆成了两条：id 完全不同、坐标一模一样、名字一样、阵营互补。
  // 只按 id 配对会漏掉它们 -> 同一扇门画出一绿一橙两个标记。
  const cases = [
    ['5704e4dad2720bb55b8b4567', '通往海岸线的路'], // 灯塔
    ['5704e554d2720bac5b8b456e', '通往海关的路'],   // 海岸线
  ];
  for (const [id, name] of cases) {
    const t = detailOf(id);
    const raw = t.extracts.filter((e) => e.name === name);
    assert.strictEqual(raw.length, 2, `${t.name}「${name}」应该本来是 2 条，数据变了`);
    assert.notStrictEqual(raw[0].id, raw[1].id, '这两条的 id 应该不同（正是本次要修的情形）');
    const after = mergeExtractFactions(t.extracts).filter((e) => e.name === name);
    assert.strictEqual(after.length, 1, `${t.name}「${name}」没合并，地图上会显示两个`);
    assert.strictEqual(after[0].faction, 'shared');
  }
});

test('不相干的点不会被误合：id 不同 / 距离太远 / 同阵营', async () => {
  const { mergeExtractFactions } = await loadMerge();
  const base = { name: 'A', faction: 'pmc', position: { x: 0, y: 0, z: 0 } };
  // id 不同、名字也不同 -> 两扇真的不同的门
  let out = mergeExtractFactions([{ ...base, id: 'x' }, { ...base, id: 'y', name: 'B', faction: 'scav', position: { x: 1, y: 0, z: 0 } }]);
  assert.strictEqual(out.length, 2);
  // id 相同但离得远（100m）
  out = mergeExtractFactions([{ ...base, id: 'x' }, { ...base, id: 'x', faction: 'scav', position: { x: 100, y: 0, z: 0 } }]);
  assert.strictEqual(out.length, 2);
  // 同阵营两条（上游数据异常）：不合并，别把两个真门吃成一个
  out = mergeExtractFactions([{ ...base, id: 'x' }, { ...base, id: 'x', faction: 'pmc', position: { x: 1, y: 0, z: 0 } }]);
  assert.strictEqual(out.length, 2);
});

test('渲染层真的用了合并函数（不是写了没用）', () => {
  const src = fs.readFileSync(path.join(ROOT, 'renderer/common/map-view.js'), 'utf-8');
  assert.match(src, /import \{ mergeExtractFactions \} from '\.\/extract-merge\.js'/, '没引入合并函数');
  assert.match(src, /for \(const e of mergeExtractFactions\(detail\.extracts \|\| \[\]\)\)/, '建标记时没走合并');
});
