'use strict';

/**
 * 任务侧边栏：数据完整性 + 坐标投影 + 搜索/分组纯逻辑。
 *
 * 重点回归：
 *  1) data/quests-dump.json 里所有区域/刷新点的地图 id 都必须是我们有底图的图（否则画不出来）
 *  2) 用 src/projection.js 把区域中心投到地图像素范围里，命中率必须 >= 99%
 *     （这条曾经一次性验证了"tarkov.dev 坐标 ≈ 我们底图坐标"这个前提）
 *  3) 中文搜索 / 按商人分组 / 本图过滤 的语义
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const { makeProjection, mapPixelBounds } = require('../src/projection.js');

const ROOT = path.join(__dirname, '..');
const quests = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'quests-dump.json'), 'utf8'));
const mapsDump = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'maps-dump.json'), 'utf8'));
const byMapId = new Map();
for (const m of mapsDump.maps) if (m.detail && m.detail.id) byMapId.set(m.detail.id, m.detail);

const tradersById = new Map(quests.traders.map((t) => [t.id, t]));

test('任务数据：规模与中文化覆盖率', () => {
  assert.ok(quests.tasks.length > 400, `任务数偏少: ${quests.tasks.length}`);
  assert.ok(quests.traders.length >= 10, `商人偏少: ${quests.traders.length}`);

  const named = quests.tasks.filter((t) => t.name && !/^[0-9a-f]{24}/.test(t.name)).length;
  assert.ok(named / quests.tasks.length > 0.99, `中文任务名覆盖率只有 ${(named / quests.tasks.length * 100).toFixed(1)}%`);

  let objTotal = 0;
  let objNamed = 0;
  for (const t of quests.tasks) {
    for (const o of t.objectives || []) {
      objTotal++;
      if (o.text) objNamed++;
    }
  }
  assert.ok(objNamed / objTotal > 0.99, `目标描述覆盖率只有 ${(objNamed / objTotal * 100).toFixed(1)}%`);

  // 每个任务都要能归到商人 + 阶段
  for (const t of quests.tasks) {
    assert.ok(Number.isInteger(t.stage) && t.stage >= 0, `stage 非法: ${t.name}`);
    assert.ok(t.trader, `缺商人: ${t.name}`);
  }
});

test('商人中文名：灯塔商人 / 俄商（用户指定的两个改名），且旧名清干净', () => {
  // 用户原话（2026-11-11）："灯塔守望者，改成灯塔商人，如果是lv0，则不标"、"普拉波 -> 俄商"。
  // 名字在 tools/fetch-quests.js / fetch-economy.js 的商人名表里定，两份 dump 都要跟上
  // （任务栏读 quests-dump，资料库读 economy-dump，漏一份就会出现"一处新名一处旧名"）。
  const want = { lightkeeper: '灯塔商人', prapor: '俄商' };
  for (const [slug, name] of Object.entries(want)) {
    const t = quests.traders.find((x) => x.slug === slug);
    assert.ok(t, `quests-dump 里找不到 ${slug}`);
    assert.strictEqual(t.name, name, `${slug} 在 quests-dump 里叫「${t.name}」`);
  }
  assert.ok(!quests.traders.some((t) => /灯塔守望者|普拉波/.test(t.name)), 'quests-dump 里还有旧商人名');

  const econ = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'economy-dump.json'), 'utf8'));
  const econNames = Object.values(econ.traders || {}).map((t) => t.name);
  assert.ok(econNames.includes('灯塔商人'), 'economy-dump 里灯塔商人没改名');
  assert.ok(econNames.includes('俄商'), 'economy-dump 里俄商没改名');
  assert.ok(!econNames.some((n) => /灯塔守望者|普拉波/.test(n)), 'economy-dump 里还有旧商人名');

  // 灯塔商人确实存在 level = 0 的任务 —— 渲染层"不标 Lv0"那条分支才有数据可走
  const lk = quests.traders.find((t) => t.slug === 'lightkeeper');
  const his = quests.tasks.filter((t) => t.trader === lk.id);
  assert.ok(his.length > 0, '灯塔商人一个任务都没有？');
  // 上游有两三个任务挂了 Lv26 / Lv35（别人的等级串过来了），所以只要求"大部分是 0"
  const zero = his.filter((t) => !(Number(t.level) > 0)).length;
  assert.ok(zero >= his.length - 3 && zero > 0,
    `灯塔商人只有 ${zero}/${his.length} 个任务是 Lv0 —— "不标 Lv0"那条分支没数据可走了`);
});

test('任务数据：区域/刷新点的地图 id 都有底图', () => {
  const bad = [];
  let zones = 0;
  let spots = 0;
  for (const t of quests.tasks) {
    for (const o of t.objectives || []) {
      for (const z of o.zones || []) {
        zones++;
        if (!quests.maps[z.map]) bad.push(`zone ${t.name} -> ${z.map}`);
      }
      for (const s of o.spots || []) {
        spots++;
        if (!quests.maps[s.map]) bad.push(`spot ${t.name} -> ${s.map}`);
      }
    }
  }
  assert.ok(zones > 500, `区域数偏少: ${zones}`);
  assert.ok(spots > 200, `刷新点数偏少: ${spots}`);
  assert.deepStrictEqual(bad.slice(0, 5), [], `有区域指向没有底图的地图: ${bad.length} 处`);
});

test('任务坐标：投影后必须落在地图像素范围内（>=99%）', () => {
  let total = 0;
  let inside = 0;
  const bad = [];
  for (const t of quests.tasks) {
    for (const o of t.objectives || []) {
      for (const z of o.zones || []) {
        const detail = byMapId.get(z.map);
        if (!detail) continue;
        total++;
        const proj = makeProjection(detail);
        const b = mapPixelBounds(detail, proj);
        const p = proj.project(z.x, z.z);
        const padX = b.width * 0.02;
        const padY = b.height * 0.02;
        const ok = p.x >= b.minX - padX && p.x <= b.maxX + padX && p.y >= b.minY - padY && p.y <= b.maxY + padY;
        if (ok) inside++;
        else bad.push(`${t.name}@${detail.key} ${z.x},${z.z} -> ${p.x.toFixed(0)},${p.y.toFixed(0)} box[${b.minX.toFixed(0)},${b.minY.toFixed(0)},${b.maxX.toFixed(0)},${b.maxY.toFixed(0)}]`);
      }
    }
  }
  const ratio = inside / total;
  assert.ok(total > 500, `参与校验的区域太少: ${total}`);
  assert.ok(ratio >= 0.99, `投影命中率 ${(ratio * 100).toFixed(1)}% 过低，前几例: ${bad.slice(0, 3).join(' | ')}`);
});

test('任务区域：轮廓点都成对且能闭合', () => {
  let polys = 0;
  for (const t of quests.tasks) {
    for (const o of t.objectives || []) {
      for (const z of o.zones || []) {
        assert.ok(Number.isFinite(z.x) && Number.isFinite(z.z), `区域坐标非法: ${t.name}`);
        if (!z.outline) continue;
        polys++;
        assert.ok(z.outline.length >= 3, `轮廓点太少: ${t.name}`);
        for (const pt of z.outline) {
          assert.ok(Array.isArray(pt) && pt.length === 2 && pt.every(Number.isFinite), `轮廓点非法: ${t.name}`);
        }
      }
    }
  }
  assert.ok(polys > 100, `带轮廓的区域太少: ${polys}`);
});

test('搜索：中文子串 / 多词 AND / 商人名 / 空查询', async () => {
  const { matchesQuery, filterTasks } = await import('../renderer/common/quest-filter.js');
  const sample = quests.tasks.find((t) => t.name.includes('新手上路')) || quests.tasks[0];
  const trader = tradersById.get(sample.trader);

  assert.strictEqual(matchesQuery(sample, '', trader), true, '空查询应全部命中');
  assert.strictEqual(matchesQuery(sample, sample.name.slice(0, 2), trader), true, '中文子串应命中');
  assert.strictEqual(matchesQuery(sample, '不存在的任务名xyz', trader), false);
  assert.strictEqual(matchesQuery(sample, trader.name, trader), true, '商人中文名应命中');

  // 多词 AND：一个词命中名称、另一个命中目标文字
  const target = quests.tasks.find((t) => t.objectives.some((o) => o.text && o.text.length > 4));
  const word = target.objectives.find((o) => o.text).text.slice(0, 2);
  const res = filterTasks([target], tradersById, { query: `${target.name.slice(0, 2)} ${word}`, mapOnly: false, locationOnly: false });
  assert.strictEqual(res.length, 1, '多词 AND 应按预期命中');
  const res2 = filterTasks([target], tradersById, { query: `${target.name.slice(0, 2)} zzzz`, mapOnly: false, locationOnly: false });
  assert.strictEqual(res2.length, 0, '有一个词不命中就不该出现');
});

test('不再有「起始/中期」这类阶段分档（用户要求去掉）', async () => {
  const mod = await import('../renderer/common/quest-filter.js');
  assert.strictEqual(mod.stageBucket, undefined, 'stageBucket 应该已经删掉');
  assert.strictEqual(mod.STAGE_BUCKETS, undefined, 'STAGE_BUCKETS 应该已经删掉');
  // 源码里也不能再残留这几个档位（注释里提历史可以，但不能有真正的档位定义/文案）
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'common', 'quest-filter.js'), 'utf-8');
  assert.ok(!/label:\s*['"](起始|前期|中期|后期|终局)['"]/.test(src), 'quest-filter.js 里还有阶段档位定义');
});

test('分组：只按商人分组，组内任务平铺且按等级/名称有序', async () => {
  const { groupTasks } = await import('../renderer/common/quest-filter.js');
  const groups = groupTasks(quests.tasks, tradersById);
  assert.ok(groups.length >= 10, `商人群组偏少: ${groups.length}`);
  const sum = groups.reduce((n, g) => n + g.count, 0);
  assert.strictEqual(sum, quests.tasks.length, '分组不能丢任务');

  for (const g of groups) {
    assert.ok(g.trader.name, '商人必须有名字');
    assert.strictEqual(g.stages, undefined, '不应该再有阶段小节');
    assert.strictEqual(g.tasks.length, g.count, '任务应该直接挂在商人下');
    for (let i = 1; i < g.tasks.length; i++) {
      const a = g.tasks[i - 1];
      const b = g.tasks[i];
      assert.ok((a.level || 0) <= (b.level || 0), `组内应按等级升序：${a.name}(${a.level}) 在 ${b.name}(${b.level}) 前`);
    }
  }
});

test('筛选：本图 / 只看有地点 / 击杀区默认不算地点', async () => {
  const { filterTasks, taskHasLocation } = await import('../renderer/common/quest-filter.js');
  const mapId = '56f40101d2720b2a4d8b45d6'; // customs

  const onMap = filterTasks(quests.tasks, tradersById, { mapId, mapOnly: true, locationOnly: false });
  assert.ok(onMap.length > 20, `海关任务偏少: ${onMap.length}`);
  for (const t of onMap) assert.ok(t.maps.includes(mapId), `${t.name} 不该出现在海关`);

  const located = filterTasks(quests.tasks, tradersById, { mapId, mapOnly: true, locationOnly: true });
  assert.ok(located.length > 5 && located.length <= onMap.length);
  for (const t of located) assert.ok(taskHasLocation(t, mapId, { showKill: false }), `${t.name} 没有可画地点`);

  // 只看击杀区的任务：默认被排除，打开 showKill 后应重新出现
  const killOnly = quests.tasks.find(
    (t) => t.maps.includes(mapId) && t.objectives.every((o) => o.type === 'shoot'),
  );
  if (killOnly) {
    const off = filterTasks([killOnly], tradersById, { mapId, mapOnly: true, locationOnly: true, showKill: false });
    const on = filterTasks([killOnly], tradersById, { mapId, mapOnly: true, locationOnly: true, showKill: true });
    assert.strictEqual(off.length, 0, `纯击杀任务默认不该算"有地点": ${killOnly.name}`);
    if (killOnly.objectives.some((o) => (o.zones || []).length)) {
      assert.strictEqual(on.length, 1, `打开击杀区后应出现: ${killOnly.name}`);
    }
  }
});

test('筛选：已勾选 / 商人 / 等级上限', async () => {
  const { filterTasks } = await import('../renderer/common/quest-filter.js');
  const a = quests.tasks[0];
  const b = quests.tasks.find((t) => t.trader !== a.trader);

  const checked = new Set([a.id]);
  const only = filterTasks(quests.tasks, tradersById, { checkedOnly: true, checked, mapOnly: false, locationOnly: false });
  assert.deepStrictEqual(only.map((t) => t.id), [a.id]);

  const byTrader = filterTasks(quests.tasks, tradersById, { traderId: b.trader, mapOnly: false, locationOnly: false });
  assert.ok(byTrader.length > 0);
  for (const t of byTrader) assert.strictEqual(t.trader, b.trader);

  const lowLevel = filterTasks(quests.tasks, tradersById, { levelMax: 10, mapOnly: false, locationOnly: false });
  for (const t of lowLevel) assert.ok((t.level || 0) <= 10);
  assert.ok(lowLevel.length < quests.tasks.length);
});

test('筛选：「已完成」是"只看"清单，不是把已完成混进正常列表', async () => {
  const { filterTasks } = await import('../renderer/common/quest-filter.js');
  const base = { mapOnly: false, locationOnly: false };
  const a = quests.tasks[0];
  const b = quests.tasks[1];
  const doneIds = new Set([a.id, b.id]);

  // 默认：done 里的不出现（用户要求"勾了完成的任务，任务栏中应该隐藏"）
  const hidden = filterTasks(quests.tasks, tradersById, { ...base, doneIds });
  assert.ok(!hidden.some((t) => t.id === a.id), '已完成的任务没被隐藏');
  assert.strictEqual(hidden.length, quests.tasks.length - 2);

  // 打开筛选：**只剩**已完成的那些（用户明确纠正过：不要并集）
  const shown = filterTasks(quests.tasks, tradersById, { ...base, doneIds, showDone: true });
  assert.strictEqual(shown.length, 2, '打开「已完成」应该是"只看已完成"，不能把没完成的也带进来');
  assert.deepStrictEqual(shown.map((t) => t.id).sort(), [a.id, b.id].sort());
  assert.ok(!shown.some((t) => t.id !== a.id && t.id !== b.id), '正常任务不该出现在「已完成」清单里');

  // 一个都没标完成 / 没传 doneIds：不能误伤
  assert.strictEqual(filterTasks(quests.tasks, tradersById, { ...base, doneIds: new Set() }).length, quests.tasks.length);
  assert.strictEqual(filterTasks(quests.tasks, tradersById, base).length, quests.tasks.length);
  // 跟其它筛选叠加时也要生效（商人筛选 + 已完成：只剩该商人里已完成的那些）
  const other = quests.tasks.find((t) => t.trader !== a.trader);
  const both = filterTasks(quests.tasks, tradersById, { ...base, doneIds: new Set([other.id]), traderId: other.trader, showDone: true });
  assert.deepStrictEqual(both.map((t) => t.id), [other.id], '已完成 + 商人筛选没叠加');
});

test('筛选：「不想做\/失败」也是"只看"清单，且和已完成互不干扰', async () => {
  const { filterTasks } = await import('../renderer/common/quest-filter.js');
  const base = { mapOnly: false, locationOnly: false };
  const a = quests.tasks[0];
  const b = quests.tasks[1];
  const ignoredIds = new Set([a.id]);

  // 默认隐藏
  const hidden = filterTasks(quests.tasks, tradersById, { ...base, ignoredIds });
  assert.ok(!hidden.some((t) => t.id === a.id), '标了「不想做\/失败」的任务没被隐藏');
  assert.strictEqual(hidden.length, quests.tasks.length - 1);

  // 打开筛选：**只剩**不想做\/失败的那些（那是撤销的入口）
  const shown = filterTasks(quests.tasks, tradersById, { ...base, ignoredIds, showIgnored: true });
  assert.deepStrictEqual(shown.map((t) => t.id), [a.id], '打开「不想做\/失败」应该是"只看不想做\/失败"');

  // 没标过 / 没传：不能误伤
  assert.strictEqual(filterTasks(quests.tasks, tradersById, { ...base, ignoredIds: new Set() }).length, quests.tasks.length);
  assert.strictEqual(filterTasks(quests.tasks, tradersById, base).length, quests.tasks.length);

  // 两套语义独立：done 和 ignored 是不同集合，开其中一个的筛选不会把另一个放出来
  const doneIds = new Set([b.id]);
  const onlyIgnoredShown = filterTasks(quests.tasks, tradersById, { ...base, doneIds, ignoredIds, showIgnored: true });
  assert.ok(!onlyIgnoredShown.some((t) => t.id === b.id), '打开「不想做\/失败」筛选把已完成的任务也放出来了');
  assert.ok(!onlyIgnoredShown.some((t) => t.id !== a.id), '「不想做\/失败」清单里混进了普通任务');
  const onlyDoneShown = filterTasks(quests.tasks, tradersById, { ...base, doneIds, ignoredIds, showDone: true });
  assert.ok(!onlyDoneShown.some((t) => t.id === a.id), '打开「已完成」筛选把「不想做\/失败」的任务也放出来了');
  assert.ok(!onlyDoneShown.some((t) => t.id !== b.id), '「已完成」清单里混进了普通任务');

  // 两个都开 = 两类都出现（其余仍然隐掉）
  const bothShown = filterTasks(quests.tasks, tradersById, { ...base, doneIds, ignoredIds, showDone: true, showIgnored: true });
  assert.deepStrictEqual(bothShown.map((t) => t.id).sort(), [a.id, b.id].sort(), '两个都开时应该是这两类的并集');
});

test('任务物品/钥匙：中文名可离线解析', () => {
  assert.ok(quests.items && Object.keys(quests.items).length > 1000, `物品名字典太小: ${Object.keys(quests.items || {}).length}`);
  // 任务真正引用到的 id 里，绝大多数要有中文名（少数是任务专用占位物品）
  const refs = new Set();
  for (const t of quests.tasks) {
    for (const o of t.objectives || []) {
      if (o.item) refs.add(o.item);
      for (const i of o.itemIds || []) refs.add(i);
      for (const grp of o.requiredKeys || []) for (const k of grp || []) refs.add(k);
    }
  }
  const named = [...refs].filter((id) => quests.items[id]).length;
  assert.ok(refs.size > 500, `引用物品偏少: ${refs.size}`);
  // 约 13% 是 tarkov.dev 物品表里没有的任务专用物品（详情卡会显示"未收录物品(短id)"）
  assert.ok(named / refs.size > 0.85, `物品名覆盖率只有 ${((named / refs.size) * 100).toFixed(1)}%`);

  // 钥匙要能解析成中文（详情卡直接显示这个）
  const withKey = quests.tasks.find((t) => (t.objectives || []).some((o) => (o.requiredKeys || []).length));
  assert.ok(withKey, '没有找到带钥匙要求的任务');
  const keyId = withKey.objectives.find((o) => (o.requiredKeys || []).length).requiredKeys[0][0];
  assert.ok(quests.items[keyId], `钥匙 ${keyId} 没有中文名`);
  assert.ok(/[\u4e00-\u9fa5]/.test(quests.items[keyId]), `钥匙名不是中文: ${quests.items[keyId]}`);
});

test('详情卡：目标里引用的物品/钥匙都能查到名字或退化成 id', async () => {
  const { taskLocation } = await import('../renderer/common/quest-filter.js');
  const mapId = '56f40101d2720b2a4d8b45d6';
  // 找一个"在本图有区域、且目标带钥匙或物品"的任务，模拟详情卡取数
  const task = quests.tasks.find((t) =>
    t.objectives.some((o) => (o.requiredKeys || []).length && (o.zones || []).some((z) => z.map === mapId)),
  ) || quests.tasks.find((t) => (t.objectives || []).some((o) => o.item));
  assert.ok(task, '没有带钥匙/物品的目标');
  const loc = taskLocation(task, mapId, { showKill: true });
  const obj = task.objectives.find((o) => (o.requiredKeys || []).length) || task.objectives[0];
  const names = [];
  if (obj.item) names.push(quests.items[obj.item] || obj.item);
  for (const grp of obj.requiredKeys || []) for (const k of grp || []) names.push(quests.items[k] || k);
  for (const n of names) assert.ok(n && typeof n === 'string', '物品名解析失败');
  assert.ok(loc.zones.length >= 0);
});

test('摘要：有地点显示地点数，无地点提示仅文字', async () => {
  const { taskSummary } = await import('../renderer/common/quest-filter.js');
  const mapId = '56f40101d2720b2a4d8b45d6';
  const withZones = quests.tasks.find((t) => t.objectives.some((o) => (o.zones || []).some((z) => z.map === mapId)));
  if (withZones) {
    const s = taskSummary(withZones, mapId, quests.maps);
    assert.ok(/地点/.test(s), `摘要应提到地点: ${s}`);
  }
  const noLoc = quests.tasks.find((t) => t.objectives.length && t.objectives.every((o) => !(o.zones || []).length && !(o.spots || []).length));
  if (noLoc) {
    const s = taskSummary(noLoc, mapId, quests.maps);
    assert.ok(/无地点/.test(s), `摘要应提示没有地点: ${s}`);
  }
});

// 真实反馈：勾了"铁鸟坠落"（位置在森林），但当时地图停在灯塔 -> 地图上什么都没出现，
// 用户以为功能坏了。所以要能算出"这个任务的位置在哪些图"，界面才能明确提示并给出切图按钮。
test('位置在别的图：能算出任务的可画地图，且本图无位置时能指路', async () => {
  const { locationsByMap, otherMapsWithLocation, taskLocation } = await import('../renderer/common/quest-filter.js');
  const woods = '5704e3c2d2720bac5b8b4567';
  const lighthouse = '5704e554d2720bac5b8b456e';

  const t = quests.tasks.find((x) => x.id === '5b4794cb86f774598100d5d4');
  assert.ok(t, '数据集里应该有"铁鸟坠落"');
  const byMap = locationsByMap(t);
  assert.deepStrictEqual(byMap.map((m) => m.mapId), [woods], '它的位置只在森林');
  assert.strictEqual(byMap[0].spots, 2, '铁鸟坠落有 2 个刷新点');

  // 在灯塔看：本图没位置、别图有 -> otherMapsWithLocation 必须指出森林
  assert.strictEqual(taskLocation(t, lighthouse, { showKill: true }).spots.length, 0);
  assert.deepStrictEqual(otherMapsWithLocation(t, lighthouse, { showKill: true }).map((m) => m.mapId), [woods]);

  // 在森林看：本图就有 -> 没有"别的图"
  assert.strictEqual(taskLocation(t, woods, { showKill: true }).spots.length, 2);
  assert.strictEqual(otherMapsWithLocation(t, woods, { showKill: true }).length, 0);

  // 击杀类目标计入与否跟着"击杀区"开关走
  const killTask = quests.tasks.find((x) => x.objectives.some((o) => o.type === 'shoot' && (o.zones || []).length));
  assert.ok(killTask, '应该存在带区域的击杀任务');
  const off = locationsByMap(killTask, { showKill: false }).reduce((n, m) => n + m.zones, 0);
  const on = locationsByMap(killTask, { showKill: true }).reduce((n, m) => n + m.zones, 0);
  assert.ok(on > off, '打开"击杀区"后能画的区域应该变多');

  // 数据集里"有坐标的任务"占比很低，这是公开数据的客观情况，界面必须靠提示解释
  const withLoc = quests.tasks.filter((x) => locationsByMap(x, { showKill: true }).length).length;
  assert.ok(withLoc / quests.tasks.length > 0.3, `有坐标的任务太少: ${withLoc}/${quests.tasks.length}`);
  assert.ok(withLoc / quests.tasks.length < 0.8, `有坐标的任务异常地多: ${withLoc}/${quests.tasks.length}`);
});

test('「商人分组」是开关：默认开、排在击杀区右边、状态会存盘', () => {
  const html = fs.readFileSync(path.join(ROOT, 'renderer', 'map.html'), 'utf-8');
  const killAt = html.indexOf('id="qc-kill"');
  const groupAt = html.indexOf('id="qc-group"');
  assert.ok(killAt > 0, '找不到「击杀区」筛选按钮');
  assert.ok(groupAt > killAt, '「商人分组」必须排在「击杀区」右边');
  // 2026-11-15：用户又把「击杀区」挪到了「有地点」后面，两者之间现在必然夹着
  // 已勾/队友勾/已完成这一排 —— 所以只保留"商人分组在它右边"，不再要求紧挨。
  assert.match(html, /id="qc-group"[^>]*>商人分组</, '按钮文案应该是「商人分组」');
  assert.match(html, /class="chip active" id="qc-group"/, '默认应该是开启（active）');

  const js = fs.readFileSync(path.join(ROOT, 'renderer', 'map.js'), 'utf-8');
  assert.match(js, /groupByTrader:\s*true/, '默认值应为开');
  assert.match(js, /chip\('#qc-group', 'groupByTrader'\)/, 'chip 没接到 groupByTrader');
  assert.match(js, /groupByTrader:\s*quest\.ui\.groupByTrader !== false/, '开关状态没存进配置');
  // 关掉分组时要走平铺分支，并且行上补商人名（否则看不出任务是谁给的）
  assert.match(js, /quest\.ui\.groupByTrader === false/, '没有平铺分支');
  assert.match(js, /questRow\(t, mapId, \{ showTrader: true \}\)/, '平铺时行上没补商人名');
  assert.match(js, /qbadge trader/, '缺少商人角标样式类');
});

test('地图下拉：每张地图后面跟"已勾选任务数"', async () => {
  const { checkedCountByMap, locationsByMap } = await import('../renderer/common/quest-filter.js');
  // 空勾选：一个数都不该有
  assert.strictEqual(checkedCountByMap(quests.tasks, [], {}).size, 0);

  // 挑一个在单张图上有多个区域的任务：同一张图只能算 1 个
  const multi = quests.tasks.find((t) => {
    const locs = locationsByMap(t, { showKill: true });
    return locs.length === 1 && locs[0].zones + locs[0].spots > 1;
  });
  assert.ok(multi, '应该有"单图多区域"的任务');
  const one = checkedCountByMap(quests.tasks, [multi.id], { showKill: true });
  assert.deepStrictEqual([...one.values()], [1], '一个任务在同一张图上有多个区域也只算 1');

  // 多张图的任务：每张图各算 1
  const spread = quests.tasks.find((t) => locationsByMap(t, { showKill: true }).length >= 2);
  assert.ok(spread, '应该有多图任务');
  const n = locationsByMap(spread, { showKill: true }).length;
  const many = checkedCountByMap(quests.tasks, [spread.id], { showKill: true });
  assert.strictEqual(many.size, n, '有位置的每张图都要出现一次');
  assert.ok([...many.values()].every((v) => v === 1));

  // 两个任务落在同一张图：数量累加
  const byMap = new Map();
  for (const t of quests.tasks) {
    const locs = locationsByMap(t, { showKill: true });
    if (locs.length === 1) byMap.set(locs[0].mapId, [...(byMap.get(locs[0].mapId) || []), t]);
  }
  const pair = [...byMap.values()].find((a) => a.length >= 2);
  assert.ok(pair, '同一张图上应该能找到两个任务');
  const two = checkedCountByMap(quests.tasks, [pair[0].id, pair[1].id], { showKill: true });
  assert.strictEqual(two.get(locationsByMap(pair[0], { showKill: true })[0].mapId), 2);

  // 不存在的 id 直接忽略
  assert.strictEqual(checkedCountByMap(quests.tasks, ['nope'], {}).size, 0);
});

test('地图下拉的渲染：名字后面拼数量、只在勾选变化时重建', () => {
  const js = fs.readFileSync(path.join(ROOT, 'renderer', 'map.js'), 'utf-8');
  assert.match(js, /function renderMapSelect\(/, '没有 renderMapSelect');
  assert.match(js, /const tail = n \? `（\$\{n\}）` : ''/, '数量没有拼在地图名后面');
  assert.match(js, /if \(sel\.dataset\.sig === html\) return/, '内容没变也重建会把展开的下拉框关掉');
  // 勾选/筛选变化后要跟着刷新。锚点别用 `const drawn = syncQuestLayer();`：
  // refreshQuests 现在分了 listOnly 分支，那行已经不在函数开头了（见下面的断言）
  const fnStart = js.indexOf('function refreshQuests(');
  assert.ok(fnStart >= 0, '没有 refreshQuests');
  const refresh = js.slice(fnStart, js.indexOf('if (autoOpen', fnStart));
  assert.match(refresh, /renderMapSelect\(\)/, 'refreshQuests 里没刷新地图下拉');
  // 搜索只改列表：必须走 listOnly 短路，否则每敲一个字都重算一遍 559 个任务的几何
  assert.match(refresh, /if \(listOnly && quest\.lastDrawn != null\)/, '搜索没走 listOnly 短路，会白跑 syncQuestLayer');
  assert.match(refresh, /drawn = quest\.lastDrawn;/, 'listOnly 分支没复用上次的地图结果');
});

test('任务栏头部：按钮文案短、不换行、× 固定在面板里（用户说 X 跑出去了）', () => {
  const html = fs.readFileSync(path.join(ROOT, 'renderer', 'map.html'), 'utf-8');
  const css = fs.readFileSync(path.join(ROOT, 'renderer', 'map.css'), 'utf-8');
  const head = html.slice(html.indexOf('quest-head-actions'), html.indexOf('quest-tools'));
  // 文案：每个按钮最多 5 个字（面板只有 310px，五个按钮挤不下长文案）
  // 「截图添任务」就是 5 个字 —— 用户要求的是去掉"加"，不是去掉"添加"
  const labels = [...head.matchAll(/<button id="([a-z-]+)"[^>]*>([^<]+)<\/button>/g)]
    .map((m) => [m[1], m[2].trim()]);
  assert.ok(labels.length >= 5, `头部按钮数不对（${labels.length}）`);
  for (const [id, text] of labels) {
    assert.ok(text.length <= 5, `${id} 的文案「${text}」太长（≤5 个字）`);
  }
  // 样式：不换行 + 溢出裁掉 + 按钮不参与收缩 + × 固定 18px
  assert.match(css, /\.quest-head \{[^}]*flex-wrap: nowrap/, '头部没锁成单行（一换行 × 就被挤出去）');
  assert.match(css, /\.quest-head \{[^}]*overflow: hidden/, '头部没裁溢出');
  assert.match(css, /\.quest-head-actions \{[^}]*flex: none/, '按钮组会被压缩');
  assert.match(css, /#quest-close \{[^}]*width: 18px/, '× 没有固定尺寸');
});

test('「已完成」筛选：chip 在、默认关、状态存盘、任务行上有角标', () => {
  const html = fs.readFileSync(path.join(ROOT, 'renderer', 'map.html'), 'utf-8');
  const js = fs.readFileSync(path.join(ROOT, 'renderer', 'map.js'), 'utf-8');
  const css = fs.readFileSync(path.join(ROOT, 'renderer', 'map.css'), 'utf-8');
  const main = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf-8');

  assert.match(html, /id="qc-done"[^>]*>已完成</, '筛选区没有「已完成」chip');
  assert.match(js, /chip\('#qc-done', 'showDone'\)/, 'chip 没接到 showDone');
  assert.match(js, /showDone: false,/, 'QUEST_UI_DEFAULT 里没有 showDone（默认应该是关 = 隐藏）');
  assert.match(js, /showDone: Boolean\(quest\.ui\.showDone\)/, 'saveQuestCfg 没保存 showDone');
  assert.match(main, /showDone: false,/, 'main.js 默认配置里没有 showDone');
  // 过滤要真的把 done 传进去
  assert.match(js, /doneIds: questLine\.done/, 'filterTasks 没拿到已完成集合');
  assert.match(js, /showDone: Boolean\(quest\.ui\.showDone\)/, 'filterTasks 没拿到 showDone');
  // 行上要能看出"这行为什么是已完成"
  assert.match(js, /qbadge done/, '任务行没有「已完成」角标');
  assert.match(css, /\.qbadge\.done \{/, '缺少 .qbadge.done 样式');
  // 列表空但只是被筛掉时，要给出解释（否则以为任务数据丢了）
  assert.match(js, /hiddenDoneCount/, '空列表时没有提示"被已完成隐藏了"');
});

test('任务筛选持久化：saveQuestCfg 必须带 filtersRev，否则每次启动都会被迁移重置', () => {
  const js = fs.readFileSync(path.join(ROOT, 'renderer', 'map.js'), 'utf-8');
  const save = js.slice(js.indexOf('function saveQuestCfg'), js.indexOf('function currentMapId'));
  assert.match(save, /filtersRev:\s*2/, 'saveQuestCfg 没保存 filtersRev');
  assert.match(save, /mapOnly:\s*quest\.ui\.mapOnly/, 'saveQuestCfg 没保存 mapOnly');
  assert.match(save, /locationOnly:\s*quest\.ui\.locationOnly/, 'saveQuestCfg 没保存 locationOnly');
  assert.match(save, /checkedOnly:\s*Boolean\(quest\.ui\.checkedOnly\)/, 'saveQuestCfg 没保存 checkedOnly');
  const main = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf-8');
  const load = main.slice(main.indexOf('settings = loadSettings()'), main.indexOf('settings = loadSettings()') + 600);
  assert.match(load, /saveSettings\(\)/, 'loadSettings 的迁移结果没有立刻落盘');
});

test('「不想做\/失败」：明细左下角有按钮、筛选里有 chip、状态存盘、行上不挂角标', () => {
  const html = fs.readFileSync(path.join(ROOT, 'renderer', 'map.html'), 'utf-8');
  const js = fs.readFileSync(path.join(ROOT, 'renderer', 'map.js'), 'utf-8');
  const css = fs.readFileSync(path.join(ROOT, 'renderer', 'map.css'), 'utf-8');
  const main = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf-8');

  // 筛选：chip + 默认关 + 存盘 + 传给 filterTasks
  assert.match(html, /id="qc-ignored"[^>]*>不想做\/失败</, '筛选区没有「不想做\/失败」chip');
  assert.match(js, /chip\('#qc-ignored', 'showIgnored'\)/, 'chip 没接到 showIgnored');
  assert.match(js, /showIgnored: false,/, 'QUEST_UI_DEFAULT 里没有 showIgnored（默认应该是关 = 隐藏）');
  assert.match(js, /showIgnored: Boolean\(quest\.ui\.showIgnored\)/, 'saveQuestCfg 没保存 showIgnored');
  assert.match(js, /ignoredIds: questLine\.ignored/, 'filterTasks 没拿到「不想做\/失败」集合');
  // 「不想做\/失败」按模式分开存（quests.byMode[模式].ignored），三个模式各一份
  assert.match(main, /byMode: \{[\s\S]{0,400}?ignored: \[\]/, 'main.js 默认配置里没有 quests.byMode[*].ignored');
  assert.match(main, /showIgnored: false,/, 'main.js 默认配置里没有 showIgnored');

  // 按钮：在展开明细里，且必须靠左（用户指定"左下角"）
  const detail = js.slice(js.indexOf('function questDetail'), js.indexOf('function flashQuestStat'));
  assert.match(detail, /quest-detail-actions/, '展开明细里没有操作区');
  assert.match(detail, /quest-ignore-btn/, '展开明细里没有「不想做\/失败」按钮');
  assert.match(detail, /qlSetTaskIgnored\(task\.id/, '按钮没走 qlSetTaskIgnored');
  assert.match(css, /\.quest-detail-actions \{[^}]*justify-content: flex-start/,
    '操作区不是左对齐（用户要的是左下角）');
  assert.match(css, /\.quest-ignore-btn \{/, '缺少 .quest-ignore-btn 样式');

  // 状态：单独一个集合，别和 done 混在一起（并且按模式分开存）
  assert.match(js, /ignored: new Set\(\)/, 'questLine 上没有 ignored 集合');
  assert.match(js, /questLine\.ignored = p\.ignored/, 'applyQuestProgress 没把「不想做\/失败」换到当前模式那一份');
  const progress = fs.readFileSync(path.join(ROOT, 'renderer', 'common', 'quest-progress.js'), 'utf-8');
  assert.match(progress, /ignored: arr\(p\.ignored\)/, '存盘时没写 ignored');
  // 用户要求：任务行上**不再**挂「不想做\/失败」角标。
  // 现在标「不想做\/失败」会连带把后置任务一起标上，一屏几十个角标纯属噪音；
  // 这类任务只在「不想做\/失败」筛选打开时才出现，那一整份清单本身就是提示。
  assert.ok(!js.includes('qbadge ignored'), '任务行上还挂着「不想做\/失败」角标');
  assert.ok(!css.includes('.qbadge.ignored'), '还留着 .qbadge.ignored 样式');
});
