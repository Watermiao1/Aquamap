'use strict';

/**
 * 查价浮窗的高度（用户报："ocr 信息窗口下面被截取了，没有圆角"）。
 *
 * 原因：窗口高度用的是 main.js 里的估算公式 `ocrPriceHeight()`，而它比真实内容矮
 * 8~20px —— 卡片是 `margin: 6px + border-radius: 8px`，窗口比内容矮就把最下面那圈
 * 圆角连着内边距一起裁掉，看起来就是"底下被切了一刀"。
 *
 * 修法：渲染层渲染完量一次真实高度回报（`ocr:resize`），主进程 setSize 并按新尺寸
 * 重新夹位置；估算公式只负责第一帧，且宁可给多不给少（透明窗口多出来的看不见）。
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf-8');
const main = read('main.js');

test('渲染层量真实高度并回报（窗口高度以内容为准）', () => {
  // 浮窗 HTML 是主进程里的模板字符串
  assert.match(main, /getBoundingClientRect\(\)\.height/, '浮窗没有量内容真实高度');
  assert.match(main, /ocrResize\(Math\.ceil\(card\.getBoundingClientRect\(\)\.height\) \+ 12\)/,
    '回报高度时没算上卡片上下各 6px 的 margin（getBoundingClientRect 不含 margin）');
  // 必须在 rows 写完之后量
  const at = main.indexOf("document.getElementById('rows').innerHTML=rows.join('')");
  const measureAt = main.indexOf('getBoundingClientRect().height');
  assert.ok(at > 0 && measureAt > at, '测量的时机不对（要在内容写完以后）');
});

test('preload 暴露 ocrResize，主进程按内容调整窗口', () => {
  assert.match(read('preload.js'), /ocrResize: \(h\) => ipcRenderer\.send\('ocr:resize', h\)/,
    'preload 没暴露 ocrResize');
  assert.match(main, /ipcMain\.on\('ocr:resize'/, '主进程没接 ocr:resize');
  const fn = main.slice(main.indexOf("ipcMain.on('ocr:resize'"), main.indexOf("ipcMain.on('ocr:resize'") + 900);
  assert.match(fn, /e\.sender !== ocrPriceWin\.webContents/, '没校验发送方（别的窗口能改浮窗尺寸）');
  assert.match(fn, /Math\.max\(80, Math\.min\(600/, '没夹高度上下限');
  assert.match(fn, /setSize\(360, want\)/, '没真正改窗口高度');
  // 高度变了要重新夹位置，否则变高的浮窗会掉出屏幕下沿
  assert.match(fn, /placePopup\(ocrAnchor\.pt, \{ w: 360, h: want \}/, '改高度后没有重新夹位置');
});

test('锚点在显示浮窗前就记好（resize 可能立刻回报）', () => {
  const at = main.indexOf("const win = showOcrPriceWin(payload);");
  const anchorAt = main.indexOf('ocrAnchor = { pt:');
  assert.ok(anchorAt > 0 && anchorAt < at, 'ocrAnchor 必须在 showOcrPriceWin 之前赋值');
});

test('估算公式宁可给多不给少（差几像素就切圆角）', () => {
  const fn = main.slice(main.indexOf('function ocrPriceHeight'), main.indexOf('function showOcrPriceWin'));
  const base = fn.match(/let h = (\d+)/);
  assert.ok(base, '找不到基础高度');
  // 卡片盒模型：margin 6 + padding 10 + 标题行 26 + 标题下间距 8 + padding 10 + margin 6 = 66
  assert.ok(Number(base[1]) >= 66, `基础高度 ${base[1]} 比盒模型（66）小，底部会被裁`);
  assert.match(fn, /\(rows \+ more\) \* 20/, '需求行按 20px（line-height 18 + 上下 padding）算，别算成 18');
  // 认到物品就一定有「跳蚤价」那一行（没成交价时写「无」），所以按"有没有名字"算，
  // 不能按 m.flea != null 算 —— 否则"无"那一行没算高度，第一帧卡片底部会被裁。
  assert.match(fn, /const matched = !!\(payload && payload\.name\)/, '没按"是否认到物品"判断跳蚤价行');
  assert.match(fn, /if \(matched\) h \+= 24/, '跳蚤价那行字号 15px，要按 24 算');
});
