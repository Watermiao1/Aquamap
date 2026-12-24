'use strict';

/**
 * 查价浮窗上「跳蚤价」后面那个很小的数据时间。
 *
 * 用户要求："在跳蚤价三个字后面加一个很小的时间，表示跳蚤市场价格的时间"。
 * 价格每 10 分钟刷一次，玩家需要知道眼前这个数字是什么时候的。
 *
 * 要点：
 *   1. 时间来自 economy-dump.json 的 fetchedAt（不是"现在"，是数据抓取时间）；
 *   2. 只显示 HH:MM，字号 9.5px、灰色，不能抢跳蚤价本身的视觉重量；
 *   3. 没时间/非法时间就不显示（别渲染出空标签或 NaN:NaN）；
 *   4. 不能把浮窗撑高 —— 高度是量出来的（见 ocr-popup-size.test.js），
 *      多一行小字会让卡片底部又被裁掉。
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf-8');
const main = read('main.js');
const { clockText } = require('../src/time-text.js');

test('clockText：HH:MM，空值/非法值给空串', () => {
  const d = new Date(2026, 10, 2, 13, 20, 45);
  assert.strictEqual(clockText(d.toISOString()), '13:20');
  assert.strictEqual(clockText(new Date(2026, 10, 2, 9, 5)), '09:05', '个位数要补零');
  assert.strictEqual(clockText(null), '');
  assert.strictEqual(clockText(''), '');
  assert.strictEqual(clockText('不是时间'), '');
});

test('主进程：浮窗小字优先显示本地价格快照时间，上游 updated 放悬停提示', () => {
  // 2026-11-23 起：dump 在 worker 里解析，fetchedAt 跟着结果一起回来
  const warm = main.slice(main.indexOf('function warmEconIndex('), main.indexOf('function ensureEconIndex('));
  assert.match(warm, /econFetchedAt = msg\.fetchedAt \|\| null;/, '没从 worker 结果里记 fetchedAt');
  // 上游 2.6.9：单件 p.<mode>.updated 可能几小时不刷新，小字改为本地价格快照时间；
  // 上游单件时间仍保留在 priceUpstreamAt，由 atHtml 的悬停提示展示。
  assert.match(main, /const upAt = \(payload\.match && payload\.match\.updated\) \|\| null;/, '没取上游 updated');
  assert.match(main, /payload\.priceAt = econFetchedAt \|\| upAt \|\| null;/, 'payload 没先取本地快照时间、再兜底上游时间');
  assert.match(main, /payload\.priceClock = clockText\(payload\.priceAt\);/, 'payload 没带 priceClock');
  assert.match(main, /payload\.priceUpstreamAt = upAt;/, '悬停提示丢了上游单件更新时间');
});

test('浮窗：小时间挂在「跳蚤价」后面，样式不抢眼也不撑高', () => {
  assert.match(main, /<span class="k">跳蚤价'\+atHtml\(p\)\+'<\/span>/, '「跳蚤价」后面没插入时间');
  assert.match(main, /function atHtml\(p\)\{/, '没有 atHtml（会渲染出空标签）');
  assert.match(main, /if\(!p\.priceClock\) return '';/, '没时间时没短路');
  // 样式：字号小于正文、灰色
  const css = main.match(/\.row\.flea \.at \{[^}]*\}/);
  assert.ok(css, '没有 .row.flea .at 样式');
  assert.match(css[0], /font-size:\s*9\.5px/, '时间字号不够小');
  assert.match(css[0], /color:\s*#6b7280/, '时间颜色不是灰色');
  // 行高由 .row 的 15px 数值撑，9.5px 的 inline span 不会改变行高
  assert.ok(!/\.row\.flea \.at \{[^}]*display:\s*block/.test(css[0]), '时间不能变成块级（会撑高一行）');
});
