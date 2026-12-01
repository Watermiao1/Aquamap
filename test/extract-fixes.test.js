'use strict';

/**
 * 撤离点串图纠正（data/extract-fixes.json）。
 *
 * 用户 2026-11-17："中心区这个UN路障是怎么回事" → "还有个scav地堡！？你把中心区和森林搞错了？"
 * 上游中心区 extracts 里确实混进了森林的两条：UN路障、Scav地堡，坐标和森林几乎完全一样。
 * maps-dump.json 会被 fetch:data 覆盖，所以删除纠正放 extract-fixes.json，由 maps-data 加载时处理。
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const REPO = path.join(__dirname, '..');
const DATA = path.join(REPO, 'data');
const DUMP = path.join(DATA, 'maps-dump.json');
const CENTER = '653e6760052c01c1c805532f';
const FOREST = '5704e3c2d2720bac5b8b4567';

function freshLoad() {
  delete require.cache[require.resolve('../src/maps-data')];
  const md = require('../src/maps-data');
  md.load(DUMP, { dataRoot: DATA });
  return md;
}

test('extract-fixes.json 结构合法，只针对中心区删两条', () => {
  const ov = JSON.parse(fs.readFileSync(path.join(DATA, 'extract-fixes.json'), 'utf8'));
  assert.ok(ov._note && ov._note.length > 10, '缺少 _note');
  const center = ov.maps && ov.maps[CENTER];
  assert.ok(center, '缺少中心区条目');
  assert.deepStrictEqual(center.removeExtracts, ['UN路障', 'Scav地堡']);
  assert.match(center._reason, /森林/, '要写清是森林串过来的');
});

test('中心区加载后不再有 UN路障 / Scav地堡', () => {
  const md = freshLoad();
  const center = md.getById(CENTER);
  const names = (center.extracts || []).map((e) => e.name);
  assert.ok(!names.includes('UN路障'), '中心区还留着 UN路障');
  assert.ok(!names.includes('Scav地堡'), '中心区还留着 Scav地堡');
  // 该有的中心区撤离点不能被误删
  for (const name of ['Nakatani地下室楼梯', 'Scav检查站（合作撤离点）', 'Tartowers销售办公室', 'Mira 大道（信号弹）', 'EMERCOM 检查站', '警方封锁线（载具撤离点）']) {
    assert.ok(names.includes(name), `中心区少了 ${name}`);
  }
  const stat = md.extractFixStats();
  // 2026-11-29 加了立交桥「围栏破洞」（游戏内已移除），所以是 3
  assert.strictEqual(stat.removed, 3);
  assert.ok(stat.maps.includes('中心区'));
});

test('森林自己的 UN路障 / Scav地堡不能被误删', () => {
  const md = freshLoad();
  const forest = md.getById(FOREST);
  const names = (forest.extracts || []).map((e) => e.name);
  assert.ok(names.includes('UN路障'), '森林的 UN路障被误删了');
  assert.ok(names.includes('Scav地堡'), '森林的 Scav地堡被误删了');
});

test('主进程 fallback 也调用 applyExtractFixes（不能只在 load 里修）', () => {
  const main = fs.readFileSync(path.join(REPO, 'main.js'), 'utf8');
  assert.match(main, /mapsData\.applyExtractFixes\(raw\.maps, DATA_DIR\)/, 'main.js fallback 没删串图撤离点');
});
