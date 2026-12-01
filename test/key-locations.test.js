'use strict';

/**
 * 钥匙「开锁地点」索引（data/key-locations.json）。
 *
 * 用户 2026-11-17："https://www.eftarkov.com/key 更新key的信息，主要是获取与使用位置"。
 *
 * 上游 maps-dump 的 `locks` 只有游戏世界坐标、**没有楼层**，也不含保险箱/容器那类锁
 * （「疗养院西楼 321 房间保险箱钥匙」这种在图上根本没有锁点）。eftarkov 的钥匙页每把
 * 都有「开锁地点及刷点」卡片（地图 + 楼层 + 几处），抓下来补这两层信息。
 *
 * 这个测试盯三件事：
 *  1. 数据文件结构合法（mapId 是真的、楼层是「N层/地下N层」这种、count ≥ 1）；
 *  2. 键名真的是 tarkov 物品 id（上一版用 split('/') 取文件名，Windows 上把整条路径当成了键）；
 *  3. main.js / library.js 真的把它接上了（keyInfo 返回 locations、表里有楼层列）。
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf-8');
const DATA = JSON.parse(read('data/key-locations.json'));
const DUMP = JSON.parse(read('data/maps-dump.json'));

const mapIds = new Set(DUMP.maps.filter((m) => m.detail).map((m) => m.detail.id));

test('key-locations.json：结构合法、地图 id 真实、楼层格式正确', () => {
  const keys = DATA.keys || {};
  const ids = Object.keys(keys);
  assert.ok(ids.length >= 200, `只索引了 ${ids.length} 把钥匙？数据变了？`);

  const FLOOR_RE = /^(地下\d+层|\d+层)$/;
  const problems = [];
  for (const [id, v] of Object.entries(keys)) {
    // 键名必须是 24 位十六进制（tarkov 物品 id）
    if (!/^[0-9a-f]{24}$/.test(id)) problems.push(`${id}: 不是合法物品 id`);
    if (!v || !v.name) problems.push(`${id}: 没名字`);
    for (const loc of (v && v.locations) || []) {
      if (!mapIds.has(loc.mapId)) problems.push(`${v.name}: 地图 id ${loc.mapId} 在 maps-dump 里不存在`);
      if (!loc.map) problems.push(`${v.name}: 地点没写地图名`);
      if (!(loc.count >= 1)) problems.push(`${v.name}: count=${loc.count}`);
      for (const f of loc.floors || []) {
        if (!FLOOR_RE.test(f)) problems.push(`${v.name}: 楼层写法怪「${f}」`);
      }
    }
  }
  assert.deepStrictEqual(problems.slice(0, 10), [], problems.slice(0, 10).join('\n'));
});

test('真实数据：白鲸钥匙在塔科夫街区 3 层', () => {
  const hit = DATA.keys['64ccc1fe088064307e14a6f7'];
  assert.ok(hit, '白鲸钥匙没进索引');
  assert.strictEqual(hit.name, '“白鲸”餐厅经理办公室钥匙');
  const loc = hit.locations.find((l) => l.map === '塔科夫街区');
  assert.ok(loc, '白鲸钥匙没有街区的地点');
  assert.ok(loc.floors.includes('3层'), `楼层不对：${loc.floors.join(',')}`);
});

test('保险箱类钥匙也在索引里（上游 locks 根本没收录，只能靠这份）', () => {
  // 这些钥匙在 maps-dump 的 locks 里一条都没有（保险箱不是门）
  const names = Object.values(DATA.keys).map((v) => v.name);
  assert.ok(names.some((n) => /保险箱/.test(n)), '一把保险箱钥匙都没有？抓取或解析坏了');
  const safe = Object.values(DATA.keys).find((v) => /疗养院西楼 321 房间保险箱钥匙/.test(v.name));
  assert.ok(safe, '「疗养院西楼 321 房间保险箱钥匙」没进索引');
  assert.strictEqual(safe.locations[0].map, '海岸线');
});

test('接线：keyInfo 返回 locations，资料库表里有楼层列', () => {
  const main = read('main.js');
  assert.match(main, /function ensureKeyLocations\(\)/, 'main.js 没有加载 key-locations.json');
  assert.match(main, /key-locations\.json/, '没读 key-locations.json');
  assert.match(main, /locations: \(ensureKeyLocations\(\)\.get\(id\) \|\| \{\}\)\.locations \|\| \[\]/,
    'keyInfo 没把 locations 返回给渲染层');

  const lib = read('renderer/library.js');
  assert.match(lib, /const eftLocs = Array\.isArray\(info\.locations\)/, '资料库没读 info.locations');
  assert.match(lib, /<th>地图<\/th><th>楼层<\/th><th>锁<\/th>/, '使用位置表没有「楼层」列');
  assert.match(lib, /floorsOf\(r\.mapId\)/, '行里没填楼层');
  assert.match(lib, /上游地图数据没收录，无坐标/, '上游没收录的图没提示');
});

test('上游没有锁点的钥匙：wiki 标记点换算出的坐标能点定位', () => {
  // 「检查哨站钥匙」是 2026-09 的新钥匙，maps-dump 里没有锁点，只有 wiki 地图上标了点。
  // tools/build-coords.js 用每图独立标定（钥匙锁点当锚点）把它换算成游戏坐标。
  const hit = Object.entries(DATA.keys).find(([, v]) => v.name === '检查哨站钥匙');
  assert.ok(hit, '「检查哨站钥匙」没进索引');
  const loc = hit[1].locations[0];
  assert.strictEqual(loc.map, '海关');
  assert.ok(loc.world && Number.isFinite(loc.world.x) && Number.isFinite(loc.world.z),
    '检查哨站钥匙还是没有坐标（资料库就不会有定位按钮）');
  // 海关的世界坐标大致在 x∈[-600,600]、z∈[-400,400]，落在这范围外说明标定翻车了
  assert.ok(Math.abs(loc.world.x) < 700 && Math.abs(loc.world.z) < 500,
    `坐标离谱：${loc.world.x},${loc.world.z}`);
  // 上游确实没有它的锁点（否则不需要 wiki 兜底）
  let locks = 0;
  for (const m of DUMP.maps) for (const l of (m.detail && m.detail.locks) || []) {
    if (l.key && l.key.id === hit[0]) locks++;
  }
  assert.strictEqual(locks, 0, '上游已经有锁点了，这条 wiki 兜底可以删掉');
});

test('资料库：有 world 坐标的条目要渲染定位按钮', () => {
  const lib = read('renderer/library.js');
  assert.match(lib, /l\.world && Number\.isFinite/, '没读 locations[].world');
  assert.match(lib, /坐标取自 wiki 标记点/, '没在说明里写清坐标来源');
});
