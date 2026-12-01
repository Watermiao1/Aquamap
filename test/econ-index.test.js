/**
 * OCR 查价的索引必须**也认钥匙**。
 *
 * 用户原话（2026-11-11）："那么ocr匹配同时也要匹配钥匙"。
 *
 * 背景：数据里 `keys` 是 `items` 的子集（259/259 完全重合），所以"顺手就能认"是个
 * 隐式依赖 —— 哪天上游把 keys 从 items 里摘掉，查价会**悄悄**对钥匙失灵，浮窗只显示
 * "未匹配到物品"，没有任何报错。`src/econ-index.js` 把这条依赖显式化：索引 = items ∪ keys。
 *
 * 这里守四件事：
 *  1. 真实数据：keys 全部进索引，`keysAdded` 为 0（说明现在的 dump 里 keys 就在 items 里）；
 *  2. 真实数据：拿真钥匙名去 `matchItems`，能认出且被判成钥匙；
 *  3. 假数据（items 里**没有**钥匙）：索引仍然认得出来 —— 这就是防"哪天被摘掉"；
 *  4. `isKeyItem` 先看 keys 的 id 集合，光看 types 不够。
 */
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');

const { buildEconIndex, isKeyItem } = require('../src/econ-index.js');
const { matchItems } = require('../src/item-match.js');

const REPO = path.join(__dirname, '..');
const dump = require(path.join(REPO, 'data', 'economy-dump.json'));

test('真实数据：keys 全部进索引（现在 dump 里 keys 本来就在 items 里，keysAdded=0）', () => {
  const keys = dump.keys || [];
  const built = buildEconIndex(dump);
  assert.ok(keys.length > 100, `钥匙只有 ${keys.length} 条，数据可能没抓全`);
  assert.strictEqual(built.keyIds.size, keys.length, 'keyIds 数量和 keys 对不上');
  assert.strictEqual(built.keysAdded, 0,
    `有 ${built.keysAdded} 条钥匙不在 items 里（合并生效了）—— 说明上游数据变了，得看一眼`);
  // 每一把钥匙都能按 id 查到（钥匙页查价格/名称走 byId）
  const missing = keys.filter((k) => !built.byId.has(k.id));
  assert.strictEqual(missing.length, 0, `${missing.length} 把钥匙不在 byId 里：${missing.slice(0, 3).map((k) => k.name).join('、')}`);
});

test('真实数据：OCR 认得真钥匙名，并且判成钥匙', () => {
  const built = buildEconIndex(dump);
  const key = (dump.keys || []).find((k) => /工厂紧急出口/.test(k.name || '')) || (dump.keys || [])[0];
  assert.ok(key, '数据里一把钥匙都没有');
  const r = matchItems(built.byText, key.name);
  assert.ok(r.items.length >= 1, `OCR 认不出这把钥匙：「${key.name}」`);
  const hit = r.items.find((it) => it.id === key.id) || r.items[0];
  assert.strictEqual(hit.id, key.id, `认出来的不是这把钥匙：${hit.name}`);
  assert.strictEqual(isKeyItem(hit, built.keyIds), true, `${hit.name} 没被判成钥匙（浮窗就不会跳「钥匙」页）`);
});

test('假数据：items 里没有钥匙时，索引照样认得出来（防"哪天被摘掉"）', () => {
  const fake = {
    items: [{ id: 'i1', name: '急救包', short: '急救包', types: ['meds'] }],
    keys: [{ id: 'k1', name: '宿舍118房间钥匙', short: '118', weight: 0.01 }],
  };
  const built = buildEconIndex(fake);
  assert.strictEqual(built.keysAdded, 1, 'items 里没有这把钥匙，应该补进来');
  const r = matchItems(built.byText, '宿舍118房间钥匙');
  assert.strictEqual(r.items.length, 1, 'OCR 认不出只在 keys 里的钥匙');
  assert.strictEqual(r.items[0].id, 'k1');
  // 补进来的 stub 必须带 types，否则"这是钥匙"要靠 keyIds 兜（下面那条单测）
  assert.deepStrictEqual(r.items[0].types, ['keys']);
  assert.strictEqual(isKeyItem(r.items[0], built.keyIds), true);
  // byId 里也要有（钥匙页查价 / 名称都走它）
  assert.ok(built.byId.has('k1'), 'byId 里没有补进来的钥匙');
});

test('isKeyItem：先看 keys 的 id 集合，光看 types 不够', () => {
  const keyIds = new Set(['k1']);
  // 对象没有任何 types（老数据 / 精简过的 dump）：靠 id 集合也要认出来
  assert.strictEqual(isKeyItem({ id: 'k1', name: '某把钥匙' }, keyIds), true, '只按 types 判会漏');
  // 不在集合里但有 types 的（比如上游多给的）：也要认
  assert.strictEqual(isKeyItem({ id: 'x9', types: ['keys'] }, keyIds), true);
  // 普通物品
  assert.strictEqual(isKeyItem({ id: 'i1', types: ['meds'] }, keyIds), false);
  assert.strictEqual(isKeyItem(null, keyIds), false);
});

test('检测出什么就搜什么：只截到「办公室钥匙」时，短语就是「办公室钥匙」（不是物品全名）', () => {
  // 用户 2026-11-11："检测出是什么字就搜索什么 —— 检测海关 Tarcone 主管办公室钥匙后半段，
  // 办公室钥匙，应该只搜索办公室钥匙"。OCR 经常只框到名字的后半截（游戏里长名字会截断），
  // 这时认出来的"第一件"是 17 把里排第一的那把（海关 Tarcone 主管办公室钥匙），
  // 但**搜索框必须填检测出的「办公室钥匙」** —— 填全名就等于替用户挑了物品，列表只剩一行。
  const built = buildEconIndex(dump);
  const r = matchItems(built.byText, '办公室钥匙');
  assert.ok(r.items.length > 1, `「办公室钥匙」应该命中多把，实际 ${r.items.length} 把`);
  assert.strictEqual(r.phrase, '办公室钥匙',
    `短语被换成了「${r.phrase}」—— 资料库就只会搜到那一把，看不到别的"办公室钥匙"`);
  // 认到的那把仍然是它（点「搜」会落到钥匙页并选中它），只是搜索框不跟着变成全名
  assert.ok(/办公室钥匙/.test(r.items[0].name), '第一件不是办公室钥匙：' + r.items[0].name);
});

test('检测出完整名字时，短语就是那串字本身', () => {
  const built = buildEconIndex(dump);
  const r = matchItems(built.byText, '海关 Tarcone 主管办公室钥匙');
  assert.strictEqual(r.items.length, 1);
  assert.strictEqual(r.phrase, '海关 Tarcone 主管办公室钥匙');
});
