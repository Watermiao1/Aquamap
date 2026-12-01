'use strict';

/**
 * OCR 查价宽度探测：自适应爬坡 + 方向翻转后二分。
 *
 * 用户 2026-11-13 定稿：
 *   "上次成功宽度 →（如果搜出多个 +50px；没搜到 -50px）→ 如果最近两次
 *    一个多结果一个搜到，那么就二分法"
 *   "默认宽度 200px"
 *
 * 用户 2026-11-14："不同分辨率和缩放下都应该自适应" —— 探测宽度的单位改成
 * **物理像素**，默认值 = 150% 缩放下 200 DIP / 50 DIP 步长 / 300 DIP 上限的等效值：
 *   300 / 75 / 450，下限 60。
 * 这样 100%、125%、150%、200% 缩放的玩家截到的都是同一块真实画面。
 */

const test = require('node:test');
const assert = require('node:assert');

const { createWidthProbe, sliceOcrText, sliceIsSpecific, ocrLineCandidates, DEFAULT_W, STEP_W, MAX_W, MIN_W } = require('../src/ocr-width-scan.js');

test('常量按物理像素定义（150% 缩放下 200/50/300 DIP 的等效值）', () => {
  assert.strictEqual(DEFAULT_W, 300, '默认起点不是 300 物理像素');
  assert.strictEqual(STEP_W, 75, '步长不是 75 物理像素');
  assert.strictEqual(MAX_W, 450, '上限不是 450 物理像素');
  assert.strictEqual(MIN_W, 60, '下限不是 60 物理像素');
});

test('默认起点 300 物理像素', () => {
  const p = createWidthProbe();
  assert.strictEqual(p.next(), 300);
});

test('有历史时起点就是上次成功宽度', () => {
  const p = createWidthProbe({ start: 375 });
  assert.strictEqual(p.next(), 375);
});

test('搜出多个 → +75 加宽', () => {
  const p = createWidthProbe();
  assert.strictEqual(p.next(), 300);
  p.feed(300, 2);
  assert.strictEqual(p.next(), 375);
  p.feed(375, 3);
  assert.strictEqual(p.next(), 450);
});

test('没搜到 → -75 收窄', () => {
  const p = createWidthProbe();
  assert.strictEqual(p.next(), 300);
  p.feed(300, 0);
  assert.strictEqual(p.next(), 225);
  p.feed(225, 0);
  assert.strictEqual(p.next(), 150);
});

test('一档命中就收工，不再试其它宽度', () => {
  const p = createWidthProbe();
  assert.strictEqual(p.next(), 300);
  p.feed(300, 1);
  assert.strictEqual(p.done, true);
  assert.strictEqual(p.next(), null);
  assert.strictEqual(p.tries, 1, '一档命中却还多试了');
});

test('方向翻转：300 多个 → 375 没搜到 → 二分 338', () => {
  const p = createWidthProbe();
  p.next(); p.feed(300, 2);   // 多个 → 加宽
  assert.strictEqual(p.next(), 375);
  p.feed(375, 0);             // 没搜到 → 现在有翻转，二分
  assert.strictEqual(p.next(), 338, '300 多个 + 375 没搜到，应该补测 338');
  p.feed(338, 1);
  assert.strictEqual(p.done, true);
  assert.strictEqual(p.next(), null);
});

test('二分没中继续二分（338 也没有 → 319）', () => {
  const p = createWidthProbe();
  p.next(); p.feed(300, 2);
  p.next(); p.feed(375, 0);
  assert.strictEqual(p.next(), 338);
  p.feed(338, 0);
  assert.strictEqual(p.next(), 319, '应该在 300~338 之间继续二分（(300+338)/2）');
});

test('二分中点还是多个 → 往"没搜到"那一侧继续二分', () => {
  const p = createWidthProbe();
  p.next(); p.feed(300, 2);
  p.next(); p.feed(375, 0);
  assert.strictEqual(p.next(), 338);
  p.feed(338, 3);             // 338 还是多个
  const w = p.next();
  assert.ok(w > 338 && w < 375, `应该在 338~375 之间继续二分，实际 ${w}`);
});

test('反方向翻转也二分（窄了反而多个、宽了没搜到）', () => {
  const p = createWidthProbe();
  p.next(); p.feed(300, 0);   // 没搜到 → 收窄
  assert.strictEqual(p.next(), 225);
  p.feed(225, 2);             // 窄了反而多个 → 二分
  assert.strictEqual(p.next(), 263);
});

test('撞到宽度上限就反向试，不无限循环', () => {
  const p = createWidthProbe({ start: 450 });
  assert.strictEqual(p.next(), 450);
  p.feed(450, 3);             // 多个，但 525 被夹回 450（已试）→ 反向 375
  assert.strictEqual(p.next(), 375);
  p.feed(375, 3);             // 还是多个 → 450 已试 → 反向 300
  assert.strictEqual(p.next(), 300);
});

test('贴屏幕右边缘：起点按可用宽度夹取', () => {
  const p = createWidthProbe({ availW: 180, start: 450 });
  assert.strictEqual(p.next(), 180, '起点 450 必须夹到可用宽度 180');
  // 之后收窄也不能低于 60 的下限
  let w;
  while ((w = p.next()) != null) {
    assert.ok(w >= 60 && w <= 180, `越界宽度：${w}`);
    p.feed(w, 0);
  }
});

test('最多 8 次，绝不无限探', () => {
  const p = createWidthProbe();
  let n = 0;
  let w;
  while ((w = p.next()) != null) { n += 1; p.feed(w, 2); } // 永远多个 → 一路加宽
  assert.ok(n <= 8, `识别次数超过上限：${n}`);
  assert.strictEqual(p.done, false, '没收敛就不能标成 done（调用方要走兜底逻辑）');
});

test('收敛后 feed 再多次也不会复活', () => {
  const p = createWidthProbe();
  p.next(); p.feed(300, 1);
  assert.strictEqual(p.done, true);
  p.feed(375, 3);
  assert.strictEqual(p.done, true);
  assert.strictEqual(p.next(), null);
});

test('0 结果不算收敛，调用方要拿 bestGuess 兜底', () => {
  const p = createWidthProbe({ maxTries: 2 });
  p.next(); p.feed(300, 0);
  p.next(); p.feed(225, 0);
  assert.strictEqual(p.done, false);
  assert.strictEqual(p.next(), null);
});

// ── 2026-11-14 追加：一次 OCR 之后，逐级截取**文字** ──────────────────
// 用户："截图 ocr 识别一次然后逐级截取文字" —— 框只截一次，后面全是纯字符串操作。
test('sliceOcrText：宽度到顶就给全文，一个字都不切', () => {
  const t = 'Ars Arma CPCMOD.1插板胸挂（A-TACS FG 迷彩）';
  assert.strictEqual(sliceOcrText(t, 450, 450), t);
  assert.strictEqual(sliceOcrText(t, 500, 450), t);
});

test('sliceOcrText：按比例截前缀，且只落在词边界（不切半个词）', () => {
  const t = 'Ars Arma CPCMOD.1 插板胸挂 A-TACS';
  for (let w = 60; w <= 450; w += 15) {
    const slice = sliceOcrText(t, w, 450);
    assert.ok(t.startsWith(slice), `w=${w} 截出来的不是原文前缀`);
    assert.ok(slice.length === t.length || /\s/.test(t[slice.length]),
      `w=${w} 把词切成了半截`);
  }
});

test('sliceOcrText：换行原样保留（matchItems 靠行结构排词优先级）', () => {
  const t = 'Ars\nArma CPCMOD.1插板胸挂（A-TACS FG 迷彩）';
  assert.strictEqual(sliceOcrText(t, 450, 450), t);
  assert.ok(sliceOcrText(t, 300, 450).includes('\n'), '折行信息被吃掉了');
});

test('sliceOcrText：空文本 / 非法宽度不炸', () => {
  assert.strictEqual(sliceOcrText('', 300, 450), '');
  assert.strictEqual(sliceOcrText(null, 300, 450), '');
  assert.ok(sliceOcrText('abc', 300, 0).length > 0);
});

test('sliceIsSpecific：单个短词不算收敛（Ars 会认成 ARS 枪托）', () => {
  assert.strictEqual(sliceIsSpecific('Ars'), false);
  assert.strictEqual(sliceIsSpecific('ARS'), false);
  assert.strictEqual(sliceIsSpecific('M4'), false);
  assert.strictEqual(sliceIsSpecific('Salewa急救包'), true, '长单词仍要允许收敛');
  assert.strictEqual(sliceIsSpecific('Ars Arma'), true, '两个词就够具体');
  assert.strictEqual(sliceIsSpecific('Ars\nArma'), true, '折成两行也算两个词');
});

test('ocrLineCandidates：先单行、保持引擎给的最左优先顺序，组合片段排在后面', () => {
  const c = ocrLineCandidates('清\nClin玻璃清洁剂\n花瓶\n156%');
  assert.deepStrictEqual(c.slice(0, 4), ['清', 'Clin玻璃清洁剂', '花瓶', '156%'],
    '单行必须按原始（最左优先）顺序，不能被长度重排');
  assert.strictEqual(c[4], '清 Clin玻璃清洁剂', '两行组合要排在全部单行之后');
  assert.strictEqual(c[c.length - 1], 'Clin玻璃清洁剂 花瓶 156%');
  assert.deepStrictEqual(ocrLineCandidates(''), []);
  assert.deepStrictEqual(ocrLineCandidates('RSP-30 反应式信号弹（红色）'), ['RSP-30 反应式信号弹（红色）']);
});
