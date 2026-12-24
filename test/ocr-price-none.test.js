'use strict';

/**
 * 查价浮窗：没有成交价就写「无」，不许拿基准价冒充跳蚤价。
 *
 * 用户原话："如果只有基准价，没有 24h 均价的话，ocr 内的信息窗口就显示为无，
 * 不要写基准价格会骗人，因为这种一天都没的一般来说是跳蚤市场无法上架"。
 *
 * 背景：`priceSummary()` 原来三级兜底 `last -> avg -> base`。前两级是跳蚤成交价，
 * 第三级 `base` 是**物品手册价**（NPC 参考价），跟上架能不能卖掉没关系。
 * 一件东西如果连 24h 均价都没有，通常就是任务物品/禁止交易，跳蚤上架不了；
 * 这时候显示一个基准价，玩家会以为"能卖这个数"，比空着更误导。
 *
 * 这里不只做源码正则，还把浮窗里那段 `<script>` 抽出来**真跑一遍**（喂个假 DOM），
 * 因为模板字符串一改就容易拼错 —— 拼错了整个浮窗白屏，正则看不出来。
 *
 * 顺带钉住两个容易被改回去的点：
 *   1. 认到物品但没价 → 「跳蚤价 无」这一行**要占位**（高度估算也得算上，
 *      否则第一帧卡片底部会被裁，见 ocr-popup-size.test.js）；
 *   2. 只有**没认到物品**时才显示「未匹配到物品」—— 认到了却没价不算"没匹配"。
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf-8');
const main = read('main.js');

/** priceSummary 函数体（从函数头到下一个顶层 function） */
function priceSummaryBody() {
  const start = main.indexOf('function priceSummary');
  assert.ok(start > 0, '找不到 priceSummary');
  const end = main.indexOf('\nfunction traderName', start);
  assert.ok(end > start, 'priceSummary 后面找不到 traderName（切片边界变了）');
  return main.slice(start, end);
}

/**
 * 把浮窗 HTML 里那段脚本抽出来，用假 DOM 跑起来。
 * 返回 { emit } —— emit 就是主进程 `ocr:result` 那条通道（preload 里的 onOcrResult 回调）。
 */
function loadPopup() {
  const at = main.indexOf('function ocrPriceHtml');
  assert.ok(at > 0, '找不到 ocrPriceHtml（浮窗模板）');
  const src = main.slice(at);
  const open = src.indexOf('<script>');
  const close = src.indexOf('</script>');
  assert.ok(open > 0 && close > open, '浮窗里找不到 <script> 段');
  const code = src.slice(open + '<script>'.length, close);

  const els = Object.create(null);
  const el = (id) => {
    if (!els[id]) {
      els[id] = {
        id, innerHTML: '', textContent: '', disabled: false,
        listeners: Object.create(null),
        addEventListener(type, fn) { this.listeners[type] = fn; },
        getBoundingClientRect: () => ({ height: 120 }),
      };
    }
    return els[id];
  };
  const document = {
    getElementById: el,
    querySelector: () => ({ getBoundingClientRect: () => ({ height: 120 }) }),
  };
  let onResult = null;
  const picked = [];
  const window = {
    api: { ocrResize() {}, ocrPick(id) { picked.push(id); }, openLibrary() {}, onOcrResult(fn) { onResult = fn; } },
  };
  // new Function 只编译不执行顶层副作用以外的代码；这里真跑一遍，语法错会直接抛
  const factory = new Function('document', 'window', `${code}\nreturn { render: render };`);
  factory(document, window);
  assert.ok(onResult, '浮窗没注册 onOcrResult（主进程推过来的结果没人接）');
  return {
    rows: () => el('rows').innerHTML,
    emit: (p) => onResult(p),
    pick: (id) => el('rows').listeners.click({ target: { closest: () => ({ getAttribute: () => id }) } }),
    picked,
    el,
  };
}

test('价格口径：跳蚤价只认 last / avg，不再用基准价兜底', () => {
  const body = priceSummaryBody();
  assert.match(body, /if \(p\.last != null\) out\.flea = p\.last;/, '跳蚤价没用 last');
  assert.match(body, /else if \(p\.avg != null\) out\.flea = p\.avg;/, '跳蚤价没用 24h 均价兜底');
  assert.ok(!/out\.flea\s*=\s*p\.base/.test(body),
    '还在拿基准价（p.base）当跳蚤价 —— 手册价不是成交价，会骗人');
  assert.match(body, /if \(p\.avg != null\) out\.avg24 = p\.avg;/, '24h 均价没取 avg');
});

test('浮窗真跑：只有基准价（无 last / 无 avg）→ 跳蚤价显示「无」，不出现任何 ₽ 数字', () => {
  const popup = loadPopup();
  popup.emit({
    text: '某任务物品', name: '某任务物品',
    match: { flea: null, avg24: null, sell: [], buy: [], mode: 'regular' },
    priceAt: null, priceClock: '',
  });
  const html = popup.rows();
  assert.match(html, /跳蚤价/, '认到物品却没有「跳蚤价」这一行');
  assert.match(html, />无<\/span>/, '没成交价时没写「无」');
  assert.ok(!html.includes('₽'), `不该出现任何价格数字，实际：${html}`);
  assert.ok(!html.includes('未匹配到物品'), '认到了物品却被说成"未匹配"');
});

test('浮窗真跑：有成交价时照常显示数字（别把正常情况也写成「无」）', () => {
  const popup = loadPopup();
  popup.emit({
    text: '显卡', name: '显卡',
    match: { flea: 12345, avg24: 12000, sell: [{ name: '跳蚤商人', p: 9000 }], buy: [{ name: 'Mechanic', p: 8000 }] },
    priceAt: '2026-11-03T05:40:00.000Z', priceClock: '13:40',
  });
  const html = popup.rows();
  assert.match(html, /₽ 12,345/, '跳蚤价没渲染');
  assert.ok(!html.includes('>无<'), '有价时不该出现「无」');
  assert.match(html, /收购价 · 跳蚤商人/, '商人收购那行没显示');
  assert.match(html, /24h均价/, '24h 均价没显示');
});

test('浮窗真跑：没认到物品 → 只显示「未匹配到物品」，不摆空的价格行', () => {
  const popup = loadPopup();
  popup.emit({ text: '一串乱码', name: '', match: {}, priceAt: null, priceClock: '' });
  const html = popup.rows();
  assert.match(html, /未匹配到物品：「一串乱码」/);
  assert.ok(!html.includes('跳蚤价'), '没认到物品却渲染了价格行');
});

test('浮窗真跑：模糊匹配不确定时列候选，点击哪件就把 id 报给主进程', () => {
  const popup = loadPopup();
  popup.emit({
    text: 'RSP-30 反应式信号弹（红错）', search: 'RSP-30 反应式信号弹（红错）',
    name: '', match: {}, ambiguous: true, mode: 'pve',
    candidates: [
      { id: 'red', name: 'RSP-30 反应式信号弹（红色）', score: 79 },
      { id: 'yellow', name: 'RSP-30 反应式信号弹（黄色）', score: 73 },
    ],
  });
  const html = popup.rows();
  assert.match(html, /识别不确定，请选择物品/);
  assert.match(html, /data-ocr-pick="red"/);
  assert.match(html, /RSP-30 反应式信号弹（红色）/);
  assert.match(html, /79%/);
  assert.ok(!html.includes('跳蚤价'), '候选还没确认就摆了价格');
  popup.pick('red');
  assert.deepStrictEqual(popup.picked, ['red']);
});

test('「无」的样式：灰、比价格小一号，并说明原因', () => {
  const css = main.match(/\.row\.flea \.v\.none-v \{[^}]*\}/);
  assert.ok(css, '没有 .row.flea .v.none-v 样式');
  assert.match(css[0], /color:\s*#7c8595/, '「无」不是灰色（别跟金黄色价格混在一起）');
  assert.match(css[0], /font-size:\s*13px/, '「无」的字号应该比价格（15px）小一号');
  assert.match(main, /title="没有 24h 成交记录，通常是跳蚤市场无法上架/,
    '「无」没有说明原因（玩家会以为是数据没抓到）');
});

test('高度估算：跳蚤价那一行按"认到物品"算，不按有没有价算', () => {
  const fn = main.slice(main.indexOf('function ocrPriceHeight'), main.indexOf('function showOcrPriceWin'));
  assert.match(fn, /const matched = !!\(payload && payload\.name\);/, '高度估算没按是否认到物品判断');
  assert.match(fn, /if \(matched\) h \+= 24;/, '跳蚤价行（含"无"）没算 24px');
  assert.match(fn, /else h \+= 20;/, '没认到物品时没给"未匹配"那一行留高度');
  assert.ok(!/if \(!rows && m\.flea == null\)/.test(fn), '还留着旧的"没价才加一行"逻辑（会重复算）');
});

test('文案：最高卖价 → 收购价', () => {
  const popup = loadPopup();
  popup.emit({
    text: '显卡', name: '显卡',
    match: { flea: 100, sell: [{ name: 'Therapist', p: 5000 }] }, priceAt: null, priceClock: '',
  });
  assert.match(popup.rows(), /收购价 · Therapist/, '浮窗里没改成「收购价」');
  assert.ok(!/最高卖价/.test(main), 'main.js 里还有「最高卖价」残留');
  const html = read('renderer/map.html');
  assert.ok(!/最高卖价/.test(html), '设置页的快捷键说明里还有「最高卖价」');
  assert.match(html, /查跳蚤价 \/ 24h 均价 \/ 收购价 \/ 最低买价/, '设置页说明没同步成「收购价」');
});

test('行序：跳蚤价 → 24h均价 → 收购价 → 最低买价', () => {
  const popup = loadPopup();
  popup.emit({
    text: '显卡', name: '显卡',
    match: { flea: 12345, avg24: 12000, sell: [{ name: 'Therapist', p: 9000 }], buy: [{ name: 'Mechanic', p: 8000 }] },
    priceAt: null, priceClock: '',
  });
  const html = popup.rows();
  const at = (s) => {
    const i = html.indexOf(s);
    assert.ok(i >= 0, `浮窗里没有「${s}」`);
    return i;
  };
  const flea = at('跳蚤价');
  const avg = at('24h均价');
  const sell = at('收购价');
  const buy = at('最低买价');
  assert.ok(flea < avg, '跳蚤价应该在 24h均价 前面');
  assert.ok(avg < sell, '24h均价 应该排在 收购价 前面（两个口径挨着放，商人价靠后）');
  assert.ok(sell < buy, '收购价应该在 最低买价 前面');
});
