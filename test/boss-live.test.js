/**
 * Boss 刷新点：每日在线更新（覆盖层）+ 全刷点显示。
 *
 * 守两件事：
 *  1. data/bosses-live.json 只覆盖 detail.bosses / detail.spawns，其它字段不许动；
 *     文件缺失或损坏必须整层跳过，绝不能把地图数据搞坏（离线场景）。
 *  2. 地图上每个 Boss 的全部刷新点都要画出来 —— 以前只取 spawnLocations[0]，
 *     Reshala 3 个点只显示 1 个。这条用源码断言守着，防止被"优化"回去。
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const mapsData = require('../src/maps-data');

const REPO = path.join(__dirname, '..');

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'boss-live-'));
}

function makeMaps() {
  return [{
    id: 'map1',
    name: '测试图',
    detail: {
      id: 'map1',
      svgPath: 'https://x/a.svg',
      extracts: [{ id: 'e1', name: '撤离点' }],
      bosses: [{
        boss: { id: 'bossA', name: '旧名' },
        spawnChance: 0.1,
        spawnLocations: [{ spawnKey: 'ZoneOld', name: 'ZoneOld', chance: 1 }],
      }],
      spawns: [{ zoneName: 'ZoneOld', position: { x: 1, y: 0, z: 1 } }],
    },
  }];
}

test('覆盖层只替换 bosses / spawns，其它 detail 字段保持原样', () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'bosses-live.json'), JSON.stringify({
    fetchedAt: '2026-11-07T00:00:00.000Z',
    maps: {
      map1: {
        bosses: [{ boss: { id: 'bossA', name: '新名' }, spawnChance: 0.9, spawnLocations: [{ spawnKey: 'ZoneNew', chance: 0.5 }] }],
        spawns: [{ zoneName: 'ZoneNew', position: { x: 9, y: 0, z: 9 } }],
      },
    },
  }));
  const maps = makeMaps();
  const st = mapsData.applyBossOverlay(maps, dir);

  assert.strictEqual(st.applied, 1);
  assert.strictEqual(st.fetchedAt, '2026-11-07T00:00:00.000Z');
  assert.strictEqual(maps[0].detail.bosses[0].boss.name, '新名');
  assert.strictEqual(maps[0].detail.spawns[0].zoneName, 'ZoneNew');
  // 没在覆盖层里的字段一律不许被动
  assert.strictEqual(maps[0].detail.svgPath, 'https://x/a.svg');
  assert.strictEqual(maps[0].detail.extracts.length, 1);
});

test('覆盖层缺失 = 空操作，保留内置数据', () => {
  const dir = tmpDir();
  const maps = makeMaps();
  const st = mapsData.applyBossOverlay(maps, dir);
  assert.strictEqual(st.applied, 0);
  assert.strictEqual(st.fetchedAt, null);
  assert.strictEqual(maps[0].detail.bosses[0].boss.name, '旧名');
});

test('覆盖层 JSON 损坏 = 空操作，不抛异常', () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'bosses-live.json'), '{ 这不是 json');
  const maps = makeMaps();
  const st = mapsData.applyBossOverlay(maps, dir);
  assert.strictEqual(st.applied, 0);
  assert.strictEqual(maps[0].detail.bosses[0].boss.name, '旧名');
});

test('地图标记遍历全部刷新点，不再只取 spawnLocations[0]', () => {
  const src = fs.readFileSync(path.join(REPO, 'renderer', 'common', 'map-view.js'), 'utf8');
  assert.doesNotMatch(src, /spawnLocations\?\.\[0\]/, '又退回只画第一个刷点了（Reshala 只剩 1 个标记）');
  assert.match(src, /for \(const loc of b\.spawnLocations/, '没有遍历 spawnLocations');
});

test('每日更新列表包含 boss 两份数据', () => {
  const main = fs.readFileSync(path.join(REPO, 'main.js'), 'utf8');
  assert.match(main, /name: 'bosses-dump\.json',\s*script: 'fetch-bosses\.js'/, 'bosses-dump 没进每日更新');
  assert.match(main, /name: 'bosses-live\.json',\s*script: 'update-bosses\.js'/, 'bosses-live 没进每日更新');
  assert.match(main, /--out=data\/bosses-live\.json/, '运行时没走覆盖层模式（会去改写 maps-dump.json）');
});

test('打包白名单带上两个 boss 脚本（否则打包版无法每日更新）', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8'));
  const files = pkg.build.files;
  assert.ok(files.includes('tools/fetch-bosses.js'), 'tools/fetch-bosses.js 不在 build.files');
  assert.ok(files.includes('tools/update-bosses.js'), 'tools/update-bosses.js 不在 build.files');
});
