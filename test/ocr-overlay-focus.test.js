'use strict';

/**
 * 回归：OCR 浮窗不许抢焦点（不许把任务栏顶出来）。
 *
 * 用户报的现象：每次开软件后**第一次**按查价快捷键，屏幕下方任务栏弹出来，
 * 塔科夫掉焦点。原因是第一次调用要现建两个透明置顶窗口，Windows 在建窗那一下
 * 会给一次激活。修法三条，缺一条都可能复发：
 *   1. 建窗一律 show:false（建窗 ≠ 显示）
 *   2. 显示一律 showInactive()（不是 show()）
 *   3. 启动时预热（prewarmOcrOverlays），第一次和后面几次走同一条路径
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const main = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf-8');

/** 取某个函数的函数体（按大括号配对，能扛住模板字符串里的花括号） */
function fnBody(name) {
  const at = main.indexOf(`function ${name}(`);
  assert.ok(at > 0, `找不到 function ${name}`);
  const open = main.indexOf('{', at);
  let depth = 0;
  for (let i = open; i < main.length; i++) {
    if (main[i] === '{') depth++;
    else if (main[i] === '}') { depth--; if (!depth) return main.slice(open, i + 1); }
  }
  throw new Error(`${name} 大括号没配对`);
}

test('虚线框建窗是 show:false（建窗不许显示）', () => {
  const body = fnBody('ensureOcrBoxWin');
  assert.match(body, /show:\s*false/, 'ensureOcrBoxWin 没写 show:false');
  assert.match(body, /focusable:\s*false/, '虚线框应该是不可聚焦的');
  assert.match(body, /skipTaskbar:\s*true/, '虚线框没 skipTaskbar');
});

test('查价浮窗建窗也是 show:false', () => {
  const body = fnBody('showOcrPriceWin');
  assert.match(body, /show:\s*false/, 'showOcrPriceWin 没写 show:false');
});

test('虚线框用 showInactive 显示，不用 show()', () => {
  const body = fnBody('showOcrBox');
  assert.match(body, /showInactive\(\)/, 'showOcrBox 没用 showInactive');
  assert.ok(!/\.show\(\)/.test(body), 'showOcrBox 里还有 .show()（会抢焦点）');
});

test('启动时预热两个浮窗', () => {
  const body = fnBody('prewarmOcrOverlays');
  assert.match(body, /ensureOcrBoxWin\(\)/, '预热没建虚线框');
  assert.match(body, /showOcrPriceWin\(/, '预热没建查价浮窗');
  // 预热完必须藏起来（建窗是 show:false，但保险）
  assert.match(body, /\.hide\(\)/, '预热完没 hide');
  // 启动流程里要真的调用它
  assert.match(main, /setTimeout\(\(\) => \{[\s\S]{0,200}prewarmOcrOverlays\(\);[\s\S]{0,200}\}, 1500\);/,
    'whenReady 里没调用 prewarmOcrOverlays');
});

test('预热排在 app:// 协议注册之后（否则浮窗加载不到页面）', () => {
  const call = main.indexOf('prewarmOcrOverlays();');
  assert.ok(call > 0, '找不到预热调用');
  // 协议处理函数在模块里定义，whenReady 里注册；预热在 whenReady 内部，
  // 只要注册调用出现在预热之前即可
  const reg = main.indexOf('registerAppProtocol()');
  assert.ok(reg > 0, '找不到 registerAppProtocol() 调用');
  assert.ok(reg < call, '协议注册在预热之后，浮窗会白屏');
});
