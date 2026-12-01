'use strict';

/**
 * 任务 / 藏身处需求（OCR 浮窗里"这东西该卖还是该留"）。
 *
 * 这层的错法很隐蔽：浮窗照常弹、价格照常显示，只是少了一行提示 —— 而玩家正是
 * 靠那行提示决定"把 FIR 任务物品卖不卖"。所以这里既验纯函数，也拿真 dump 冒烟。
 */
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const fs = require('node:fs');
const { taskNeedsFor, buildHideoutIndex, hideoutNeedsFor, summarizeNeeds } = require('../src/ocr-needs');

const ROOT = path.join(__dirname, '..');
const readJson = (p) => JSON.parse(fs.readFileSync(path.join(ROOT, p), 'utf-8'));

test('任务需求：按模式取、带 FIR 标记、按需要数量降序', () => {
  const dump = {
    modes: {
      regular: {
        itemA: [
          { name: '小任务', traderName: 'Prapor', count: 2, foundInRaid: false },
          { name: '大任务', traderName: 'Therapist', count: 5, foundInRaid: true },
        ],
      },
      pve: {
        itemA: [{ name: 'PVE 专用任务', traderName: 'Skier', count: 1, foundInRaid: true }],
      },
    },
  };
  const regular = taskNeedsFor(dump, 'regular', 'itemA');
  assert.deepStrictEqual(regular.map((x) => x.name), ['大任务', '小任务']);
  assert.strictEqual(regular[0].fir, true);
  assert.strictEqual(regular[1].fir, false);
  assert.strictEqual(regular[0].trader, 'Therapist');
  // PVE 与 PVP 是两套需求，不能串
  assert.strictEqual(taskNeedsFor(dump, 'pve', 'itemA')[0].name, 'PVE 专用任务');
  // 模式缺失时退回 regular（老 dump 只有一套的情况）
  assert.strictEqual(taskNeedsFor(dump, 'unknown', 'itemA').length, 2);
  // 没有这件物品 / dump 缺失：空数组，不抛
  assert.deepStrictEqual(taskNeedsFor(dump, 'regular', 'itemB'), []);
  assert.deepStrictEqual(taskNeedsFor(null, 'regular', 'itemA'), []);
});

test('藏身处需求：索引按 item 归并，同一物品多个模块都在，且按等级升序', () => {
  const modules = [
    { normalizedName: 'medstation', levels: [
      { level: 3, requirements: [{ item: 'X', count: 2 }] },
      { level: 1, requirements: [{ item: 'X', count: 1 }, { item: 'Y', count: 1 }] },
    ] },
    { normalizedName: 'workbench', levels: [{ level: 2, requirements: [{ item: 'X', count: 4 }] }] },
  ];
  const idx = buildHideoutIndex(modules);
  const x = hideoutNeedsFor(idx, 'X');
  assert.deepStrictEqual(x.map((r) => `${r.module}@${r.level}x${r.count}`), ['medstation@1x1', 'workbench@2x4', 'medstation@3x2']);
  assert.deepStrictEqual(hideoutNeedsFor(idx, 'Z'), []);
  assert.deepStrictEqual(hideoutNeedsFor(null, 'X'), []);
});

test('藏身处需求也带 FIR：dump 里 fir:true 的材料要标「需战局内带出」', () => {
  const modules = [
    { normalizedName: 'medstation', levels: [
      { level: 2, requirements: [{ item: 'X', count: 1, fir: true }, { item: 'Y', count: 1 }] },
    ] },
  ];
  const idx = buildHideoutIndex(modules);
  const x = hideoutNeedsFor(idx, 'X');
  assert.strictEqual(x[0].fir, true, '藏身处的 fir 标记被吞了（浮窗就不会提醒"别卖"）');
  assert.strictEqual(hideoutNeedsFor(idx, 'Y')[0].fir, false, '没标 fir 的不能瞎标');
  // 汇总行要把它带到 fir 字段上 —— 浮窗就是靠这个字段画红字的
  const s = summarizeNeeds([], x, 3);
  assert.strictEqual(s.rows[0].kind, 'hideout');
  assert.strictEqual(s.rows[0].fir, true, '汇总时把藏身处的 FIR 丢了');
  // 真数据：藏身处需求里确实有一批带 fir 的（317 条里 76 条）
  const market = readJson('data/market-dump.json');
  const real = buildHideoutIndex((market.hideout && market.hideout.modules) || []);
  let firCount = 0;
  let total = 0;
  for (const arr of real.values()) {
    for (const e of arr) { total++; if (e.fir) firCount++; }
  }
  assert.ok(total > 200, `藏身处需求条目太少（${total}）`);
  assert.ok(firCount > 30, `带 FIR 的藏身处需求太少（${firCount}）—— 是不是 dump 变了`);
});

test('展示行：每类最多 3 条，剩下的折成"还有 N 条"', () => {
  const tasks = [1, 2, 3, 4, 5].map((n) => ({ name: 'T' + n, count: n, fir: n % 2 === 0 }));
  const hideout = [1, 2].map((n) => ({ module: 'M' + n, level: n, count: n }));
  const s = summarizeNeeds(tasks, hideout, 3);
  assert.strictEqual(s.rows.length, 5);
  assert.deepStrictEqual(s.rows.map((r) => r.kind), ['task', 'task', 'task', 'hideout', 'hideout']);
  assert.strictEqual(s.rows[0].text, 'T1 ×1');
  assert.strictEqual(s.rows[1].fir, true);
  assert.deepStrictEqual(s.more, { tasks: 2, hideout: 0 });
  // 空输入不炸
  assert.deepStrictEqual(summarizeNeeds(null, undefined, 3), { rows: [], more: { tasks: 0, hideout: 0 } });
});

test('接线：浮窗真的会把需求画出来（并且窗口高度跟着内容走）', () => {
  const main = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf-8');
  assert.ok(/needsOfItem\(it\.id, mode\)/.test(main), '查价时没算需求');
  assert.ok(/class="needs"/.test(main), '浮窗 HTML 里没有需求区块');
  assert.ok(/需战局内带出/.test(main), 'FIR 提示丢了（那正是"别卖"的信号）');
  // 高度固定 220 的话，多了需求行就会被裁掉（overflow:hidden）
  assert.ok(/function ocrPriceHeight/.test(main), '浮窗高度没按内容算');
  assert.ok(/setSize\(360, ocrPriceHeight/.test(main), '复用浮窗时没有跟着内容改高度');
});

test('真数据冒烟：requirements-dump 能查到带 FIR 的任务，market-dump 的藏身处能建索引', () => {
  const req = readJson('data/requirements-dump.json');
  const items = Object.keys((req.modes && req.modes.regular) || {});
  assert.ok(items.length > 100, `任务需求物品太少（${items.length}），dump 是不是坏了？`);
  const withFir = items.find((id) => (req.modes.regular[id] || []).some((x) => x.foundInRaid === true));
  assert.ok(withFir, '找不到任何"需要战局内带出"的任务物品');
  const needs = taskNeedsFor(req, 'regular', withFir);
  assert.ok(needs.some((n) => n.fir && n.count > 0), 'FIR 需求没被正确解析');

  const mkt = readJson('data/market-dump.json');
  const modules = (mkt.hideout && mkt.hideout.modules) || [];
  assert.ok(modules.length >= 20, `藏身处模块太少（${modules.length}）`);
  const idx = buildHideoutIndex(modules);
  assert.ok(idx.size > 20, `藏身处需求索引太小（${idx.size}）`);
  // 卢布几乎每个模块都要，用它验"同一物品多条需求"
  const rub = hideoutNeedsFor(idx, '5449016a4bdc2d6f028b456f');
  assert.ok(rub.length > 5, `卢布应该被很多模块需要（实际 ${rub.length}）`);
});
