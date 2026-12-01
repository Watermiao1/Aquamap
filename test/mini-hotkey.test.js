'use strict';

/**
 * 小地图一键开关快捷键（默认 F6）：
 * 设置卡里 OCR/自动截图下面，按一下等同主界面「小地图雷达」按钮。
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf-8');

test('设置页有「小地图开关快捷键」，默认 F6，位置在自动截图下面', () => {
  const html = read('renderer/map.html');
  assert.match(html, /id="set-mini-hotkey"/, '缺少小地图快捷键输入框');
  assert.match(html, /id="set-mini-hotkey-capture"/, '缺少按下按键捕获按钮');
  assert.match(html, /placeholder="F6"/, '默认提示不是 F6');
  assert.ok(html.indexOf('set-mini-hotkey') > html.indexOf('set-autoshot-hint'), '小地图快捷键应在自动截图下面');
});

test('主进程：默认 F6、注册快捷键、和顶栏按钮共用 toggleMiniVisible', () => {
  const hk = read('src/hotkey.js');
  assert.match(hk, /MINI_HOTKEY_DEFAULT\s*=\s*'F6'/, '默认键不是 F6');
  const main = read('main.js');
  assert.match(main, /miniHotkey:\s*MINI_HOTKEY_DEFAULT/, '默认配置没接 F6');
  assert.match(main, /miniHotkey:\s*\{\s*label:\s*'小地图开关'/, 'HOTKEY_SLOTS 缺小地图开关');
  assert.match(main, /function applyMiniHotkey\(/, '没有 applyMiniHotkey');
  assert.match(main, /applyHotkey\('miniHotkey'/, '没有注册全局快捷键');
  assert.match(main, /toggleMiniVisible\(\)/, '快捷键没调用开关函数');
  assert.match(main, /ipcMain\.handle\('mini:toggle', \(\) => toggleMiniVisible\(\)\)/, '顶栏按钮没和快捷键共用同一个开关');
  assert.match(main, /applyMiniHotkey\(settings\.miniHotkey\)/, '启动时没注册');
  assert.match(main, /hasOwnProperty\.call\(patch, 'miniHotkey'\)/, 'config:set 没处理快捷键');
});

test('设置页即时生效映射与提示行都接上', () => {
  const live = read('renderer/common/settings-live.js');
  assert.match(live, /#set-mini-hotkey[\s\S]{0,80}miniHotkey/, '输入框没接配置');
  assert.match(live, /#set-mini-hotkey-capture/, '捕获按钮没登记为 action');
  const map = read('renderer/map.js');
  assert.match(map, /wireAccelCapture\('#set-mini-hotkey-capture'/, '捕获按钮没接线');
  assert.match(map, /renderMiniHotkey\(\)/, '没有提示行刷新');
  assert.match(map, /state\.miniHotkey/, '没有保存注册状态');
});
