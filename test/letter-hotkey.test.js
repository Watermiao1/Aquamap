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
  // applyHotkey 里单字母分支
  const ap = main.slice(main.indexOf('function applyHotkey('), main.indexOf('function applyHotkey(') + 2000);
  // 2026-11-26：F1~F12 也走 uiohook（globalShortcut 会吞掉游戏自己的 F2）
  assert.ok(ap.includes('/^([A-Za-z0-9]|F([1-9]|1[0-2]))$/.test(want)'), 'applyHotkey 没识别单键/F 键');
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
  const ap = main.slice(main.indexOf('function applyHotkey('), main.indexOf('function applyHotkey(') + 2000);
  assert.ok(ap.includes('if (uiohook &&'), '没判断 uiohook 是否可用');
});
