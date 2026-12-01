'use strict';

/**
 * 钥匙「用途」：从 maps-dump 的 locks 反查。
 *
 * 这是玩家最常问的问题（"这把钥匙干嘛的、在哪用"），而数据其实一直都在：
 * 每张图的 detail.locks 里就带着 key 的 id。这里验四件事：
 *  - 索引是**按 keyId 翻过来**的，且坐标取 x/z（不是 y）
 *  - 同一把钥匙在多张图/多扇门上都出现时不丢
 *  - **数据源的车尾箱关联不可信**（见 src/key-usage.js 的 trustLockKey）
 *  - **名字里带图名的钥匙只认那张图**（工厂紧急出口钥匙曾被挂到海关的 3 扇门上）
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const {
  buildUsageIndex, usageFor, groupByMap, mapNamesByKey, lockTypeText, trustLockKey,
} = require('../src/key-usage');

const ROOT = path.join(__dirname, '..');

const MAPS = [
  {
    id: 'm1', name: '海关', detail: {
      id: 'm1', name: '海关', locks: [
        { lockType: 'door', key: { id: 'K1', name: '宿舍314房间钥匙' }, position: { x: 10, y: 3, z: 20 }, needsPower: false },
        { lockType: 'door', key: { id: 'K1', name: '宿舍314房间钥匙' }, position: { x: 5, y: 3, z: 8 }, needsPower: false },
        // 车辆钥匙开后备箱：这类关联是真的，不能跟着噪声一起砍
        { lockType: 'trunk', key: { id: 'K2', name: 'SMW车钥匙' }, position: { x: -1, y: 0, z: 2 }, needsPower: true },
        // 非车辆钥匙被挂到车尾箱上：上游数据的错位填充，必须丢掉
        { lockType: 'trunk', key: { id: 'K3', name: 'USEC灯塔一号保险箱钥匙' }, position: { x: -9, y: 0, z: 9 } },
        // 名字带"工厂"的钥匙出现在海关的门上：上游把工厂出口钥匙和紧急出口钥匙混成一把了
        { lockType: 'door', key: { id: 'K4', name: '工厂紧急出口钥匙' }, position: { x: 300, y: 2, z: -10 } },
        { lockType: 'door', key: null, position: { x: 1, y: 1, z: 1 } },
      ],
    },
  },
  { id: 'm2', name: '海岸线', detail: { id: 'm2', name: '海岸线', locks: [{ lockType: 'door', key: { id: 'K1', name: '宿舍314房间钥匙' }, position: { x: 3, y: 9, z: 4 } }] } },
  { id: 'm3', name: '工厂', detail: { id: 'm3', name: '工厂', locks: [{ lockType: 'door', key: { id: 'K4', name: '工厂紧急出口钥匙' }, position: { x: -19, y: 1, z: -48 } }] } },
  { id: 'm4', name: '没数据的图' }, // 没有 detail：跳过，不许崩
];

test('索引按 keyId 归并，坐标取 x/z，没有 key 的锁不算', () => {
  const idx = buildUsageIndex(MAPS);
  const k1 = usageFor(idx, 'K1');
  assert.strictEqual(k1.length, 3);
  // 同一张图里按坐标排：x=5 在 x=10 前面
  assert.deepStrictEqual(k1.filter((u) => u.mapId === 'm1').map((u) => u.x), [5, 10]);
  // z 是 z，不是 y（y 是高度，混了的话点位会全错）
  assert.strictEqual(k1.find((u) => u.x === 5).z, 8);
  assert.strictEqual(k1.find((u) => u.x === 5).needsPower, false);
  assert.strictEqual(usageFor(idx, 'K2')[0].needsPower, true);
  assert.strictEqual(usageFor(idx, 'K2')[0].lockTypeText, '车尾箱');
  assert.deepStrictEqual(usageFor(idx, 'K404'), []);
  assert.deepStrictEqual(buildUsageIndex(null).size, 0);
});

test('车尾箱只认车辆钥匙：其它钥匙的 trunk 关联一律丢掉', () => {
  assert.strictEqual(trustLockKey('door', '随便什么钥匙'), true);
  assert.strictEqual(trustLockKey('trunk', 'SMW车钥匙'), true);
  assert.strictEqual(trustLockKey('trunk', 'Merin小轿车后备箱钥匙'), true);
  assert.strictEqual(trustLockKey('trunk', '俄罗斯邮政快递车钥匙'), true);
  assert.strictEqual(trustLockKey('trunk', '工厂紧急出口钥匙'), false);
  assert.strictEqual(trustLockKey('trunk', 'USEC灯塔一号保险箱钥匙'), false);
  assert.strictEqual(trustLockKey('trunk', undefined), false);

  const idx = buildUsageIndex(MAPS);
  assert.strictEqual(usageFor(idx, 'K3').length, 0, '保险箱钥匙不该出现在车尾箱上');
  assert.strictEqual(usageFor(idx, 'K2').length, 1, '车辆钥匙的车尾箱关联要保留');
});

test('名字里带地图名的钥匙只认那张图（工厂紧急出口钥匙不该出现在海关）', () => {
  const idx = buildUsageIndex(MAPS);
  const k4 = groupByMap(usageFor(idx, 'K4'));
  assert.deepStrictEqual(k4.map((g) => g.mapName), ['工厂']);
});

test('按地图归并：同一张图多把锁折成一条并计数；地图名去重可搜索', () => {
  const idx = buildUsageIndex(MAPS);
  const groups = groupByMap(usageFor(idx, 'K1'));
  // 顺序交给 localeCompare（中文排序不是拼音/笔画，别把具体顺序写死）
  assert.deepStrictEqual(groups.map((g) => `${g.mapName}:${g.count}`).sort(), ['海岸线:1', '海关:2'].sort());
  assert.deepStrictEqual(mapNamesByKey(idx).get('K1').sort(), ['海岸线', '海关'].sort());
  assert.strictEqual(lockTypeText('door'), '门');
  assert.strictEqual(lockTypeText('weird'), 'weird');
});

test('接线：资料库钥匙页用主进程算的索引（详情 / 按地图搜 / preload / 跳转）', () => {
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf-8');
  const lib = read('renderer/library.js');
  assert.ok(/api\.keyMapIndex\(\)/.test(lib), '资料库没有拉"钥匙->地图"索引');
  assert.ok(/api\.keyInfo\(/.test(lib), '钥匙详情没有拉使用位置/获取方式');
  assert.ok(/function keyExtraHtml/.test(lib), '缺少「用途 / 获取」的渲染');
  assert.ok(/keyMapsOf\(k\.id\)/.test(lib), '列表没有用索引（"用在哪"列会是空的）');
  assert.ok(/maps\.some\(/.test(lib), '列表搜索没有按地图名匹配');

  // 三块标题：获取方式 / 用途 / 商人需求（"谁要它"并进商人需求，且挨着用途）
  // 用户要求（2026-11-11）："先显示获取方式，再显示用途，再显示商人需求，最后是价格"。
  // 价格由 showKeyDetail 接在 #key-extra 之后，所以这里只管前三块的相对顺序。
  assert.ok(/<h4>获取方式<\/h4>/.test(lib), '缺少「获取方式」标题');
  assert.ok(/<h4>使用位置/.test(lib), '缺少「使用位置」标题');
  assert.ok(/<h4>商人需求<\/h4>/.test(lib), '缺少「商人需求」标题');
  assert.ok(!/用在哪里/.test(lib), '旧标题「用在哪里」还在');
  assert.ok(!/<h4>用途/.test(lib), '旧标题「用途」还在（2026-11-15 已改成「使用位置」）');
  assert.ok(!/怎么获得 \/ 谁要它/.test(lib), '旧标题「怎么获得 / 谁要它」还在');
  const iGet = lib.indexOf('<h4>获取方式');
  const iUse = lib.indexOf('<h4>使用位置');
  const iNeed = lib.indexOf('<h4>商人需求');
  assert.ok(iGet >= 0 && iGet < iUse && iUse < iNeed, '顺序必须是 获取方式 → 使用位置 → 商人需求');
  // 2026-11-15 用户："详情里面的【在地图上查看】依然存在..." —— 两处跳地图按钮已删，
  // 表格只留「地图 / 锁」「地图 / 点位」。这里反向锁住，别又加回来。
  assert.ok(!/class="num">坐标/.test(lib), '还在显示坐标列');
  assert.ok(!/>在地图上查看</.test(lib), '「在地图上查看」按钮又回来了');
  // 2026-11-17 用户："钥匙的使用位置，如果有的话加一个定位" —— 允许 data-jump-map，
  // 但必须**只在有坐标时**渲染（没坐标那行写「无坐标」，别给一个点了没反应的按钮）。
  assert.match(lib, /data-jump-map=/, '使用位置没给定位按钮（有坐标的锁应该能点过去）');
  assert.match(lib, /Number\.isFinite\(l\.x\) && Number\.isFinite\(l\.z\)/, '定位按钮没按坐标过滤');
  assert.match(lib, /无坐标/, '没有坐标的锁没标出来');

  const preload = read('preload.js');
  assert.ok(/keyInfo:\s*\(id, mode\)/.test(preload), 'preload 没暴露 keyInfo（要带 mode）');
  assert.ok(/keyMapIndex:/.test(preload), 'preload 没暴露 keyMapIndex');
  assert.ok(/gotoMap:\s*\(sel\)/.test(preload), 'preload 没暴露 gotoMap');
  assert.ok(/onMapFocus:/.test(preload), 'preload 没暴露 onMapFocus');

  const main = read('main.js');
  assert.ok(/ipcMain\.handle\('keys:info'/.test(main), '主进程没有 keys:info');
  assert.ok(/ipcMain\.handle\('keys:map-index'/.test(main), '主进程没有 keys:map-index');
  assert.ok(/ipcMain\.handle\('map:goto'/.test(main), '主进程没有 map:goto');
  assert.ok(/function keyInfo\(/.test(main), '主进程没有 keyInfo 实现');

  const mapjs = read('renderer/map.js');
  assert.ok(/api\.onMapFocus\(/.test(mapjs), '地图页没有监听 map:focus');
  assert.ok(/function applyPendingFocus\(/.test(mapjs), '地图页没有"等图装好再聚焦"的逻辑');
  // 跨图跳转的坑：onMapFocus 里再调 selectMap 会多一次广播 -> 多一次 applyMainState ->
  // 后完成的 setMap 把刚聚焦好的视野重置成整图适配。所以那里不许再 selectMap。
  const focusBlock = mapjs.slice(mapjs.indexOf('api.onMapFocus('), mapjs.indexOf('api.onMapFocus(') + 900);
  assert.ok(!/api\.selectMap\(/.test(focusBlock), 'onMapFocus 里不该再调 selectMap（会把聚焦视野冲掉）');
  assert.ok(/mapLoadInFlight/.test(mapjs), '地图加载没有按 id 合并（重复 setMap 会重置视口）');

  const lib2 = read('renderer/library.js');
  assert.ok(/label: '使用地点'/.test(lib2), '列表列头应该叫「使用地点」');
  assert.ok(!/label: '用在哪'/.test(lib2), '旧列头「用在哪」还在');
  // 详情里的顺序：用途/获取（#key-extra）要在「跳蚤市场」上面。
  // 注意只在 showKeyDetail 函数体内找 —— 物品详情里也有「跳蚤市场」标题，
  // 全局 indexOf 会先命中那个（它的位置永远在前面，断言就成了假绿/假红）。
  const keyFnStart = lib2.indexOf('function showKeyDetail(');
  assert.ok(keyFnStart > 0, '找不到 showKeyDetail');
  const keyFn = lib2.slice(keyFnStart, lib2.indexOf('function loadKeyExtra(', keyFnStart));
  const iExtra = keyFn.indexOf('<div id="key-extra">');
  const iFlea = keyFn.indexOf("'<h4>跳蚤市场（'");
  assert.ok(iExtra > 0 && iFlea > 0 && iExtra < iFlea, '「用途/获取」应该排在「跳蚤市场」上面');
});

test('真数据冒烟：全图的锁能建出索引，且大部分钥匙都能查到使用位置', () => {
  const dump = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/maps-dump.json'), 'utf-8'));
  const idx = buildUsageIndex(dump.maps);
  let locks = 0;
  for (const m of dump.maps) locks += ((m.detail && m.detail.locks) || []).length;
  assert.ok(locks > 100, `地图锁太少（${locks}），dump 是不是坏了？`);

  let indexed = 0;
  for (const arr of idx.values()) indexed += arr.length;
  // 会少掉"车尾箱挂错钥匙"和"名字带图名却出现在别的图"的那部分，但不该少太多
  assert.ok(indexed <= locks, '索引条目不该比锁多');
  assert.ok(indexed > locks * 0.85, `过滤掉了太多锁（${indexed}/${locks}），规则是不是写过头了？`);

  // 抽查：至少有一把钥匙在 2 张以上的图上用（跨图钥匙很常见）
  const crossMap = [...idx.values()].filter((arr) => new Set(arr.map((u) => u.mapId)).size > 1);
  assert.ok(crossMap.length > 0, '没有任何跨图钥匙，数据或索引有问题');

  // 每一条都必须有地图名和有限坐标（NaN 会让"用途"显示成一堆 null）
  for (const arr of idx.values()) {
    for (const u of arr) {
      assert.ok(u.mapName, '使用位置缺地图名');
      assert.ok(Number.isFinite(u.x) && Number.isFinite(u.z), `坐标不是数字：${u.mapName} ${u.x},${u.z}`);
    }
  }
});

test('真数据回归：工厂紧急出口钥匙只开工厂（不再出现海关/车尾箱）', () => {
  const dump = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/maps-dump.json'), 'utf-8'));
  const idx = buildUsageIndex(dump.maps);
  const KEY = '5448ba0b4bdc2d02308b456c'; // 工厂紧急出口钥匙
  const groups = groupByMap(usageFor(idx, KEY));
  const names = groups.map((g) => g.mapName);
  assert.ok(names.includes('工厂'), '工厂本身必须留着');
  assert.ok(!names.includes('海关'), '海关那 3 扇门是「工厂出口钥匙」的，不该算到紧急出口钥匙上');
  for (const g of groups) {
    for (const l of g.locks) assert.notStrictEqual(l.lockType, 'trunk', '不该再有车尾箱');
  }
});

test('地图上的钥匙标记和「用途」用同一条判据（否则立交桥会冒出工厂紧急出口钥匙）', async () => {
  // 用户 2026-11-11："工厂紧急出口钥匙错了，工厂+疫区6个地方，但是立交桥却出现了工厂紧急出口钥匙的图标"。
  // 根因：主进程算用途时过滤了不可信的车尾箱关联，渲染层建标记时却照单全收。
  // 现在两边共用同一条正则，这里盯着它们不许走样。
  const fs2 = require('node:fs');
  const path2 = require('node:path');
  const root = path2.join(__dirname, '..');
  const main = fs2.readFileSync(path2.join(root, 'src/key-usage.js'), 'utf-8');
  const renderer = fs2.readFileSync(path2.join(root, 'renderer/common/lock-key.js'), 'utf-8');
  const pick = (src) => {
    const m = src.match(/VEHICLE_KEY_RE = (\/.*\/[a-z]*)/);
    return m ? m[1] : null;
  };
  assert.ok(pick(main), 'src/key-usage.js 里没找到 VEHICLE_KEY_RE');
  assert.strictEqual(pick(renderer), pick(main), '两边的车辆钥匙正则必须逐字一致');

  const { trustLockKey } = await import('../renderer/common/lock-key.js');
  assert.strictEqual(trustLockKey('door', '随便什么钥匙'), true);
  assert.strictEqual(trustLockKey('trunk', 'SMW车钥匙'), true);
  assert.strictEqual(trustLockKey('trunk', '工厂紧急出口钥匙'), false);
  assert.strictEqual(trustLockKey('trunk', 'USEC灯塔一号保险箱钥匙'), false);

  const view = fs2.readFileSync(path2.join(root, 'renderer/common/map-view.js'), 'utf-8');
  assert.match(view, /import \{ trustLockKey \} from '\.\/lock-key\.js'/, 'map-view 没引入 trustLockKey');
  assert.match(view, /if \(!trustLockKey\(l\.lockType, l\.key\?\.name, detail\.key\)\) continue;/,
    '建锁标记时没按可信度过滤（还要带上地图 key 做名称-地图一致性检查）');
  // 用户 2026-11-15：海关 198.9,-1.8,-146.2 那扇门挂了工厂紧急出口钥匙，必须挡掉
  assert.strictEqual(trustLockKey('door', '工厂紧急出口钥匙', 'customs'), false);
  assert.strictEqual(trustLockKey('door', '工厂紧急出口钥匙', 'factory'), true);
  assert.strictEqual(trustLockKey('door', '宿舍314房间钥匙', 'customs'), true);

  // 真数据：立交桥那颗假钥匙必须被挡掉，工厂的门一个不少
  const dump = JSON.parse(fs2.readFileSync(path2.join(root, 'data/maps-dump.json'), 'utf-8'));
  const KEY = '5448ba0b4bdc2d02308b456c';
  const byMap = new Map(dump.maps.map((m) => [(m.detail || {}).name, m.detail || {}]));
  const shown = (name) => (byMap.get(name).locks || []).filter(
    (l) => l.key && l.key.id === KEY && trustLockKey(l.lockType, l.key.name)).length;
  assert.strictEqual(shown('立交桥'), 0, '立交桥不该再有工厂紧急出口钥匙的标记');
  assert.strictEqual(shown('灯塔'), 0, '灯塔不该再有工厂紧急出口钥匙的标记');
  assert.strictEqual(shown('工厂'), 3, '工厂的 3 扇门必须留着');
  assert.strictEqual(shown('工厂疫区'), 3, '工厂疫区的 3 扇门必须留着');
});
