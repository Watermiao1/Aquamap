'use strict';

/**
 * 搜索卡顿（用户原话 2026-11-12："搜索逻辑会导致卡顿"）。
 *
 * 实测（隔离实例 + CDP 量最长帧）：
 *   - 地图任务线 `#ql-q`、任务面板 `#quest-q`：5~6ms，不是元凶；
 *   - 资料库 `#q`：**22~31ms**，其中折叠占 12ms 左右。
 *
 * 两处改动，这个文件守两件事：
 *   A. 资料库：物品对象折叠值用 WeakMap 缓存，每次按键从 ~2.7 万次 foldText 降到查表；
 *   B. 地图：`refreshQuests({ listOnly: true })` 搜索时**不**跑 `syncQuestLayer()`
 *      （那会遍历 559 个任务重算几何），只重画列表。
 *
 * 注意：**不要**把缓存做成"按字符串记忆化 foldText"——实测冷 12.4ms / 热 13.7ms，
 * 更慢（Map 查一次 ≈ 折一次的耗时）。这条踩过，见 CHANGELOG。
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf-8');
const { foldText } = require('../src/search-fold.js');

/**
 * 从 renderer/library.js 里把搜索那四个纯函数抠出来跑。
 * （library.js 是 ESM 且模块顶层就摸 DOM，直接 import 会炸，只能切片求值。）
 */
function loadSearchHelpers() {
  const js = read('renderer/library.js');
  const start = js.indexOf('function queryTokens(');
  const end = js.indexOf('/* ====', start);
  assert.ok(start > 0 && end > start, '抠不到 queryTokens..matchFields 这段');
  const src = js.slice(start, end);
  // eslint-disable-next-line no-new-func
  const factory = new Function('foldText', `${src}\nreturn { queryTokens, matchText, foldedFields, matchFields, FOLDED_FIELDS };`);
  return factory(foldText);
}

const H = loadSearchHelpers();

test('matchFields 与「matchText(a)||matchText(b)||…」结果完全一致（拿真实数据跑）', () => {
  const econ = JSON.parse(read('data/economy-dump.json'));
  const items = econ.items || [];
  const KEYS = ['name', 'short', 'id', 'nameEn', 'shortEn'];
  const queries = ['hawk', 'hawk 火药', '3-[b-TG', 'm4a1', 'ＡＫ', '信号弹', '不存在的东西zzz', ''];
  for (const raw of queries) {
    const q = H.queryTokens(raw);
    const a = items.filter((it) => H.matchFields(it, KEYS, q)).map((it) => it.id);
    const b = items.filter((it) => KEYS.some((k) => H.matchText(it[k], q))).map((it) => it.id);
    assert.deepStrictEqual(a, b, `查询「${raw}」两种写法结果不同（${a.length} vs ${b.length}）`);
  }
  // 顺带确认查询真的能命中（别为了等价把功能改没了）
  const q = H.queryTokens('hawk');
  assert.ok(items.some((it) => H.matchFields(it, KEYS, q)), 'matchFields 搜 hawk 一个都没命中');
});

test('空查询一律放行（不能因为缓存把"没搜索"变成"全不匹配"）', () => {
  const it = { name: 'AK-74', short: 'AK', id: 'x', nameEn: 'AK-74', shortEn: 'AK' };
  assert.strictEqual(H.matchFields(it, ['name'], []), true);
  assert.strictEqual(H.matchFields(it, ['name'], null), true);
  assert.strictEqual(H.matchFields(it, ['name'], H.queryTokens('   ')), true);
});

test('折叠值确实被缓存：同一件物品第二次查询不再调 foldText', () => {
  const it = { name: '柯尔特 M4A1', short: 'M4A1', id: '544a16dc', nameEn: 'Colt M4A1', shortEn: 'M4A1' };
  let calls = 0;
  // 换一份带计数的 foldText 重新求值，才能数到调用次数
  const js = read('renderer/library.js');
  const start = js.indexOf('function queryTokens(');
  const end = js.indexOf('/* ====', start);
  // eslint-disable-next-line no-new-func
  const counting = new Function('foldText', `${js.slice(start, end)}\nreturn { queryTokens, foldedFields };`)(
    (s) => { calls += 1; return foldText(s); },
  );
  const q = counting.queryTokens('m4a1'); // 1 次（查询串自己折一次）
  assert.strictEqual(calls, 1);
  counting.foldedFields(it, ['name', 'short', 'id', 'nameEn', 'shortEn']);
  assert.strictEqual(calls, 6, `首轮应折 5 个字段（+1 次查询串），实际 ${calls}`);
  counting.foldedFields(it, ['name', 'short', 'id', 'nameEn', 'shortEn']);
  assert.strictEqual(calls, 6, `第二轮还在折叠（${calls - 6} 次）—— 缓存没生效`);
  // 缺失字段直接当空串，不该白折一次
  counting.foldedFields(it, ['types']);
  assert.strictEqual(calls, 6, '不存在的字段也去折叠了');
  // 换字段名要能折出新值，不能返回旧字段的缓存
  it.wiki = 'Colt M4A1';
  counting.foldedFields(it, ['wiki']);
  assert.strictEqual(calls, 7, '新字段没折');
});

test('资料库热路径都走 matchFields（物品/钥匙/弹药/装备/转卖/收藏品）', () => {
  const js = read('renderer/library.js');
  assert.match(js, /const ITEM_SEARCH_KEYS = \['name', 'short', 'id', 'nameEn', 'shortEn'\];/, '物品搜索字段表没抽出来');
  const hits = (js.match(/matchFields\(/g) || []).length;
  assert.ok(hits >= 6, `只有 ${hits} 处用 matchFields（物品/钥匙/弹药/装备/转卖/收藏品至少 6 处）`);
  // 每件物品 5 字段的老长链必须全部换掉
  assert.ok(!/matchText\(it\.name, q\) \|\|/.test(js), '物品页还在用 5 字段长链');
  // 物品页那条必须用字段表，不是手写数组（改了字段表就两边不一致）
  assert.match(js, /if \(!matchFields\(it, ITEM_SEARCH_KEYS, q\)\) continue;/, '物品页没走 ITEM_SEARCH_KEYS');
});

test('地图搜索只重画列表：refreshQuests 有 listOnly 短路，两处搜索都传了它', () => {
  const js = read('renderer/map.js');
  assert.match(js, /function refreshQuests\(\{ listOnly = false \} = \{\}\)/, 'refreshQuests 没有 listOnly 参数');
  const fnStart = js.indexOf('function refreshQuests(');
  const body = js.slice(fnStart, js.indexOf('if (autoOpen', fnStart));
  // listOnly 分支里不能出现重算几何/重画地图的调用
  const listOnlyBranch = body.slice(body.indexOf('if (listOnly'), body.indexOf('} else {'));
  for (const fn of ['syncQuestLayer', 'renderQuestCarry', 'renderLegend', 'renderMapSelect']) {
    assert.ok(listOnlyBranch.indexOf(fn) < 0, `listOnly 分支里还在调 ${fn}（搜索会白跑一遍全量几何）`);
  }
  assert.match(listOnlyBranch, /quest\.lastDrawn/, 'listOnly 分支没复用上次的地图结果');
  // 任务面板搜索
  assert.match(js, /setTimeout\(\(\) => refreshQuests\(\{ listOnly: true \}\), 120\)/, '任务面板搜索没走 listOnly + 防抖');
  // 任务线搜索（100ms 防抖，只重画列表）
  assert.match(js, /questLine\.searchTimer = setTimeout\(\(\) => qlRender\(\), 100\)/, '任务线搜索没防抖');
});

test('「已完成/不想做/失败被隐藏」那两句提示：有搜索词时不算（省两次全量 filterTasks）', () => {
  const js = read('renderer/map.js');
  assert.match(js, /const hiddenDoneCount = \(!filterOpts\.query && /, 'hiddenDoneCount 没加 !query 前置');
  assert.match(js, /const hiddenIgnoredCount = \(!filterOpts\.query && /, 'hiddenIgnoredCount 没加 !query 前置');
});
