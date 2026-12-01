/**
 * 钥匙详情的「打开中文 Wiki」按钮。
 *
 * 用户原话（2026-11-11）："也加一个打开中午wiki的按钮"（= 中文 wiki）。
 * 物品详情一直有这个按钮，钥匙详情漏了 —— 这是补上那一个。
 *
 * 这里守四件事：
 *  1. 钥匙详情里真有这个按钮，而且用的是 `k.id`（不是名字：中文名拿去当 URL 会 404）；
 *  2. URL 和物品详情同一条规则（`https://www.eftarkov.com/item/<id>`），两边别各写一套；
 *  3. 走 `data-act="open-url"` 的 document 委托 —— 详情是 innerHTML 整块换的，
 *     单独绑 addEventListener 会在下一次重画后失效；
 *  4. 不写死任何 id（数据换了按钮还得对）。
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const REPO = path.join(__dirname, '..');
const read = (...p) => fs.readFileSync(path.join(REPO, ...p), 'utf8');
const SRC = read('renderer', 'library.js');

/** 取某个函数体（到下一个顶层 function 为止） */
function fnBody(name) {
  const at = SRC.indexOf('function ' + name + '(');
  assert.ok(at > 0, '找不到 ' + name);
  const next = SRC.indexOf('\nfunction ', at + 10);
  return SRC.slice(at, next > 0 ? next : at + 3000);
}

test('钥匙详情有「打开中文 Wiki」，URL 用 id 拼', () => {
  const body = fnBody('showKeyDetail');
  assert.match(body, /data-act="open-url"/, '按钮没走 open-url 委托');
  assert.match(body, /data-url="https:\/\/www\.eftarkov\.com\/item\/' \+ escapeHtml\(k\.id\) \+ '/,
    '钥匙的 wiki 链接不是用 id 拼的（用名字会 404）');
  assert.match(body, /打开中文 Wiki/, '按钮文案不见了');
});

test('物品详情用的是同一条 URL 规则（两边别各写一套）', () => {
  const body = fnBody('showItemDetail');
  assert.match(body, /https:\/\/www\.eftarkov\.com\/item\/' \+ escapeHtml\(it\.id\)/,
    '物品详情的 wiki 链接规则变了 —— 钥匙那边要跟着改');
});

test('靠 document 上的 data-act 委托，不单独绑事件（innerHTML 会整块换）', () => {
  const body = fnBody('showKeyDetail');
  assert.doesNotMatch(body, /addEventListener\('click'/, '详情里别单独绑 click，重画后就失效了');
  assert.match(SRC, /document\.addEventListener\('click', function \(e\) \{\s*const el = e\.target\.closest\('\[data-act\]'\)/,
    'document 上的 data-act 委托没了');
  assert.match(SRC, /else if \(act === 'open-url'\) \{\s*e\.preventDefault\(\);\s*api\.openExternal\(el\.getAttribute\('data-url'\)\);/,
    'open-url 分支没了（或者没走 api.openExternal）');
});

test('不写死 id：按钮指向当前选中的那把钥匙', () => {
  const body = fnBody('showKeyDetail');
  assert.doesNotMatch(body, /eftarkov\.com\/item\/[0-9a-f]{24}/,
    '别把某一把钥匙的 id 写死在模板里');
});
