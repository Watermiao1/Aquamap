'use strict';

/**
 * 数据时间显示上游时间（用户 2026-11-25）：
 * 资料库顶栏/来源页、OCR 查价浮窗，都要显示 tarkov.dev 那条数据的真实更新时间
 * （p.<mode>.updated），而不是我们本地 fetch 的 fetchedAt —— 两者能差好几个小时。
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const libSrc = fs.readFileSync(path.join(ROOT, 'renderer', 'library.js'), 'utf-8');
const mainSrc = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf-8');

test('资料库：upstreamDataTime 取 item 的上游 updated，不用 fetchedAt 当主显示', () => {
  assert.match(libSrc, /function upstreamDataTime\(\)/, '没有上游时间函数');
  const fn = libSrc.slice(libSrc.indexOf('function upstreamDataTime()'), libSrc.indexOf('function paintDataTime()'));
  assert.match(fn, /q\.updated/, '没取上游 updated');
  // 2026-11-30：必须扫**所有**价格记录取最新的一条。
  // 原来只取"第一条带 updated 的"，那可能是冷门物品几天前的挂单时间 ——
  // 数据每 10 分钟在刷、右上角时间却纹丝不动（用户报「更新了没写上去」）。
  assert.match(fn, /t > newest/, '没有比较取最新（又变回"第一条"了）');
  assert.ok(!/return q\.updated/.test(fn), '还在第一条命中就 return');
  // 顶栏必须用上游时间
  const paint = libSrc.slice(libSrc.indexOf('function paintDataTime()'), libSrc.indexOf('function paintDataTime()') + 300);
  assert.match(paint, /upstreamDataTime\(\)/, '顶栏还在用 fetchedAt');
  assert.ok(!/d\.fetchedAt/.test(paint), '顶栏不该再直接用 fetchedAt');
});

test('资料库来源页：数据时间用上游时间', () => {
  // 定位到"数据来源与版权"那块（不是物品详情的 522 行）
  const at = libSrc.indexOf('数据来源与版权');
  const block = libSrc.slice(at, at + 900);
  assert.match(block, /upstreamDataTime\(\)|upT/, '来源页还在用 fetchedAt');
  assert.ok(!/d\.fetchedAt/.test(block), '来源页不该再直接用 fetchedAt');
});

test('OCR 查价：显示本地价格快照时间，上游 updated 留在悬停提示', () => {
  const ps = mainSrc.slice(mainSrc.indexOf('function priceSummary('), mainSrc.indexOf('function traderName('));
  assert.match(ps, /updated:\s*\(p && p\.updated\)/, 'priceSummary 没带上游 updated');
  const at = mainSrc.indexOf('payload.priceAt =');
  const block = mainSrc.slice(at - 400, at + 200);
  assert.match(block, /payload\.match\.updated|upAt/, 'OCR 浮窗没保留上游时间');
  // 上游 2.6.9：单件 updated 可能几小时不动，浮窗小字改为本地价格快照时间；
  // 单件上游时间仍放在 priceUpstreamAt / 悬停提示，不丢失。
  assert.match(block, /payload\.priceAt = econFetchedAt \|\| upAt/, '浮窗没有优先显示本地快照时间');
  assert.match(block, /payload\.priceUpstreamAt = upAt/, '悬停提示丢了上游单件更新时间');
});
