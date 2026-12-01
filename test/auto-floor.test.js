'use strict';

/**
 * 自动切换楼层（`pickFloorLayer`）。
 *
 * 这个功能一直是"只能开游戏肉眼验"的状态：算法藏在 `MapView#resolveFloorLayer()`
 * 里，私有方法 + 要 DOM，单测碰不到。2026-11-16 用户要求"测试一下自动切换楼层"，
 * 顺手把它抽成模块级纯函数，于是可以用**真实 maps-dump 的 extents** 直接跑。
 *
 * 语义（跟抽取前逐字一致）：
 *   1. `floor` 不是 'auto' 且非空 -> 用户手动选的层优先；
 *   2. 否则按 layers 顺序找第一个「高度在 ext.height 区间内」且「平面在 ext.bounds 矩形内」的层；
 *   3. 都不匹配 -> baseLayer（地面层）。
 *
 * 高度区间是**开区间端点的闭区间**（`y < lo || y > hi` 才算不匹配），所以端点值算命中。
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const load = () => import('../renderer/common/map-view.js');

const dump = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'maps-dump.json'), 'utf-8'));

/** 取某张图的 detail（找不到直接炸，别在空对象上"通过"） */
function detailOf(key) {
  const hit = dump.maps.find((m) => m.detail && m.detail.key === key);
  assert.ok(hit, `maps-dump 里找不到 ${key}`);
  return hit.detail;
}

/** 跟 MapView 构造函数里那份映射保持一致 */
function layersOf(det) {
  return (det.layers || []).map((l) => ({
    name: l.name,
    svgLayer: l.svgLayer || l.name,
    extents: l.extents || [],
  }));
}

/** 取某个 extent 的中心点（bounds 第一个矩形的中点 + 高度区间中点） */
function centerOf(ext) {
  const [x1, z1] = ext.bounds[0][0];
  const [x2, z2] = ext.bounds[0][1];
  return {
    x: (x1 + x2) / 2,
    z: (z1 + z2) / 2,
    y: (ext.height[0] + ext.height[1]) / 2,
  };
}

test('储备站：地面/二层/三层/四层/五层/地堡都能按高度选对', async () => {
  const { pickFloorLayer } = await load();
  const det = detailOf('reserve');
  const layers = layersOf(det);
  assert.ok(layers.length >= 5, `储备站楼层数异常：${layers.length}`);

  const pick = (player) => pickFloorLayer({ floor: 'auto', baseLayer: det.svgLayer, layers, player });

  // 每个楼层取它的第一个 extent 中心，必须选回它自己
  const hits = [];
  for (const l of layers) {
    const ext = (l.extents || [])[0];
    assert.ok(ext, `${l.svgLayer} 没有 extents，没法测`);
    const c = centerOf(ext);
    assert.strictEqual(pick(c), l.svgLayer, `${l.svgLayer} 在自己的中心点没被选中（y=${c.y}）`);
    hits.push(l.svgLayer);
  }
  assert.ok(hits.includes('Bunkers'), '储备站没有 Bunkers 层，测试前提不成立');

  // 地堡层是 y ≈ -5000（上游用大负数表示地下），确认没被当成"地面"
  const bunker = layers.find((l) => l.svgLayer === 'Bunkers');
  const bc = centerOf(bunker.extents[0]);
  assert.ok(bc.y < -1000, `地堡高度应该是个大负数，实际 ${bc.y}`);
  assert.strictEqual(pick(bc), 'Bunkers');
});

test('立交桥：一层/二层按高度分开', async () => {
  const { pickFloorLayer } = await load();
  const det = detailOf('interchange');
  const layers = layersOf(det);
  const pick = (player) => pickFloorLayer({ floor: 'auto', baseLayer: det.svgLayer, layers, player });

  for (const l of layers) {
    const c = centerOf(l.extents[0]);
    assert.strictEqual(pick(c), l.svgLayer, `${l.svgLayer} 在自己的中心点没被选中（y=${c.y}）`);
  }
  // 二层高度区间是 [34,1000]，站在 y=40 应该还是二层而不是地面
  const second = layers.find((l) => l.svgLayer === 'Second_Floor');
  const sc = centerOf(second.extents[0]);
  assert.strictEqual(pick({ ...sc, y: 40 }), 'Second_Floor');
});

test('海关：地下层不会被地面高度误判', async () => {
  const { pickFloorLayer } = await load();
  const det = detailOf('customs');
  const layers = layersOf(det);
  const pick = (player) => pickFloorLayer({ floor: 'auto', baseLayer: det.svgLayer, layers, player });

  const under = layers.find((l) => l.svgLayer === 'Underground_Level');
  assert.ok(under, '海关没有 Underground_Level 层');
  const uc = centerOf(under.extents[0]);
  assert.strictEqual(pick(uc), 'Underground_Level', '地下层中心点没选中地下层');

  // 同一个平面位置、抬到**明显高于地下层上界**的高度：必须不再是地下层。
  // 注意上游给 Underground_Level 的高度区间是 [-1000, 0.5] —— y ≤ 0.5 仍算地下，
  // 那是数据定义（地下入口那一带地面高度就在 0 附近），不是算法错。
  // 所以这里用 y = 2 验证，别拿 y = 0 去测（那条会"失败"但其实是数据说了算）。
  assert.notStrictEqual(
    pick({ ...uc, y: 2 }),
    'Underground_Level',
    '抬到地面以上还显示地下层',
  );
});

test('高度对了但平面不在这层：不算命中（回退地面层）', async () => {
  const { pickFloorLayer } = await load();
  const det = detailOf('reserve');
  const layers = layersOf(det);

  // 取二层的一个 extent，把 x 挪到它的 bounds 之外很远的地方
  const second = layers.find((l) => l.svgLayer === 'Second_Floor');
  const ext = second.extents[0];
  const c = centerOf(ext);
  const [x1, z1] = ext.bounds[0][0];
  const [x2, z2] = ext.bounds[0][1];
  const farX = Math.max(x1, x2) + 10000;

  const got = pickFloorLayer({
    floor: 'auto',
    baseLayer: det.svgLayer,
    layers,
    player: { x: farX, y: c.y, z: c.z },
  });
  assert.strictEqual(got, det.svgLayer, `平面在层外却仍被判成 ${got}`);
});

test('手动选层优先于自动；没有玩家时回退地面层', async () => {
  const { pickFloorLayer } = await load();
  const det = detailOf('reserve');
  const layers = layersOf(det);
  const c = centerOf(layers[0].extents[0]);

  // 手动选层：哪怕玩家站在别的层，也用手动那个
  assert.strictEqual(
    pickFloorLayer({ floor: 'Ground_Level', baseLayer: det.svgLayer, layers, player: c }),
    'Ground_Level',
    '手动选层被自动逻辑盖掉了',
  );
  // 没有玩家（还没定位）：回退 baseLayer
  assert.strictEqual(
    pickFloorLayer({ floor: 'auto', baseLayer: det.svgLayer, layers, player: null }),
    det.svgLayer,
    '没有玩家时没回退地面层',
  );
  // floor 为空也当自动处理
  assert.strictEqual(
    pickFloorLayer({ floor: '', baseLayer: det.svgLayer, layers, player: null }),
    det.svgLayer,
    'floor 为空时行为不一致',
  );
});

test('冒烟：所有带 extents 的楼层，在自己的中心点都能被选中', async () => {
  const { pickFloorLayer } = await load();
  const bad = [];
  for (const m of dump.maps) {
    const det = m.detail;
    if (!det || !det.layers || !det.layers.length) continue;
    const layers = layersOf(det);
    for (const l of layers) {
      for (const ext of l.extents || []) {
        if (!ext || !ext.bounds || !ext.bounds.length || !ext.height) continue;
        const c = centerOf(ext);
        const got = pickFloorLayer({ floor: 'auto', baseLayer: det.svgLayer, layers, player: c });
        if (got !== l.svgLayer) {
          bad.push(`${det.name}/${l.svgLayer} (y=${c.y.toFixed(1)} x=${c.x.toFixed(0)} z=${c.z.toFixed(0)}) -> ${got}`);
        }
      }
    }
  }
  assert.deepStrictEqual(bad, [], `这些楼层在自己的区域里选不中自己：\n${bad.join('\n')}`);
});

test('平面矩形判定：对角点顺序反过来也要成立', async () => {
  const { inFloorExtent } = await load();
  // bounds 是「一串矩形」，每个矩形是 [[x1,z1],[x2,z2]] 两个对角点
  // （三层嵌套：外层 rect 列表、中层两个点、内层 x/z）
  // 两个角点谁大谁小不保证，判定里要自己 min/max
  const ext = { bounds: [[[100, 200], [50, 120]]] };
  assert.strictEqual(inFloorExtent(ext, 75, 150), true, '反序矩形内的点没被判进来');
  assert.strictEqual(inFloorExtent(ext, 120, 150), false, '矩形外的点被判进来了');
  // 2026-11-23 起：**没有 bounds = 整张图都算**（工厂三层的 extents 只有 height 没有 bounds，
  // 原来这里返回 false，导致玩家在工厂负一层也显示地面层）
  assert.strictEqual(inFloorExtent({ bounds: null }, 0, 0), true, '没有 bounds 时应视为整张图');
  assert.strictEqual(inFloorExtent({ bounds: [] }, 0, 0), true, '空 bounds 同样视为整张图');
  assert.strictEqual(inFloorExtent(null, 0, 0), false, 'ext 为空时应返回 false');
});

test('接线：两边都是"先更新玩家位置、再重算楼层"，否则楼层永远慢一拍', () => {
  const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf-8');

  // 主窗口：applyMainState 里 setPlayer 必须在 setFloor 之前
  const mapJs = read('renderer/map.js');
  const applyAt = mapJs.indexOf('function applyMainState(');
  assert.ok(applyAt > 0, '找不到 applyMainState');
  const applyEnd = mapJs.indexOf('\n}', applyAt);
  const applyBlock = mapJs.slice(applyAt, applyEnd);
  const playerAt = applyBlock.indexOf('view.setPlayer(');
  const floorAt = applyBlock.indexOf('view.setFloor(');
  assert.ok(playerAt > 0, 'applyMainState 里没有 setPlayer');
  assert.ok(floorAt > 0, 'applyMainState 里没有 setFloor');
  assert.ok(playerAt < floorAt, 'applyMainState 里 setFloor 在 setPlayer 之前 —— 楼层会用上一帧的坐标算');

  // 雷达：同一条链路上也要先 setPlayer
  const miniJs = read('renderer/minimap.js');
  const miniPlayer = miniJs.indexOf('view.setPlayer(');
  const miniFloor = miniJs.indexOf("view.setFloor('auto')");
  assert.ok(miniPlayer > 0, '雷达里没有 setPlayer');
  assert.ok(miniFloor > 0, '雷达里没有 setFloor(\'auto\')');
  assert.ok(miniPlayer < miniFloor, '雷达里 setFloor 在 setPlayer 之前 —— 楼层会用上一帧的坐标算');

  // 雷达楼层必须是自动（那个独立开关 2026-11-15 已经删了，别再长出手动层）
  assert.ok(!/miniAutoFloor/.test(miniJs), '雷达不该再有独立的手动楼层开关');
});
