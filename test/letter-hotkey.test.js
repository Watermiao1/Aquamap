'use strict';

/**
 * 字母热键（M 等）不能走 globalShortcut —— 会把键全局吞掉，浏览器/聊天框里打不出字。
 * 用户 2026-11-25：「M 键改成大地图后，鼠标不锁定时应该能正常打字」。
 * 改成 uiohook 观察（不拦截）+ 只在游戏锁鼠标时触发。
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf-8');

test('字母热键走 uiohook 而不是 globalShortcut', () => {
  const main = read('main.js');
  assert.ok(main.includes('const letterHotkeys = new Map()'), '没有字母热键表');
  assert.ok(main.includes('function registerLetterHotkey('), '没有注册函数');
  assert.ok(main.includes('function handleLetterHotkey('), '没有按键处理函数');
  // keydown 里必须调用
  const kd = main.slice(main.indexOf("uIOhook.on('keydown'"), main.indexOf("uIOhook.on('keyup'"));
  assert.ok(kd.includes('handleLetterHotkey(e)'), 'keydown 没接字母热键');
  // applyHotkey 里单键分支（上游 2.6.9 改用 letterAccelParts 统一解析）
  const ap = main.slice(main.indexOf('function applyHotkey('), main.indexOf('function applyOcrHotkey('));
  assert.ok(ap.includes('if (uiohook && letterAccelParts(want))'), 'applyHotkey 没识别单键/F 键');
  assert.ok(ap.includes('registerLetterHotkey(name, want, action)'), '单字母没改走字母监听');
  assert.ok(ap.includes('clearLetterHotkey(name)'), '切键时没清理旧的字母监听');
});

test('字母热键：大地图要锁着、识物要没锁、其他不判断', () => {
  const main = read('main.js');
  const fn = main.slice(main.indexOf('function handleLetterHotkey('), main.indexOf('const inputHookReasons'));
  assert.ok(fn.includes('mouseLockedForHotkey()'), '没判断鼠标锁定（专用 helper）');
  // 2026-11-26：两种模式分开 —— 大地图 locked、识物 unlocked
  assert.ok(fn.includes("entry.lockMode === 'locked'"), '大地图没要求锁定');
  assert.ok(fn.includes("entry.lockMode === 'unlocked'"), '识物没要求未锁定');
  assert.ok(fn.includes('locked === true'), '没处理锁定态');
  assert.ok(fn.includes('locked === false'), '没处理解锁态');
  assert.ok(fn.includes('e.shiftKey'), '没排除修饰键（Shift+M 会误触/吃大写）');
  assert.ok(fn.includes('lastAt'), '没有防重复（按住会连发）');
  // 超时兜底：判断卡住也必须能触发，绝不能"按不出来"（用户 2026-11-25 的实际症状）
  assert.ok(fn.includes('判断超时，直接触发'), '没有超时兜底（helper 卡住就永久失灵）');
  assert.ok(fn.includes('setTimeout('), '没有超时定时器');
});

test('字母热键用专用 helper，超时销毁重建（防队列错位导致永久失灵）', () => {
  const main = read('main.js');
  const fn = main.slice(main.indexOf('async function mouseLockedForHotkey'), main.indexOf('function handleLetterHotkey'));
  assert.ok(fn.includes('fgHelper.stop()'), '超时后没销毁 helper（错位会一直错下去）');
  assert.ok(fn.includes('fgHelper = null'), '没清空引用（下次不会重建）');
  assert.ok(!fn.includes('autoShotHelper'), '不该和自动截图共用 helper（会互相干扰）');
});

test('uiohook 没加载时退回 globalShortcut（不至于热键全废）', () => {
  const main = read('main.js');
  const ap = main.slice(main.indexOf('function applyHotkey('), main.indexOf('function applyOcrHotkey('));
  assert.ok(ap.includes('if (uiohook && letterAccelParts(want))'), '没判断 uiohook 是否可用');
  assert.ok(ap.includes('globalShortcut.register(acc, action)'), '钩子不可用时没退回系统热键');
});

test('识物在游戏前台时补充系统热键：Raw Input 下 F3 不依赖低级钩子', () => {
  const main = read('main.js');
  const gate = main.slice(main.indexOf('const SYSTEM_HOTKEY_GATE = {'), main.indexOf('const SYSTEM_HOTKEY_NAMES'));
  assert.match(gate, /ocrHotkey:\s*'game'/, '动态系统热键门控漏了 OCR');
  assert.match(main, /SYSTEM_HOTKEY_ACTIONS = \{[\s\S]{0,180}?ocrHotkey: \(\) => triggerOcrFromSystemHotkey\(\)/,
    'OCR 系统热键没有接到专用入口');
  const action = main.slice(main.indexOf('function triggerOcrFromSystemHotkey('), main.indexOf('function handleLetterHotkey('));
  assert.match(action, /mouseLockedForHotkey\(\)/, '系统热键路径没判断鼠标锁定');
  assert.match(action, /locked === true\) return settle\(false/, '鼠标锁定时会误弹 OCR');
  assert.match(action, /锁定判断超时，直接触发/, '锁定查询卡住时 F3 又会永久失灵');
  const sync = main.slice(main.indexOf('async function syncSystemHotkeysForLock('), main.indexOf('async function toggleBigMap('));
  assert.match(sync, /if \(name === 'ocrHotkey'\) return HOTKEY_SLOTS\.ocrHotkey\.mode === 'hook'/,
    '默认 F3 没进入游戏前台系统热键门控');
  assert.match(sync, /if \(name === 'ocrHotkey' && slot\.mode !== 'hook'\) continue;/, '组合热键会被错误注销');
  assert.match(sync, /if \(!forkOcrSystem && uiohook && letterAccelParts\(accel\)\)/, 'F3 被上游单键跳过分支吞掉了');
  assert.match(sync, /globalShortcut\.register\(acc, \(\) => fireSystemHotkeyOnce\(name, action\)\)/, '游戏前台没有真正注册系统热键');
  assert.match(sync, /globalShortcut\.unregister\(acc\)/, '离开游戏后没释放系统热键');
  const hook = main.slice(main.indexOf('function handleLetterHotkey('), main.indexOf('const inputHookReasons'));
  assert.match(hook, /entry\.name === 'ocrHotkey' && systemHotkeyLive\.get\('ocrHotkey'\)/, '钩子与系统热键可能重复触发两次 OCR');
});

test('热键模式有台账：uiohook 与永久 globalShortcut 能区分，换键时先归还动态登记', () => {
  const main = read('main.js');
  const apply = main.slice(main.indexOf('function applyHotkey('), main.indexOf('function applyOcrHotkey('));
  assert.match(apply, /if \(systemHotkeyLive\.get\(name\)\) systemHotkeyLive\.set\(name, false\)/, '换键前没归还系统热键台账');
  assert.match(apply, /slot\.mode = 'hook'/, 'uiohook 模式没记账');
  assert.match(apply, /slot\.mode = 'global'/, 'globalShortcut 模式没记账');
});

test('小地图与两个 OCR 浮窗独立运行：显式关闭后台节流', () => {
  const main = read('main.js');
  const mini = main.slice(main.indexOf('function createMiniWindow('), main.indexOf('// 资料库窗口'));
  const box = main.slice(main.indexOf('function ensureOcrBoxWin('), main.indexOf('function hideOcrBox('));
  const price = main.slice(main.indexOf('function showOcrPriceWin('), main.indexOf('function ocrPriceHtml('));
  assert.match(mini, /backgroundThrottling: false/, '小地图最小化后会被 Chromium 降频');
  assert.match(box, /backgroundThrottling: false/, 'OCR 虚线框会停在旧帧');
  assert.match(price, /backgroundThrottling: false/, 'F3 结果浮窗会停在空白/旧内容');
  // 只给真正要后台刷新的窗口关；启动图不能顺带改成常驻全速。
  const splash = main.slice(main.indexOf('function createSplashWindow('), main.indexOf('function createMainWindow('));
  assert.ok(!/backgroundThrottling: false/.test(splash), '启动图被误设成后台不节流');
});
