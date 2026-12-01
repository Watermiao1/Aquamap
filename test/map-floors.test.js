'use strict';

/**
 * 楼层清单与图层显隐（SVG 底图）。
 *
 * 背景：上游 dump 的 `layers` 不等于底图里真实存在的组。储备站地下的
 * `Reserve_Bunker_Paths`（24 条路径、地堡连续楼面与坡道）标着
 * `data-keep-with-group="Bunkers"`，但从来没出现在 dump 的 layers 里，
 * 而旧的 #applyFloor 只认 `data-layer === 当前层`，于是它永远 display:none
 * —— 地堡那层只剩 1 条轮廓，看着"地下缺了一块"。
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

const load = () => import('../renderer/common/map-view.js');
const detailOf = (key) => {
  const dump = JSON.parse(read('data/maps-dump.json'));
  const hit = dump.maps.find((m) => m.detail && m.detail.key === key);
  assert.ok(hit, `maps-dump 里找不到 ${key}`);
  return hit.detail;
};

test('svgLayerGroups 认出储备站的 keep-with 叠加层', async () => {
  const { svgLayerGroups } = await load();
  const groups = svgLayerGroups(read('data/maps/Reserve.svg'));
  const byName = new Map(groups.map((g) => [g.name, g]));

  assert.deepStrictEqual(
    [...byName.keys()],
    ['Ground_Level', 'First_Floor', 'Bunkers', 'Reserve_Bunker_Paths',
      'Second_Floor', 'Third_Floor', 'Fourth_Floor', 'Fifth_Floor'],
    '图层顺序必须按 SVG 文档顺序（层叠顺序就是按它叠的）',
  );
  assert.strictEqual(byName.get('Reserve_Bunker_Paths').keepWith, 'Bunkers',
    '地堡隧道要跟着 Bunkers 一起显示');
  assert.strictEqual(byName.get('First_Floor').keepWith, 'Ground_Level',
    '一层夹层要跟着地面层一起显示');
  assert.strictEqual(byName.get('Bunkers').keepWith, '', 'Bunkers 自己是独立层');
  assert.strictEqual(byName.get('Ground_Level').hidden, false);
});

test('作者参考层（行内 display:none）被标成 hidden', async () => {
  const { svgLayerGroups } = await load();
  const groups = svgLayerGroups(read('data/maps/lighthouse.svg'));
  const ref = groups.find((g) => g.name === 'Reference_Level');
  assert.ok(ref, '灯塔的 Reference_Level 组还在');
  assert.strictEqual(ref.hidden, true, '行内 style 写死 display:none 的是参考层');
  assert.strictEqual(ref.keepWith, '');
});

test('svgFloors：储备站楼层清单 = 地堡 + 地面 + 2~5 层（地下排最上，最高层排最下）', async () => {
  const { svgFloors, svgLayerGroups } = await load();
  const d = detailOf('reserve');
  const floors = svgFloors(d.svgLayer, d.layers, svgLayerGroups(read('data/maps/Reserve.svg')));
  assert.deepStrictEqual(floors.map((f) => f.key), [
    'Bunkers', 'Ground_Level', 'Second_Floor', 'Third_Floor', 'Fourth_Floor', 'Fifth_Floor',
  ], 'keep-with 叠加层不该单独占一个楼层选项；地堡顶到最上面、五层沉到最下面');
  // 地堡仍然可切，且带 extents（自动楼层要用）
  const bunkers = floors.find((f) => f.key === 'Bunkers');
  assert.ok(bunkers.extents.length > 0, 'Bunkers 的高度区间要跟着楼层一起带过来');
});

test('楼层排序：名字里的序数优先于高度区间（储备站 5th Floor 的高度写着 [5,9.5]）', async () => {
  const { svgFloors, svgLayerGroups, floorOrdinal } = await load();
  const d = detailOf('reserve');
  const floors = svgFloors(d.svgLayer, d.layers, svgLayerGroups(read('data/maps/Reserve.svg')));
  const keys = floors.map((f) => f.key);
  assert.ok(keys.indexOf('Fifth_Floor') > keys.indexOf('Fourth_Floor'),
    `五层必须在四层下面，实际 ${keys.join(' > ')}`);
  assert.ok(keys.indexOf('Second_Floor') > keys.indexOf('Ground_Level'), '二层必须在地面层下面');
  assert.strictEqual(floorOrdinal('Bunkers'), 0, '地堡算地下层');
  assert.strictEqual(floorOrdinal('Underground'), 0);
  assert.strictEqual(floorOrdinal('地下通道'), 0);
  assert.strictEqual(floorOrdinal('一层'), 1);
  assert.strictEqual(floorOrdinal('2nd Floor'), 2);
  assert.strictEqual(floorOrdinal('Second Level'), 2);
  assert.strictEqual(floorOrdinal('5th Floor'), 5);
});

test('楼层排序：认不出序数时退回按高度（破冰船 16 层甲板从控制室排到舰桥顶）', async () => {
  const { orderFloors } = await load();
  const decks = [
    { name: 'Bridge Roof', extents: [{ height: [43.8, 10000] }] },
    { name: 'Bridge', extents: [{ height: [40.7, 43.7] }] },
    { name: 'Control Room', extents: [{ height: [-10000, 3.5] }] },
    { name: 'Engine Room', extents: [{ height: [3.6, 5.6] }] },
  ];
  assert.deepStrictEqual(orderFloors(decks).map((f) => f.name),
    ['Control Room', 'Engine Room', 'Bridge', 'Bridge Roof'],
    '最低的甲板在最上面，最高的在最下面');
});

test('楼层排序：同序数保持原相对顺序（稳定排序，别来回跳）', async () => {
  const { orderFloors } = await load();
  const floors = [
    { name: '一层', extents: [] },
    { name: 'Storage', extents: [] },
    { name: 'Security', extents: [] },
    { name: 'Basement', extents: [] },
  ];
  // 认不出的层没有高度区间，key 落到 0，但原顺序不能被搅乱
  const out = orderFloors(floors).map((f) => f.name);
  assert.strictEqual(out[0], 'Basement', '地下层还是排最上');
  assert.deepStrictEqual(out.slice(1), ['一层', 'Storage', 'Security']);
});

test('svgFloors：灯塔不把参考层塞进下拉，海岸线/海关的叠加层同理', async () => {
  const { svgFloors, svgLayerGroups } = await load();

  const lh = detailOf('lighthouse');
  const lhKeys = svgFloors(lh.svgLayer, lh.layers, svgLayerGroups(read('data/maps/lighthouse.svg')))
    .map((f) => f.key);
  assert.ok(!lhKeys.includes('Reference_Level'), '隐藏参考层不能进楼层下拉');
  assert.ok(lhKeys.includes('Underground_Level'), '真正的地下城要留着');

  const sh = detailOf('shoreline');
  const shKeys = svgFloors(sh.svgLayer, sh.layers, svgLayerGroups(read('data/maps/Shoreline.svg')))
    .map((f) => f.key);
  assert.ok(!shKeys.includes('First_Floor'), '海岸线一层夹层是 keep-with，不单独占位');

  const cu = detailOf('customs');
  const cuKeys = svgFloors(cu.svgLayer, cu.layers, svgLayerGroups(read('data/maps/Customs.svg')))
    .map((f) => f.key);
  assert.ok(!cuKeys.includes('Customs_Warehouse_Interiors'), '海关仓库内部是 keep-with');
});

test('svgFloors 兜底：SVG 里有、dump 没列的独立层也进下拉', async () => {
  const { svgFloors } = await load();
  const floors = svgFloors('Ground_Level', [{ name: '2nd Floor', svgLayer: 'Second_Floor', extents: [] }], [
    { name: 'Ground_Level', keepWith: '', hidden: false },
    { name: 'Second_Floor', keepWith: '', hidden: false },
    { name: 'Basement', keepWith: '', hidden: false },
    { name: 'Odd_Overlay', keepWith: 'Ground_Level', hidden: false },
  ]);
  assert.deepStrictEqual(floors.map((f) => f.key), ['Basement', 'Ground_Level', 'Second_Floor']);
});

test('#applyFloor 认 data-keep-with-group，且兜底不翻出参考层', () => {
  const src = read('renderer/common/map-view.js');
  const body = src.slice(src.indexOf('#applyFloor() {'), src.indexOf('#applyRasterFloor() {'));
  assert.match(body, /data-keep-with-group/, '叠加层必须跟着目标层一起显示');
  assert.match(body, /keepWith === target/, '判定口径：keepWith 等于目标层');
  // 源码里是正则字面量 display\s*:\s*none，比对的是它的字面文本
  assert.ok(body.includes('display\\s*:\\s*none'), '兜底全显示时要跳过作者参考层');
  // 显示时不能一把抹掉整个 style（会连带把作者写的配色抹掉）
  assert.doesNotMatch(body, /removeAttribute\('style'\)/, 'showGroup 只摘 display，不整个删 style');
  assert.match(src, /function showGroup\(/, 'showGroup 辅助函数还在');
});

test('id 风格的 SVG（立交桥）也能识别楼层：Ground/First/Second 三层都在（用户 2026-11-25）', async () => {
  const { svgFloors, svgLayerGroups } = await load();
  const detail = detailOf('interchange');
  const svg = read('data/maps/' + path.basename(detail.svgPath || 'Interchange.svg'));
  assert.ok(!/data-layer=/.test(svg), '立交桥 SVG 用 id 标记层，不是 data-layer（前提变了要重看）');
  const groups = svgLayerGroups(svg);
  assert.deepStrictEqual(groups.map((g) => g.name), ['Ground_Level', 'First_Floor', 'Second_Floor'],
    '没认出 id 风格的三个楼层组');
  const floors = svgFloors(detail.svgLayer, detail.layers, groups);
  assert.strictEqual(floors.length, 3, '立交桥三个楼层都该出现在下拉里（2/3 层 SVG 里确有内容）');
});

test('只有一层的 id 风格 SVG（森林）只出一个楼层选项', async () => {
  const { svgFloors, svgLayerGroups } = await load();
  const detail = detailOf('woods');
  const svg = read('data/maps/' + path.basename(detail.svgPath || 'Woods.svg'));
  const groups = svgLayerGroups(svg);
  const floors = svgFloors(detail.svgLayer, detail.layers, groups);
  assert.strictEqual(floors.length, 1, '森林只有 Ground_Level 一层');
});

test('有多层 SVG 的图：dump 的层照常列（过滤只针对 SVG 里没有的）', async () => {
  const { svgFloors, svgLayerGroups } = await load();
  const detail = detailOf('reserve');
  const svg = read('data/maps/' + path.basename(detail.svgPath || ''));
  const groups = svgLayerGroups(svg);
  const floors = svgFloors(detail.svgLayer, detail.layers, groups);
  assert.ok(floors.length >= 2, '储备站应该保留多个楼层选项');
});

test('楼层选择器的 CSS 选择器必须和 HTML 对得上（id 不是 class，用户 2026-11-25）', () => {
  const html = read('renderer/map.html');
  const css = read('renderer/map.css');
  // HTML 里是 id="floor-picker"
  assert.match(html, /id="floor-picker"/, 'HTML 里楼层选择器不是 id="floor-picker"');
  assert.ok(!/class="[^"]*\bfloor-picker\b/.test(html), 'HTML 上不该有 floor-picker class');
  // CSS 必须用 #floor-picker（用 .floor-picker 完全不匹配 → 下拉框撑长、hidden 失效）
  assert.match(css, /#floor-picker select\s*\{[^}]*max-width/, 'CSS 没用 #floor-picker select 限宽');
  assert.match(css, /#floor-picker\.hidden\s*\{[^}]*display:\s*none/, 'CSS 没用 #floor-picker.hidden 隐藏');
  assert.ok(!/^\.floor-picker\b/m.test(css), 'CSS 里还残留 .floor-picker（class）选择器，对不上 HTML 的 id');
});

test('卫星图只有一层时给提示（立交桥/海岸线瓦片源只有地面层，用户 2026-11-25）', () => {
  const html = read('renderer/map.html');
  const css = read('renderer/map.css');
  const js = read('renderer/map.js');
  assert.ok(html.includes('id="floor-hint"'), 'HTML 没有提示节点 floor-hint');
  assert.ok(css.includes('.floor-hint'), 'CSS 没有 .floor-hint 样式');
  assert.ok(js.includes('卫星图只有一层'), 'JS 没有「卫星图只有一层」文案');
  assert.ok(js.includes('view.tiles && layers.length === 1'), '没判断「卫星图且只有一层」');
  assert.ok(js.includes('svgLayerCount > 1'), '没区分「抽象图本来就只有一层」的图（工厂不该弹提示）');
});

test('楼层选择器永不消失 + 切换卫星/抽象后提示会刷新（用户 2026-11-25）', () => {
  const js = read('renderer/map.js');
  const start = js.indexOf('function renderFloorPicker()');
  const end = js.indexOf('function renderBigmapHead');
  assert.ok(start > 0 && end > start, '找不到 renderFloorPicker');
  const fn = js.slice(start, end);
  assert.ok(!fn.includes("wrap.classList.add('hidden')"), '还在隐藏楼层选择器（用户要求不要消失）');
  assert.ok(fn.includes("wrap.classList.remove('hidden')"), '没有强制显示楼层选择器');
  assert.ok(fn.includes('sel.disabled = true'), '单层时没把下拉设成禁用（应该显示但不可选）');
  assert.ok(fn.includes('renderBigmapHead()'), '没刷新大地图楼层按钮');
  // loadMapDetail 内部必须刷一次：切卫星/抽象图走的就是这条路径
  const ld = js.slice(js.indexOf('async function loadMapDetail'), start);
  assert.ok(ld.includes('renderFloorPicker()'), 'loadMapDetail 没刷新楼层选择器（切模式提示不更新）');
});
