'use strict';

/**
 * F3 模糊召回：精确索引认不全时仍能找到型号/名称相近的物品，
 * 但颜色或关键部位冲突时必须停下来让玩家点选，不能把相似当成确定。
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { buildEconIndex } = require('../src/econ-index');
const { rankOcrItems, sourceQueries } = require('../src/ocr-ranker');

const catalog = buildEconIndex({
  items: [
    { id: 'm-lok-handguard', name: 'AK-308 M-LOK 护木', short: 'AK-308 护木' },
    { id: 'rsp-red', name: 'RSP-30 反应式信号弹（红色）' },
    { id: 'rsp-green', name: 'RSP-30 反应式信号弹（绿色）' },
    { id: 'rsp-yellow', name: 'RSP-30 反应式信号弹（黄色）' },
    { id: 'rsp-blue', name: 'RSP-30 反应式信号弹（蓝色）' },
    { id: 'clin', name: 'Clin 玻璃清洁剂' },
    { id: 'vase', name: '古董花瓶' },
    { id: 'battery-1', name: '一号电池' },
    { id: 'battery-5', name: '五号电池' },
  ],
});

test('型号里只有一个字符认错：模糊索引能自动选回正确护木', () => {
  const r = rankOcrItems(catalog.byText, 'AK-308 M-L0X 护木');
  assert.strictEqual(r.decision, 'auto');
  assert.strictEqual(r.candidates[0].item.id, 'm-lok-handguard');
  assert.ok(r.margin > 0.1);
});

test('颜色字认错：四种颜色分数接近时必须进入 ambiguous', () => {
  const r = rankOcrItems(catalog.byText, 'RSP-30 反应式信号弹（红错）');
  assert.strictEqual(r.decision, 'ambiguous');
  assert.ok(r.candidates.length >= 3);
  assert.strictEqual(r.candidates[0].item.id, 'rsp-red');
});

test('型号全对但关键部位不同：字符很像也不能自动认成护木', () => {
  const r = rankOcrItems(catalog.byText, 'AK-308 M-LOK 枪托');
  assert.strictEqual(r.decision, 'ambiguous');
});

test('结构化位置先按左到右排，价格/百分比不能拿来认物品', () => {
  const detail = {
    lines: [
      { text: '156 000 ₽', score: 0.99, box: [300, 5, 420, 30] },
      { text: '花瓶', score: 0.99, box: [180, 4, 240, 28] },
      { text: 'Clin 玻璃清洁济', score: 0.91, box: [2, 4, 170, 28] },
    ],
  };
  const qs = sourceQueries(detail);
  assert.strictEqual(qs[0].text, 'Clin 玻璃清洁济');
  assert.ok(!qs.some((q) => /^156/.test(q.text)), '数量/价格进了物品查询');
  const r = rankOcrItems(catalog.byText, detail);
  assert.strictEqual(r.decision, 'auto');
  assert.strictEqual(r.candidates[0].item.id, 'clin');
});

test('低置信度会拉低总分，但仍保留为候选供人确认', () => {
  const high = rankOcrItems(catalog.byText, { lines: [{ text: 'RSP-30 反应式信号弹（红错）', score: 1, box: [0, 0, 1, 1] }] });
  const low = rankOcrItems(catalog.byText, { lines: [{ text: 'RSP-30 反应式信号弹（红错）', score: 0.05, box: [0, 0, 1, 1] }] });
  assert.ok(low.candidates[0].score < high.candidates[0].score, '置信度没有参与排序');
  assert.strictEqual(low.decision, 'ambiguous');
});

test('只有一个字的不同电池也必须让人选，不能按模糊分硬猜', () => {
  const r = rankOcrItems(catalog.byText, '号电池');
  assert.notStrictEqual(r.decision, 'auto');
});

test('候选点选三层接线：浮窗 -> preload -> 主进程，并校验来源与候选 id', () => {
  const root = path.join(__dirname, '..');
  const main = fs.readFileSync(path.join(root, 'main.js'), 'utf8');
  const preload = fs.readFileSync(path.join(root, 'preload.js'), 'utf8');
  assert.match(preload, /ocrPick: \(id\) => ipcRenderer\.send\('ocr:pick', String\(id \|\| ''\)\)/);
  const at = main.indexOf("ipcMain.on('ocr:pick'");
  assert.ok(at > 0, '主进程没接候选点选');
  const fn = main.slice(at, main.indexOf('// 钥匙详情', at));
  assert.match(fn, /e\.sender !== ocrPriceWin\.webContents/, '没校验候选点击来自查价浮窗');
  assert.match(fn, /old\.candidates\.some/, '没校验点的是本次给出的候选');
  assert.match(fn, /ocrMatchedPayload\(it, mode,/, '点选后没按同一套口径重算价格和需求');
});
