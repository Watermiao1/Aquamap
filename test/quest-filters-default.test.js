'use strict';

/**
 * 任务侧边栏筛选的出厂值：**一个都不选**。
 *
 * 用户原话（2026-11-11）："软件默认任务过滤应该是一个不选"。
 * 以前 main.js 的出厂值是 mapOnly/locationOnly/checkedOnly 全 true —— 新装打开任务面板
 * 看到的是「还没有勾选任何任务。取消"已勾选"筛选…」，一片空白，像是任务库没加载。
 *
 * 两条要锁住的东西：
 *   1) 出厂值（main.js 的 defaults.quests + 渲染层的 QUEST_UI_DEFAULT）三个都是 false；
 *   2) 老存档的**一次性迁移**（src/quest-filters.js）：搬过之后用户自己勾的不能被再改回去。
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const { FACTORY_QUEST_FILTERS, FILTERS_REV, migrateQuestFilters } = require('../src/quest-filters');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf-8');

test('出厂值：三个筛选都是 false（主进程 + 渲染层两份默认值）', () => {
  assert.deepStrictEqual(
    { mapOnly: FACTORY_QUEST_FILTERS.mapOnly, locationOnly: FACTORY_QUEST_FILTERS.locationOnly, checkedOnly: FACTORY_QUEST_FILTERS.checkedOnly },
    { mapOnly: false, locationOnly: false, checkedOnly: false },
    'FACTORY_QUEST_FILTERS 应该是"一个都不选"');

  const main = read('main.js');
  const at = main.indexOf('quests: {');
  const block = main.slice(at, main.indexOf('// 剧情面板', at));
  for (const key of ['mapOnly', 'locationOnly', 'checkedOnly']) {
    assert.match(block, new RegExp(`\\b${key}: false,`), `main.js 的出厂值 ${key} 应该改成 false`);
    assert.doesNotMatch(block, new RegExp(`\\b${key}: true,`), `main.js 的出厂值 ${key} 还是 true`);
  }
  // 迁移要靠这个标记判断"搬过没有"，默认值里必须带上它
  assert.match(block, /filtersRev: 2,/, 'main.js 的出厂配置缺少 filtersRev');

  const map = read('renderer/map.js');
  const ui = map.slice(map.indexOf('const QUEST_UI_DEFAULT = {'), map.indexOf('const MAX_DRAWN_TASKS'));
  assert.match(ui, /mapOnly: false/, '渲染层 QUEST_UI_DEFAULT 的 mapOnly 应该改成 false');
  assert.match(ui, /locationOnly: false/, '渲染层 QUEST_UI_DEFAULT 的 locationOnly 应该改成 false');
  assert.match(ui, /checkedOnly: false/, '渲染层 QUEST_UI_DEFAULT 的 checkedOnly 应该是 false');
  assert.doesNotMatch(ui, /mapOnly: true|locationOnly: true|checkedOnly: true/, '渲染层默认值里还有 true');
});

test('老存档迁移：三个筛选拨回出厂值，其它设置一个不动', () => {
  const old = {
    checked: ['5c0d1c2b'], open: true, opacity: 0.48,
    mapOnly: true, locationOnly: true, checkedOnly: true, showKill: false, trader: 'mech',
  };
  const out = migrateQuestFilters(old);
  assert.strictEqual(out.mapOnly, false, '老存档的「本图」没被关掉');
  assert.strictEqual(out.locationOnly, false, '老存档的「有地点」没被关掉');
  assert.strictEqual(out.checkedOnly, false, '老存档的「已勾选」没被关掉');
  assert.strictEqual(out.filtersRev, FILTERS_REV, '没写版本标记，下次启动会再搬一遍');
  // 别的字段原样保留（勾选、透明度、商人过滤都不能丢）
  assert.deepStrictEqual(out.checked, ['5c0d1c2b']);
  assert.strictEqual(out.opacity, 0.48);
  assert.strictEqual(out.trader, 'mech');
  // 纯函数：入参不能被改
  assert.strictEqual(old.mapOnly, true, 'migrateQuestFilters 改了入参');
});

test('迁移只搬一次：搬过之后用户自己勾的筛选不会被改回去', () => {
  const after = { mapOnly: true, locationOnly: true, checkedOnly: false, filtersRev: FILTERS_REV };
  const out = migrateQuestFilters(after);
  assert.deepStrictEqual(out, after, '已经搬过的存档不该被再动一次');
});

test('没有 quests 对象 / 字段缺失也要给出完整的出厂值', () => {
  for (const input of [null, undefined, 'oops', [], 0]) {
    const out = migrateQuestFilters(input);
    assert.strictEqual(out.mapOnly, false, `输入 ${JSON.stringify(input)} 时 mapOnly 不对`);
    assert.strictEqual(out.locationOnly, false, `输入 ${JSON.stringify(input)} 时 locationOnly 不对`);
    assert.strictEqual(out.checkedOnly, false, `输入 ${JSON.stringify(input)} 时 checkedOnly 不对`);
    assert.strictEqual(out.filtersRev, FILTERS_REV, `输入 ${JSON.stringify(input)} 时没写版本标记`);
  }
  // 只有一部分键（更老的存档）也要补齐
  const partial = migrateQuestFilters({ open: false });
  assert.strictEqual(partial.open, false, '已有的字段被冲掉了');
  assert.strictEqual(partial.mapOnly, false);
});

test('main.js 真的走了这条迁移（不是光改默认值）', () => {
  const main = read('main.js');
  assert.match(main, /const \{ migrateQuestFilters \} = require\('\.\/src\/quest-filters'\)/, 'main.js 没 require 迁移函数');
  assert.match(main, /merged\.quests = migrateQuestFilters\(merged\.quests, defaults\.quests\)/,
    'loadSettings 里没把 quests 交给 migrateQuestFilters');
});
