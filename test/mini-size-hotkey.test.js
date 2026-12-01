'use strict';

/** 雷达大小快捷调节（用户 2026-11-23）：默认小键盘 + / -，一次 20px。 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf-8');

test('主进程：两个槽位 + 默认小键盘 + / - + 走 resizeMiniBy', () => {
  const main = read('main.js');
  assert.match(main, /miniSizeUpHotkey: \{ label: '雷达变大'/, '缺变大槽位');
  assert.match(main, /miniSizeDownHotkey: \{ label: '雷达变小'/, '缺变小槽位');
  assert.match(main, /miniSizeUpHotkey: '='/, '默认不是小键盘 +');
  assert.match(main, /miniSizeDownHotkey: '-'/, '默认不是小键盘 -');
  assert.match(main, /function applyMiniSizeHotkeys\(\)/, '没有统一的注册函数');
  assert.match(main, /applyMiniSizeHotkeys\(\);/, '启动没调用');
  assert.match(main, /applyHotkey\('miniSizeUpHotkey', settings && settings\.miniSizeUpHotkey, '=', \(\) => \{ resizeMiniBy\(-1\); \}\)/, '变大没注册');
  assert.match(main, /applyHotkey\('miniSizeDownHotkey', settings && settings\.miniSizeDownHotkey, '-', \(\) => \{ resizeMiniBy\(1\); \}\)/, '变小没注册');
  // 和 Alt+滚轮同一个步长（20px）
  assert.match(main, /const step = Number\(deltaY\) < 0 \? 20 : -20;/, '步长被改了');
  assert.match(main, /ipcMain\.handle\('mini:set-size-hotkeys'/, '没有改键接口');
});

test('界面：两行设置 + 回填 + 捕获', () => {
  const html = read('renderer/map.html');
  for (const id of ['set-mini-size-up', 'set-mini-size-down', 'set-mini-size-up-capture', 'set-mini-size-down-capture']) {
    assert.ok(html.includes('id="' + id + '"'), '缺 ' + id);
  }
  const js = read('renderer/map.js');
  assert.ok(js.includes('set-mini-size-keys\').checked = c.miniSizeHotkeys === true'), '没回填');
  assert.ok(js.includes('set-mini-size-keys\').checked = c.miniSizeHotkeys === true'), '没回填');
  assert.match(js, /api\.miniSetSizeHotkeys\(\{/, '捕获后没下发');
  const p = read('preload.js');
  assert.match(p, /miniSetSizeHotkeys: \(patch\) => ipcRenderer\.invoke\('mini:set-size-hotkeys', patch\)/, 'preload 没暴露');
});

test('雷达大小快捷键有开关：默认关，只有明确 true 才注册；关闭时真的 unregister 释放 = / -', () => {
  const main = read('main.js');
  assert.ok(main.includes('miniSizeHotkeys: false'), '默认值不是关（用户 2026-11-25 要求默认关）');
  const fn = main.slice(main.indexOf('function applyMiniSizeHotkeys()'), main.indexOf('function resizeMiniBy'));
  assert.match(fn, /settings\.miniSizeHotkeys !== true/, '没判断开关（默认关后必须用 !== true）');
  assert.ok(fn.includes('globalShortcut.unregister(acc)'), '关闭时没注销');
  assert.ok(fn.includes('sl.now = null;'), '注销后没清槽位');
  assert.match(main, /miniSizeHotkeysChanged/, 'config:set 没监听开关变化');
  const html = read('renderer/map.html');
  assert.match(html, /id="set-mini-size-keys"/, '设置页没这个勾');
  const js = read('renderer/map.js');
  assert.ok(js.includes('set-mini-size-keys\').checked = c.miniSizeHotkeys === true'), '没回填');
});
