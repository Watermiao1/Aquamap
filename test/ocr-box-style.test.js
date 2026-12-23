'use strict';

/**
 * OCR 截取框的虚线样式：画成「C」形，不是整圈矩形。
 *
 * 用户要求："上方和下方的虚线只显示左侧的部分，长度为 5px"、"形成类似 C 的样子"。
 *
 * 为什么：截取框只有 300×30，整圈虚线画出来，上下两条正好横穿物品名，
 * 读字比不画还费劲。C 形（左边一条竖虚线 + 上下各 5px 的短头、右边不画）
 * 只用来标"从这儿开始认、认到哪儿结束"，字面保持干净。
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const main = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf-8');

/** 建窗函数里那段内联 HTML（HTML 现在在 ensureOcrBoxWin 里，不在 showOcrBox） */
function boxHtml() {
  const at = main.indexOf('function ensureOcrBoxWin');
  assert.ok(at > 0, '找不到 ensureOcrBoxWin');
  const start = main.indexOf('`<!DOCTYPE html>', at);
  const end = main.indexOf('</html>`', start);
  assert.ok(start > 0 && end > start, 'ensureOcrBoxWin 里找不到内联 HTML');
  return main.slice(start, end);
}

const html = boxHtml();

test('左边一条竖虚线（C 的主干）', () => {
  assert.match(html, /border-left:\s*2px dashed/, '没有左边虚线');
});

test('右边不画线（不然就不是 C 了）', () => {
  assert.ok(!/border-right/.test(html), '画了右边框，又变回方框了');
  // 也不许用整体 border 一次性画四条
  assert.ok(!/\.box \{[^}]*border:\s*2px dashed/.test(html), '用了整体 border（四条边都会画出来）');
  // 之前那个整圈投影也要去掉，否则淡淡地又描出一个矩形
  assert.ok(!/box-shadow:\s*0 0 0 1px/.test(html), '还留着整圈 box-shadow（会把矩形轮廓又描出来）');
});

test('上下各只有 5px 的短头，且贴在左边', () => {
  const caps = html.match(/\.cap \{[^}]*\}/);
  assert.ok(caps, '没有 .cap（上下短头）');
  assert.match(caps[0], /width:\s*5px/, '短头长度不是 5px');
  assert.match(caps[0], /left:\s*0/, '短头没贴在左边');
  assert.match(caps[0], /border-top:\s*2px dashed/, '短头不是虚线');
  // 上下两个都要有
  assert.match(html, /\.cap\.t \{[^}]*top:\s*0/, '没有上方短头');
  assert.match(html, /\.cap\.b \{[^}]*bottom:\s*0/, '没有下方短头');
  assert.match(html, /<div class="box"><i class="cap t"><\/i><i class="cap b"><\/i><\/div>/,
    'HTML 里没把两个短头挂上去');
});

// ── 截取区域尺寸 ────────────────────────────────────────────────
// 演进：
//   · 最早写死 300×30 DIP —— 150% 缩放机器上看着对，100% 只截到 300 物理像素（太窄）。
//   · 2026-11-14 改成**固定物理像素** 450×45（= 150% 下的 300×30 DIP）。
//   · 2026-11-16 用户又报："ocr 识图是固定像素，在 1k 下范围会过大" / "4k 下又太小" ——
//     塔科夫 UI 按**分辨率**渲染，固定像素必然一边多一边少。现在按屏物理高等比缩放，
//     基准 1440p，算法在 `src/ocr-metrics.js`。
test('截取区域按屏幕物理高度等比缩放（基准 1440p：450×45）', () => {
  const { ocrMetricsFor, OCR_W_REF, OCR_H_REF, OCR_REF_H } = require('../src/ocr-metrics');
  assert.strictEqual(OCR_REF_H, 1440, '基准屏高不是 1440');
  assert.strictEqual(OCR_W_REF, 450, '基准宽度不是 450');
  assert.strictEqual(OCR_H_REF, 45, '基准高度不是 45');

  const base = ocrMetricsFor(1440);
  assert.strictEqual(base.w, 450, '1440p 下宽度应该就是基准值');
  assert.strictEqual(base.h, 45, '1440p 下高度应该就是基准值');

  const small = ocrMetricsFor(1080);
  assert.ok(small.w < base.w, `1080p 宽度 ${small.w} 没有比 1440p 窄 —— 1K 下会截到旁边的东西`);
  assert.ok(small.h < base.h, '1080p 高度没跟着缩');

  const big = ocrMetricsFor(2160);
  assert.ok(big.w > base.w, `4K 宽度 ${big.w} 没有比 1440p 宽 —— 4K 下物品名会被截断`);
  assert.ok(big.h > base.h, '4K 高度没跟着放大');

  // 比例必须恒定（等比缩放，不是加常数）
  for (const h of [720, 1080, 1440, 2160]) {
    const m = ocrMetricsFor(h);
    const ratio = m.w / h;
    assert.ok(
      Math.abs(ratio - OCR_W_REF / OCR_REF_H) < 0.002,
      `${h}p 的宽高比 ${ratio.toFixed(4)} 偏离基准 ${(OCR_W_REF / OCR_REF_H).toFixed(4)}`,
    );
  }

  // 探测参数也要跟着缩（只缩框宽不缩步长，1080p 会多爬好几档）
  assert.ok(small.probeStep < base.probeStep, '探测步长没跟着缩');
  assert.ok(big.probeStep > base.probeStep, '探测步长没跟着放大');
  assert.strictEqual(base.probeMax, base.w, '探测上限应该等于框宽');

  // 非法输入回退基准，别算出 0 宽的框
  assert.strictEqual(ocrMetricsFor(0).w, 450, '屏高非法时没回退基准');
  assert.strictEqual(ocrMetricsFor(undefined).w, 450, '屏高 undefined 时没回退基准');
});

test('main.js 用的是缩放后的尺寸，不是固定常量', () => {
  // 旧常量已经从 main.js 搬进 src/ocr-metrics.js，main.js 里不许再出现
  assert.ok(!/const OCR_W = \d+;/.test(main), 'main.js 里又长回固定 OCR_W 了');
  assert.ok(!/const OCR_H = \d+;/.test(main), 'main.js 里又长回固定 OCR_H 了');
  assert.match(main, /ocrMetricsFor\(dispPhysH\)/, 'triggerOcrPrice 没用按屏高算出来的尺寸');
  // 屏高必须从鼠标所在显示器取（多显示器各自分辨率可能不同）
  assert.match(main, /disp\.size\.height \* disp\.scaleFactor/, '屏高不是从鼠标所在显示器算的');
});

test('贴屏幕右边缘时宽度按显示器物理边界收回，虚线框跟着收窄', () => {
  const at = main.indexOf('async function triggerOcrPrice');
  assert.ok(at > 0, '找不到 triggerOcrPrice');
  // 按下一个顶层函数切，别写死字符数（这个函数会继续变长）
  const end = main.indexOf('\nfunction setupIpc(', at);
  const body = main.slice(at, end > at ? end : at + 6000);
  // 收窄逻辑：可用宽度 = min(这一屏的框宽, 屏幕物理右边界 - 框物理左边)，留这一屏的下限。
  // 2026-11-16 起这些尺寸来自 ocrMetricsFor(屏高)，不再是固定常量。
  assert.match(body, /rightPhys = screen\.dipToScreenPoint\(\{ x: bounds\.x \+ bounds\.width, y: pt\.y \}\)\.x/,
    '没有把显示器右边界换算成物理像素');
  assert.match(body, /Math\.max\(m\.minW, Math\.min\(m\.w, rightPhys - x\)\)/,
    '没有按物理右边界算可用宽度 / 没留下限');
  // 只截一次：宽度就是最大可用宽度（物理像素，不再乘 sf）；虚线框按同一宽度换算回 DIP
  assert.match(body, /const firstOcr = await runOcrPriceRegion\(x, y, availW, h\);/, '首轮 OCR 不是按最大可用宽度截的');
  assert.match(body, /showOcrBox\(physRectToDip\(x, y, availW, h\)\)/, '虚线框没按最大可用宽度换算成 DIP');
});

test('虚线框用 left/top/right/bottom 撑满窗口（窗口复用时不残留旧宽度）', () => {
  // 注意：不能拿 /\.box \{[^}]*\}/ 抓 —— CSS 里写着 ${pad}，那个 } 会提前把匹配截断
  const at = html.indexOf('.box {');
  assert.ok(at >= 0, '没有 .box');
  const box = html.slice(at, at + 220);
  assert.match(box, /right:\s*\$\{pad\}px/, '.box 没写 right，宽度会停在第一次 setBounds 的尺寸');
  assert.match(box, /bottom:\s*\$\{pad\}px/, '.box 没写 bottom');
  assert.ok(!/width:\s*\$\{/.test(box), '.box 里还写死了 width（复用窗口时会不跟着变）');
  assert.ok(!/height:\s*\$\{/.test(box), '.box 里还写死了 height');
});

