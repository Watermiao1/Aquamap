'use strict';

/**
 * 全局输入钩子（uiohook）：**常驻**，启动装一次、退出卸，中间不启停。
 *
 * 这里踩过两次坑，方向正好相反，别再左右横跳：
 *   · 2.5.9 及以前是常驻。当时有用户报"游戏里鼠标间歇性卡顿 / 视角转不动"，
 *     判断是钩子常驻 + 主进程偶尔一忙导致的，于是改成"按需启停"。
 *   · 2026-11-16 又有用户报：**2.6.0 之后按 F3 会鼠标失焦**（游戏掉前台焦点、光标跑出来）。
 *     跟 2.5.9 的 main.js 对比确认：老版常驻没这问题；新版每次按 F3 都
 *     `uIOhook.start()`、按任意键再 `stop()` —— Windows 上反复安装/卸载低级输入钩子
 *     会让全屏游戏掉焦点。
 *   · 现在的折中：钩子常驻（消除 F3 那次抖动），代价靠"回调不满足条件立刻返回"压掉。
 *
 * 这里锁死五件事：
 *   1. 全文 `uIOhook.start()` 只有 1 处，在 `startInputHook()` 里（启动调一次）；
 *   2. `uIOhook.stop()` 只有 1 处（`before-quit`）；
 *   3. `setInputHook()` 只记账，**绝不许** start/stop；
 *   4. 每个钩子回调都要有前置判断，不能每次输入都做重活（getCursorScreenPoint/getBounds）；
 *   5. 自动截图的"按住 F 暂停"不靠全局键盘钩子。
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const main = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');

/** 取一段源码（从 start 到 end），找不到就报错 —— 免得断言在空串上"通过" */
function slice(src, start, end) {
  const a = src.indexOf(start);
  assert.ok(a >= 0, `源码里找不到起点：${start}`);
  const b = src.indexOf(end, a + start.length);
  assert.ok(b > a, `源码里找不到终点：${end}`);
  return src.slice(a, b);
}

/** 非注释行里匹配某段文本的行 */
function codeLines(needle) {
  return main
    .split('\n')
    .filter((l) => l.includes(needle) && !/^\s*(\/\/|\*|\/\*)/.test(l));
}

test('启动走 startInputHook()，全文 uIOhook.start() 只有 1 处', () => {
  assert.match(main, /startInputHook\(\);/, '启动要调 startInputHook()');
  assert.ok(!main.includes('startMiniWheelHook'), 'startMiniWheelHook 应该已经被 setInputHook 取代');

  // bindInputHook 只绑监听器
  const bind = slice(main, 'function bindInputHook()', 'function setInputHook(');
  assert.ok(!/uIOhook\.start\(\)/.test(bind), 'bindInputHook 只该绑监听器，不该 start');

  // start 只该出现在 startInputHook 里
  const starts = codeLines('uIOhook.start()');
  assert.strictEqual(
    starts.length,
    1,
    `uIOhook.start() 只该有 1 处（在 startInputHook 里），实际 ${starts.length} 处：${starts.join(' | ')}`,
  );
  const fn = slice(main, 'function startInputHook()', 'function inputHookState(');
  assert.match(fn, /uIOhook\.start\(\)/, 'startInputHook 里没有 start');
  assert.match(fn, /inputHookOn/, 'startInputHook 没记状态，会重复 start');
});

test('uIOhook.stop() 只在退出时调一次', () => {
  const stops = codeLines('uIOhook.stop()');
  assert.strictEqual(
    stops.length,
    1,
    `uIOhook.stop() 只该有 1 处（退出清理），实际 ${stops.length} 处：${stops.join(' | ')}`,
  );
  // 必须在 before-quit 附近，不能在 setInputHook 里
  const setFn = slice(main, 'function setInputHook(', 'function inputHookState(');
  assert.ok(!/uIOhook\.stop\(\)/.test(setFn), 'setInputHook 里不许 stop（按需启停会让 F3 掉焦点）');
});

test('setInputHook 只记账，不许启停钩子', () => {
  // 切片到 startInputHook 为止：它就在 setInputHook 后面，里面有合法的 start
  const fn = slice(main, 'function setInputHook(', 'function startInputHook(');
  assert.match(fn, /inputHookReasons\.add\(reason\)/, '要按理由登记');
  assert.match(fn, /inputHookReasons\.delete\(reason\)/, '理由撤销时要删掉');
  assert.match(fn, /if \(on === had\) return/, '同一个理由重复登记要直接返回');
  assert.ok(!/uIOhook\.start\(\)/.test(fn), 'setInputHook 里不许 start —— 那正是 F3 掉焦点的原因');
  assert.ok(!/uIOhook\.stop\(\)/.test(fn), 'setInputHook 里不许 stop');
});

test('钩子回调都有前置判断（常驻的代价要压掉）', () => {
  const bind = slice(main, 'function bindInputHook()', 'function setInputHook(');

  // 滚轮：先看雷达是不是锁定+可见，再取光标
  const wheel = slice(bind, "uIOhook.on('wheel'", "uIOhook.on('mousedown'");
  assert.match(wheel, /if \(!settings \|\| !settings\.miniClickThrough\) return/, '滚轮回调没有前置');
  assert.match(wheel, /if \(!miniAlive\(\) \|\| !miniWin\.isVisible\(\)\) return/, '滚轮回调没判雷达可见');

  // 右键平移：cursorOnDisc 内部有 miniAlive/visible 前置
  const down = slice(bind, "uIOhook.on('mousedown'", "uIOhook.on('keydown'");
  assert.match(down, /cursorOnDisc\(\)/, '右键平移没走 cursorOnDisc 前置');

  // 收浮窗：没有窗口时立刻返回，不碰定时器
  const hide = slice(main, 'function hideOcrPriceWin()', 'function ensureEconIndex()');
  assert.match(hide, /if \(!priceVisible && !boxVisible\)/, 'hideOcrPriceWin 缺快速返回');
});

test('OCR 三处显示都会登记 ocr 理由（识别那 1~2 秒也要能按键收框）', () => {
  const hide = slice(main, 'function hideOcrPriceWin()', 'function ensureEconIndex()');
  assert.match(hide, /setInputHook\('ocr', false\)/, '浮窗隐藏后要清掉 ocr 理由');
  const shows = main.match(/setInputHook\('ocr', true\)/g) || [];
  // 三处：提示浮窗 / 查价浮窗 / 识别虚线框
  assert.strictEqual(shows.length, 3, `三处（提示/查价/识别框）都要登记，实际 ${shows.length} 处`);
});

test('雷达悬停：进入圆盘才登记理由，离开就撤', () => {
  const watch = slice(main, 'function startMiniUnlockWatch()', 'function applyMiniClickThrough()');
  assert.match(watch, /setInputHook\('radar-hover', near\)/, '圆盘悬停要驱动钩子理由');
  const stop = slice(main, 'function stopMiniUnlockWatch()', 'function startMiniUnlockWatch()');
  assert.match(stop, /setInputHook\('radar-hover', false\)/, '停轮询时要撤掉 radar-hover');
  assert.match(stop, /radarHookOn = false/, '停止时要复位状态，否则下次 start 会以为还挂着');
});

test('自动截图不再靠全局键盘钩子跟踪 F 键', () => {
  // 钩子里的 keydown 只该管收浮窗，不许再管 F
  const bind = slice(main, 'function bindInputHook()', 'function setInputHook(');
  const keydown = slice(bind, "uIOhook.on('keydown'", '});');
  assert.ok(!keydown.includes('fKeyHeld'), 'keydown 里不该再跟踪 F');
  assert.ok(!/keycode === 33/.test(keydown), 'keydown 里不该再判 F 键（33）');
  // 2026-11-13：从"只认 Tab"改成"任意键都收框"，F1~F24 与 PrintScreen 除外
  assert.match(keydown, /KEEP_KEY\.has\(e\.keycode\)/, '任意键收框的排除集合不见了');
  assert.match(keydown, /hideOcrPriceWin\(\)/, '按键没有收浮窗/识别框');

  // 改成"按之前问一句"
  assert.match(main, /autoShotHelper\.keyDown\(HOLD_BLOCK_VK\)/, 'press 前要先问 F 是否按着');
  assert.match(main, /const HOLD_BLOCK_VK = 0x46/, 'F 的虚拟键码要写清楚');
  assert.ok(!main.includes('syncAutoShotHold'), 'syncAutoShotHold 应该已经删掉');
});
