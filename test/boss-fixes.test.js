/**
 * Boss 归属纠正层（data/boss-fixes.json）。
 *
 * 起因：上游 kaedeori（与 tarkov.dev 同源）把 Glukhar 写成了「灯塔 Zone_Hellicopter 100%」，
 * 而 tarkov.dev 的灯塔页面里没有他，游戏内他一直在储备站。maps-dump 会被 fetch:data 覆盖、
 * bosses-live 每天被 update-bosses 覆盖，所以纠正必须单独一层、且必须排在覆盖层之后。
 *
 * 守四件事：
 *  1. removeBosses / addBosses 真的生效；
 *  2. 幂等 —— 上游哪天自己修好了，不许出现两条 Glukhar；
 *  3. 文件缺失/损坏 = 空操作，不许把地图数据搞坏；
 *  4. 接线正确 —— load() 与 main.js 的 mergedDump() 都在覆盖层之后调它，
 *     否则每天自动更新一跑，错误数据又回来了。
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const mapsData = require('../src/maps-data');

const REPO = path.join(__dirname, '..');
const DATA = path.join(REPO, 'data');

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'boss-fixes-'));
}

function makeMaps() {
  return [{
    id: 'map1',
    name: '测试图',
    detail: {
      id: 'map1',
      key: 'testmap',
      name: '测试图',
      bosses: [
        { boss: { id: 'bossA', name: '甲', normalizedName: 'alpha' }, spawnChance: 1, spawnLocations: [] },
        { boss: { id: 'bossB', name: '乙', normalizedName: 'beta' }, spawnChance: 0.5, spawnLocations: [] },
      ],
      spawns: [{ zoneName: 'ZoneX', position: { x: 0, y: 0, z: 0 } }],
    },
  }];
}

const names = (detail) => (detail.bosses || []).map((b) => b.boss.normalizedName).sort();

test('removeBosses 按 normalizedName 删掉挂错图的 boss，别的条目不受影响', () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'boss-fixes.json'), JSON.stringify({
    maps: { testmap: { removeBosses: ['alpha'] } },
  }));
  const maps = makeMaps();
  const st = mapsData.applyBossFixes(maps, dir);

  assert.strictEqual(st.removed, 1);
  assert.deepStrictEqual(names(maps[0].detail), ['beta']);
  assert.deepStrictEqual(st.maps, ['测试图']);
});

test('addBosses 补回上游漏掉的 boss', () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'boss-fixes.json'), JSON.stringify({
    maps: {
      testmap: {
        addBosses: [{
          boss: { id: 'bossC', name: '丙', normalizedName: 'gamma' },
          spawnChance: null,
          spawnLocations: [{ spawnKey: 'ZoneX', name: 'ZoneX', chance: null }],
        }],
      },
    },
  }));
  const maps = makeMaps();
  const st = mapsData.applyBossFixes(maps, dir);

  assert.strictEqual(st.added, 1);
  assert.deepStrictEqual(names(maps[0].detail), ['alpha', 'beta', 'gamma']);
});

test('幂等：上游自己把 boss 补回来之后不会重复添加', () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'boss-fixes.json'), JSON.stringify({
    maps: {
      testmap: {
        addBosses: [{ boss: { id: 'bossA', name: '甲', normalizedName: 'alpha' }, spawnChance: 1, spawnLocations: [] }],
      },
    },
  }));
  const maps = makeMaps();
  const st = mapsData.applyBossFixes(maps, dir);

  assert.strictEqual(st.added, 0);
  assert.deepStrictEqual(names(maps[0].detail), ['alpha', 'beta']);
});

test('文件缺失 = 空操作', () => {
  const dir = tmpDir();
  const maps = makeMaps();
  const st = mapsData.applyBossFixes(maps, dir);
  assert.deepStrictEqual(st, { removed: 0, added: 0, maps: [] });
  assert.deepStrictEqual(names(maps[0].detail), ['alpha', 'beta']);
});

test('文件损坏 = 空操作，不抛异常', () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'boss-fixes.json'), '{ 这不是 json');
  const maps = makeMaps();
  const st = mapsData.applyBossFixes(maps, dir);
  assert.strictEqual(st.removed, 0);
  assert.deepStrictEqual(names(maps[0].detail), ['alpha', 'beta']);
});

test('真实数据：灯塔没有 Glukhar，储备站有 Glukhar，且三个点位在图上真的存在', () => {
  mapsData.load(path.join(DATA, 'maps-dump.json'), { dataRoot: DATA });

  const lighthouse = mapsData.getByKey('lighthouse');
  assert.ok(lighthouse, '灯塔没加载出来');
  assert.ok(
    !(lighthouse.bosses || []).some((b) => (b.boss.normalizedName || b.boss.id) === 'glukhar'),
    '灯塔上还有 Glukhar —— 纠正层没生效（或没排在 bosses-live 覆盖层之后）',
  );

  const reserve = mapsData.getByKey('reserve');
  assert.ok(reserve, '储备站没加载出来');
  const glukhar = (reserve.bosses || []).find((b) => (b.boss.normalizedName || b.boss.id) === 'glukhar');
  assert.ok(glukhar, '储备站没有 Glukhar —— 上游的归属错误没被纠正');

  // 点位必须能在 detail.spawns 里查到 zoneName，否则渲染层拿不到坐标、标记根本画不出来
  const zones = new Set((reserve.spawns || []).map((s) => s.zoneName));
  for (const loc of glukhar.spawnLocations) {
    assert.ok(zones.has(loc.spawnKey), `储备站缺 ${loc.spawnKey} 这个刷新点，标记会画不出来`);
  }
  assert.ok(glukhar.spawnLocations.length >= 1, 'Glukhar 一个刷新点都没有');
});

test('接线：load() 与 main.js 的 mergedDump() 都在覆盖层之后应用纠正层', () => {
  const src = fs.readFileSync(path.join(REPO, 'src', 'maps-data.js'), 'utf8');
  const iOverlay = src.indexOf('const bosses = applyBossOverlay(maps, dataRoot)');
  const iFixes = src.indexOf('const bossFixes = applyBossFixes(maps, dataRoot)');
  assert.ok(iOverlay > 0, 'load() 里没调 applyBossOverlay');
  assert.ok(iFixes > iOverlay, 'load() 里 applyBossFixes 没排在 applyBossOverlay 之后（每天自动更新会把错误数据灌回来）');

  const main = fs.readFileSync(path.join(REPO, 'main.js'), 'utf8');
  const jOverlay = main.indexOf('applyBossOverlay(raw.maps, DATA_DIR)');
  const jFixes = main.indexOf('applyBossFixes(raw.maps, DATA_DIR)');
  assert.ok(jOverlay > 0, 'mergedDump() 里没调 applyBossOverlay');
  assert.ok(jFixes > jOverlay, 'mergedDump() 里没调 applyBossFixes（或顺序反了）—— 界面和主进程数据会打架');
});

test('概率未知时不显示假的 0%', () => {
  const src = fs.readFileSync(path.join(REPO, 'renderer', 'common', 'map-view.js'), 'utf8');
  assert.doesNotMatch(src, /loc\.chance \?\? b\.spawnChance \?\? 0/, '又退回"概率未知就写 0%"了');
  assert.match(src, /pct == null \? `Boss: /, '概率未知时没走不带百分比的标签');
});
