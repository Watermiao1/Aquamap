'use strict';

/**
 * 回归：OCR 查价拿到的必须是 `{ items, phrase }`，不是裸数组。
 *
 * 曾经踩过的坑：main.js 里把 `findItemsByText`（只返回 items 数组）当成了
 * `matchItems`（返回 { items, phrase }）用，`found.items` 拿到 undefined，
 * `triggerOcrPrice` 在 `items.length` 处直接抛
 * `Cannot read properties of undefined (reading 'length')`，
 * 表现就是「按了快捷键什么都没出来 / OCR 直接用不了」。
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const main = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf-8');
const { matchItems, findItemsByText } = require('../src/item-match.js');

const index = new Map([
  ['rsp-30反应式信号弹红色', [{ id: 'a', name: 'RSP-30 反应式信号弹（红色）' }]],
  ['rsp-30反应式信号弹绿色', [{ id: 'b', name: 'RSP-30 反应式信号弹（绿色）' }]],
]);

test('matchItems 返回 { items, phrase }，items 是数组', () => {
  const r = matchItems(index, 'RSP-30 反应式信号弹（红色）');
  assert.ok(r && typeof r === 'object' && !Array.isArray(r), 'matchItems 没返回对象');
  assert.ok(Array.isArray(r.items), 'items 不是数组');
  assert.strictEqual(typeof r.phrase, 'string', 'phrase 不是字符串');
  assert.strictEqual(r.items.length, 1);
  assert.strictEqual(r.items[0].id, 'a');
});

test('findItemsByText 只返回数组（老接口，别拿去当对象用）', () => {
  const r = findItemsByText(index, 'RSP-30 反应式信号弹（红色）');
  assert.ok(Array.isArray(r), 'findItemsByText 应该返回数组');
});

test('main.js 必须 import matchItems（返回对象），不能 import findItemsByText', () => {
  assert.match(main, /const \{ matchItems \} = require\('\.\/src\/item-match'\)/,
    'main.js 没有 import matchItems');
  assert.ok(!/findItemsByText: matchItemsByText/.test(main),
    'main.js 又把 findItemsByText（返回数组）当成 matchItems 用了');
});

test('findItemsByText 包装函数把对象原样传出去（不能只取 .items）', () => {
  const at = main.indexOf('function findItemsByText(text)');
  assert.ok(at > 0, '找不到 main.js 的 findItemsByText 包装');
  const body = main.slice(at, at + 400);
  assert.match(body, /return matchItems\(econByText, text\)/, '包装函数没把 { items, phrase } 传出去');
});

test('triggerOcrPrice 用 found.items；单件定案时「搜」用物品名', () => {
  // 逐级加宽后 found 在循环里赋值（收敛/兜底两处），items 消费在循环之后
  const at = main.indexOf("let found = { items: [], phrase: '' };");
  assert.ok(at > 0, '找不到 triggerOcrPrice 里的 found 初始化');
  const seg = main.slice(at, main.indexOf('showOcrPopup(pt, disp, payload)', at));
  assert.match(seg, /found\.items/, '没用 found.items');
  // 2026-11-17 用户截图：OCR 原文是 `BNTIGzhel-K（彩瓷-K))防弹衣单衣` / `包糖糖糖28/70`，
  // 拿去搜会搜错；单件定案时直接用物品名。
  assert.match(seg, /if \(items\.length === 1\) searchText = items\[0\]\.name;/, '单件定案没改用物品名');
  assert.match(seg, /search: searchText\b/, '「搜」没有用 searchText');
  assert.ok(!/search: text\b/.test(seg), '「搜」又退回只搜第一行');
  assert.ok(!/search: found\.phrase/.test(seg), '「搜」又回到未清洗的匹配短语');
});

test('浮窗「搜」优先用 p.search（完整识别文字），p.text 只是标题第一行', () => {
  assert.match(main, /lastText = p\.search \|\| p\.text \|\| '';/,
    '浮窗该优先用主进程算好的完整识别文字');
  assert.ok(!/lastText = p\.text \|\| p\.search/.test(main),
    '浮窗又在用只截了第一行的 p.text（长名字会搜成半截词）');
});
