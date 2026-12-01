/**
 * 资料库里显示"跳蚤市场在卖几件"。
 *
 * 用户原话（2026-11-11）："能不能查询跳蚤内有几个在卖？放资料库里就好，不能买的不显示数量"。
 *
 * 数据本来就有：上游 `lastOfferCount` 早就被 `tools/fetch-economy.js` 抓进了
 * `economy-dump.json` 的 `p.<mode>.offers`（PVP/PVE 各一份），只是一直只在详情里以
 * "报价数"露过面。这里守四件事：
 *  1. 数据对得上：绝大多数物品带 offers，且带的一定 > 0（0 表示"没有"而不是"没人卖"）；
 *  2. **noFlea 优先**：上游对 278 件买不到的东西（多半是弹药）也给了 offers 残留数字，
 *     照抄就会显示一个买不到的数量 —— 判据必须是 noFlea，不是"有没有数字"；
 *  3. keys 数组里没有 types，钥匙那边的 noFlea 只能回 items 里按 id 查（`noFleaIdSet`）；
 *  4. 表格里 null -> 破折号，不显示 0、不显示 NaN。
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const REPO = path.join(__dirname, '..');
const read = (...p) => fs.readFileSync(path.join(REPO, ...p), 'utf8');
const dump = require(path.join(REPO, 'data', 'economy-dump.json'));

const items = dump.items || [];
const keys = dump.keys || [];
const offersOf = (x, mode) => {
  const q = x && x.p && x.p[mode || 'regular'];
  return q && typeof q.offers === 'number' ? q.offers : null;
};
const isNoFlea = (x) => ((x && x.types) || []).indexOf('noFlea') >= 0;

test('数据：大部分物品带挂单数，且带的一定 > 0', () => {
  const withOffers = items.filter((x) => offersOf(x) != null);
  assert.ok(withOffers.length > 3000,
    `只有 ${withOffers.length} 件物品带 offers，抓取脚本可能没取 lastOfferCount`);
  const zeros = withOffers.filter((x) => offersOf(x) <= 0);
  assert.strictEqual(zeros.length, 0,
    `${zeros.length} 件物品的 offers 是 0 或负数（${zeros.slice(0, 3).map((x) => x.name).join('、')}）` +
    ' —— 0 会被读成"有货没人卖"，真到这一步就要在 offersCell 里单独处理');
});

test('数据：noFlea 的东西上游也给 offers（所以判据必须靠 noFlea，不能靠"有没有数字"）', () => {
  const bad = items.filter((x) => isNoFlea(x) && offersOf(x) != null);
  // 这条断言的是"矛盾数据确实存在"。哪天上游清干净了，这里会红 ——
  // 那不是回归，是提醒：`cannotBuyOnFlea` 的 noFlea 分支可以留着（没坏处），但注释该更新。
  assert.ok(bad.length > 0,
    '上游已经没有 noFlea 却带 offers 的物品了：cannotBuyOnFlea 的注释需要更新（判据仍然保留）');
  // 买不到的东西一件都不许把数字带进表格：表格取数一律先过 cannotBuyOnFlea
  const src = read('renderer', 'library.js');
  assert.match(src, /offers: cannotBuyOnFlea\(it\) \? null :/,
    '物品行没走 cannotBuyOnFlea，弹药那 179 条会显示一个买不到的数量');
  assert.match(src, /offers: cannotBuyOnFlea\(k\) \? null :/,
    '钥匙行没走 cannotBuyOnFlea');
});

test('keys 数组里没有 types：钥匙的 noFlea 只能回 items 里查', () => {
  const withTypes = keys.filter((k) => Array.isArray(k.types));
  assert.strictEqual(withTypes.length, 0,
    `${withTypes.length} 把钥匙自己带 types 了 —— noFleaIdSet 的兜底可以简化`);
  assert.ok(isNoFlea(items.find((x) => x.id === keys[0].id)) !== undefined, 'items 里应该查得到钥匙');
  const src = read('renderer', 'library.js');
  assert.match(src, /function noFleaIdSet\(\)/, '缺少 noFleaIdSet：钥匙那边就没有 noFlea 判据了');
  assert.match(src, /return noFleaIdSet\(\)\.has\(item\.id\);/, 'cannotBuyOnFlea 没回查 items');
});

test('表格：null 显示破折号，不显示 0 / NaN', () => {
  const src = read('renderer', 'library.js');
  const at = src.indexOf('function offersCell');
  assert.ok(at > 0, '找不到 offersCell');
  const body = src.slice(at, at + 400);
  assert.match(body, /v == null \|\| v <= 0/, 'offersCell 必须把 null 和 0 都当"没有"');
  assert.match(body, /'<span class="cell-sub">—<\/span>'/, 'offersCell 的空值要渲染成破折号');
});

test('表格：物品页和钥匙页都有「在卖」这一列，排在价格后面', () => {
  const src = read('renderer', 'library.js');
  const cols = src.split('\n').filter((l) => /key: 'offers'/.test(l));
  assert.strictEqual(cols.length, 2, `「在卖」列应该正好 2 处（物品 + 钥匙），实际 ${cols.length}`);
  for (const line of cols) {
    assert.match(line, /label: '在卖'/);
    assert.match(line, /cell: function \(r\) \{ return offersCell\(r\.offers\); \}/);
    assert.match(line, /title: /, '表头要带悬停说明，不然"在卖"三个字不知道是件数');
  }
  // 列顺序：价格在前、在卖紧跟其后（把价格和挂单数放一起看才有意义）
  const itemBlock = src.slice(src.indexOf('const ITEM_COLUMNS'), src.indexOf('function renderItems'));
  const iFlea = itemBlock.indexOf("key: 'flea'");
  const iOffers = itemBlock.indexOf("key: 'offers'");
  assert.ok(iFlea > 0 && iOffers > iFlea, '「在卖」应该排在「当前跳蚤价」后面');
});

test('详情：跳蚤那一块也写「在卖（挂单数）」，且买不到的显示破折号', () => {
  const src = read('renderer', 'library.js');
  const at = src.indexOf('function fleaBlockHtml');
  const body = src.slice(at, at + 700);
  assert.match(body, /\['在卖（挂单数）', cannotBuyOnFlea\(item\) \? '—' : num\(q\.offers\)\]/,
    '详情里的挂单数没走 cannotBuyOnFlea，买不到的东西也会显示数字');
  assert.doesNotMatch(body, /'报价数'/, '「报价数」这词太技术，已改成「在卖（挂单数）」');
});

test('挂单数分模式：PVP 和 PVE 是两套市场，数字不一样', () => {
  const diff = items.filter((x) => {
    const a = offersOf(x, 'regular');
    const b = offersOf(x, 'pve');
    return a != null && b != null && a !== b;
  });
  assert.ok(diff.length > 100,
    `只有 ${diff.length} 件物品的 PVP/PVE 挂单数不同 —— offers 可能没按模式分开存`);
});
