'use strict';

/**
 * 地图 key 归属：活动变体图（万圣节「疫区」）不能抢走主图的 key。
 *
 * 用户反馈：普通工厂被识别成「工厂疫区」，实验室大概率同理。
 * 根因：data/maps-dump.json 里 halloween-factory / halloween-laboratory 排在最前面，
 * 而它们的 detail.key 与主图完全相同（factory / the-lab），
 * maps-data 的 byKey 又是"先到先得"，于是日志一进工厂就切到疫区图。
 *
 * 这些断言直接跑真实数据文件 —— 换数据后如果又冒出一个共用 key 的变体图，
 * 这里会立刻红。
 */

const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');

const mapsData = require('../src/maps-data.js');
const { RAIDCODE_TO_MAPKEY } = require('../src/constants.js');

const ROOT = path.join(__dirname, '..');
mapsData.load(path.join(ROOT, 'data', 'maps-dump.json'));

const FACTORY_ID = '55f2d3fd4bdc2d5f408b4567';
const LAB_ID = '5b0fc42d86f7744a585f9105';

test('getByKey(factory) 是普通工厂，不是工厂疫区', () => {
  const d = mapsData.getByKey('factory');
  assert.ok(d, 'key=factory 必须能查到');
  assert.strictEqual(d.id, FACTORY_ID, `factory 被 ${d.id}（${d.name}）抢走了`);
  assert.strictEqual(d.name, '工厂');
});

test('getByKey(the-lab) 是普通实验室，不是实验室疫区', () => {
  const d = mapsData.getByKey('the-lab');
  assert.ok(d, 'key=the-lab 必须能查到');
  assert.strictEqual(d.id, LAB_ID, `the-lab 被 ${d.id}（${d.name}）抢走了`);
  assert.strictEqual(d.name, '实验室');
});

test('日志里的 raidCode 走完整链路后落到主图', () => {
  // factory4_day / factory4_night 都映射到 key 'factory'
  for (const code of ['factory4_day', 'factory4_night', 'laboratory']) {
    const key = RAIDCODE_TO_MAPKEY[code];
    const d = mapsData.getByKey(key);
    assert.ok(d, `${code} -> ${key} 查不到图`);
    assert.ok(!/^halloween-/.test(d.id), `${code} -> ${key} 落到了活动图 ${d.id}`);
  }
});

test('变体图仍可按 id 精确访问（下拉框/任务统计还要用）', () => {
  const f = mapsData.getById('halloween-factory');
  const l = mapsData.getById('halloween-laboratory');
  assert.ok(f && f.name === '工厂疫区');
  assert.ok(l && l.name === '实验室疫区');
});

test('活动结束：下拉框里一张疫区图都没有', () => {
  const all = mapsData.listMaps();
  assert.ok(!all.some((m) => /^halloween-/.test(m.id)), '下拉框还混进了疫区图');
  assert.ok(all.length >= 10, '主图被误删了');
});

test('没有任何 key 被 halloween 变体占用（主图仍占 factory / the-lab）', () => {
  const all = mapsData.listMaps();
  for (const key of ['factory', 'the-lab']) {
    const byKey = mapsData.getByKey(key);
    assert.ok(byKey, `key ${key} 查不到`);
    assert.ok(!/^halloween-/.test(byKey.id), `key ${key} 被 ${byKey.id} 占了`);
  }
});
