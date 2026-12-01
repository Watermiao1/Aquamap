'use strict';

/**
 * BOSS 刷新点的取点规则（renderer/common/map-view.js 的 resolveBossSpawns / bossSpawnPoint）。
 *
 * 回归背景（用户 2026-11-20）：「海岸线 Sanitar 位置不对」。
 * 两个 bug 叠在一起：
 *  1. `spawnLocations[].spawnKey` 带 `daily-boss:` 前缀，`spawns[].zoneName` 有的带有的不带，
 *     精确匹配 miss —— Sanitar 的「码头」整颗标记没画出来；
 *  2. 一个 zone 取「最后一个点」当代表，而 ZoneGreenHouses 的最后两个点在 (-632,-240)/(-655,-164)，
 *     离真正的温室 600 多米，标记被画到地图东北角。
 *
 * 这里盯三件事：
 *  1. 前缀归一 / 离群点剔除的纯函数行为；
 *  2. 真实数据：Sanitar 的两个点都要落在温室/码头那一带，Knight 必须在气象站（西侧）；
 *  3. 覆盖率：前缀 bug 修好之后，绝大多数刷新点都能解析出坐标（原来 141 个里有 114 个画不出来）。
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const dump = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'maps-dump.json'), 'utf8'));
const shoreline = dump.maps.find((m) => m.name === '海岸线').detail;

test('bossZoneKey：剥掉 daily-boss: 前缀（大小写都认），其余原样', async () => {
  const { bossZoneKey } = await import('../renderer/common/map-view.js');
  assert.strictEqual(bossZoneKey('daily-boss:ZonePort'), 'ZonePort');
  assert.strictEqual(bossZoneKey('DAILY-BOSS:Zone_Chalet'), 'Zone_Chalet');
  assert.strictEqual(bossZoneKey(' ZoneScavBase '), 'ZoneScavBase');
  assert.strictEqual(bossZoneKey(''), '');
  assert.strictEqual(bossZoneKey(null), '');
});

test('bossSpawnPoint：少数离群点不会把质心带跑', async () => {
  const { bossSpawnPoint } = await import('../renderer/common/map-view.js');
  const pts = [
    { x: 0, y: 0, z: 0 }, { x: 10, y: 0, z: 0 }, { x: 0, y: 0, z: 10 },
    { x: 600, y: 0, z: 600 }, { x: -650, y: 0, z: -160 },
  ];
  const p = bossSpawnPoint(pts);
  assert.ok(Math.abs(p.x - 10 / 3) < 1, `x 被离群点带跑了：${p.x}`);
  assert.ok(Math.abs(p.z - 10 / 3) < 1, `z 被离群点带跑了：${p.z}`);
  // 单点/空输入
  assert.deepStrictEqual(bossSpawnPoint([{ x: 1, y: 2, z: 3 }]), { x: 1, y: 2, z: 3 });
  assert.strictEqual(bossSpawnPoint([]), null);
});

test('真实数据：Sanitar 两个点分别在码头和温室，不再被画到东北角', async () => {
  const { resolveBossSpawns } = await import('../renderer/common/map-view.js');
  const rows = resolveBossSpawns(shoreline).filter((r) => r.boss.normalizedName === 'sanitar');
  assert.strictEqual(rows.length, 2, `Sanitar 应该有两个刷新区，实际 ${rows.length}`);
  const pier = rows.find((r) => r.locName === 'Pier');
  const green = rows.find((r) => r.locName === 'Greenhouses');
  assert.ok(pier, '「码头」没解析出来（前缀匹配 miss 的老毛病）');
  assert.ok(green, '「温室」没解析出来');
  // 码头：上游点簇在 (-326,506) 一带
  assert.ok(Math.hypot(pier.pos.x + 326, pier.pos.z - 506) < 40, `码头落点偏了：${pier.pos.x},${pier.pos.z}`);
  // 温室：真正的温室在村庄北侧（x≈120, z≈90）。旧逻辑给的是 (-655,-164)，差了 600 多米
  assert.ok(Math.hypot(green.pos.x - 124, green.pos.z - 90) < 60, `温室落点偏了：${green.pos.x},${green.pos.z}`);
});

test('真实数据：Knight 在气象站（西侧），不吃 daily-boss 前缀那批东侧的点', async () => {
  const { resolveBossSpawns } = await import('../renderer/common/map-view.js');
  const rows = resolveBossSpawns(shoreline).filter((r) => r.boss.normalizedName === 'knight');
  assert.strictEqual(rows.length, 1);
  const p = rows[0].pos;
  // 气象站 world 约 (-496,257)；东侧那批 daily-boss 点在 x≈+450
  assert.ok(p.x < -300, `Knight 被画到东侧了：x=${p.x}`);
  assert.ok(Math.hypot(p.x + 496, p.z - 257) < 120, `Knight 离气象站太远：${p.x},${p.z}`);
});

test('覆盖率：前缀归一后绝大多数刷新点都能解析出坐标', async () => {
  const { resolveBossSpawns } = await import('../renderer/common/map-view.js');
  let total = 0;
  let resolved = 0;
  for (const m of dump.maps) {
    const d = m.detail;
    if (!d || !Array.isArray(d.bosses)) continue;
    for (const b of d.bosses) total += (b.spawnLocations || []).length;
    resolved += resolveBossSpawns(d).length;
  }
  assert.ok(total > 100, `刷新点总数异常：${total}`);
  // 修之前 141 个里只有 27 个能画出来（其余被 daily-boss: 前缀挡住）
  assert.ok(resolved >= 100, `只解析出 ${resolved}/${total} 个刷新点，前缀匹配又坏了？`);
});
