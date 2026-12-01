'use strict';

/**
 * 自动截图开关的全局快捷键（默认 F4，可在设置页改）。
 *
 * 用户要求："加一个自动截图开关的快捷键，默认是 f4，可以修改"。
 *
 * 这里锁死的是"接线"，不是某个字符串：
 *   1. 默认 F4，且 F4 归一化后就是 F4（不能变成 'F4' -> 'Control+F4' 之类）；
 *   2. 启动要按配置注册、改配置要重新注册（改错了得回滚到旧键）；
 *   3. 按下去真的翻转 autoShot.enabled 并启停 runner —— 只改配置不启停等于没反应；
 *   4. 设置页要有输入框 + 捕获按钮，且都进了 settings-live 的映射表（漏了就是"点了没反应"）。
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf-8');
const { AUTO_SHOT_HOTKEY_DEFAULT, normalizeAccelerator, acceleratorAdvice } = require('../src/hotkey.js');

test('默认键是 F4', () => {
  assert.strictEqual(AUTO_SHOT_HOTKEY_DEFAULT, 'F4');
  assert.strictEqual(normalizeAccelerator('f4'), 'F4', '小写 f4 应归一化成 F4');
  assert.strictEqual(normalizeAccelerator('F4'), 'F4');
  assert.strictEqual(acceleratorAdvice('F4'), '', 'F 键不该唠叨"没有修饰键"');
});

test('主进程：默认配置 + 启动注册 + 改配置重新注册', () => {
  const main = read('main.js');
  assert.match(main, /AUTO_SHOT_HOTKEY_DEFAULT/, 'main.js 没引入默认键常量');
  assert.match(main, /autoShotHotkey:\s*AUTO_SHOT_HOTKEY_DEFAULT/, '默认配置里没有 autoShotHotkey');
  assert.match(main, /function applyAutoShotHotkey/, '没有 applyAutoShotHotkey（改了键不会重新注册）');
  assert.match(main, /applyAutoShotHotkey\(settings\.autoShotHotkey\)/, '启动时没按配置注册开关快捷键');
  assert.match(main, /hasOwnProperty\.call\(patch, 'autoShotHotkey'\)/, 'config:set 里没处理 autoShotHotkey');
  // 注册结果要广播回设置页（否则"按了没反应"看不出来）
  assert.match(main, /broadcast\(\{ autoShotHotkey: info \}\)/, '注册结果没广播给界面');
});

test('按下快捷键真的翻转开关并启停 runner', () => {
  const main = read('main.js');
  const fn = main.slice(main.indexOf('function toggleAutoShot'), main.indexOf('function applyAutoShotHotkey'));
  assert.ok(fn.length > 100, '找不到 toggleAutoShot');
  assert.match(fn, /enabled: on/, '没有翻转 autoShot.enabled');
  assert.match(fn, /saveSettings\(\)/, '没有落盘（重启就忘）');
  assert.match(fn, /syncAutoShot\(\)/, '没有启停 runner（只改配置等于没反应）');
  assert.match(fn, /broadcast\(\{\}\)/, '没广播（设置页的勾和状态栏不会跟着变）');
  // 注册的 action 必须是它
  assert.match(main, /applyHotkey\('autoShotHotkey',[^)]*\(\) => toggleAutoShot\(\)\)/s,
    '快捷键没接到 toggleAutoShot');
});

test('注册失败要回滚到旧键（两个快捷键共用一套逻辑）', () => {
  const main = read('main.js');
  assert.match(main, /const HOTKEY_SLOTS = \{/, '没有统一的快捷键注册槽');
  assert.match(main, /HOTKEY_SLOTS[\s\S]{0,400}autoShotHotkey/, 'HOTKEY_SLOTS 里没有 autoShotHotkey');
  const fn = main.slice(main.indexOf('function applyHotkey'), main.indexOf('function applyOcrHotkey'));
  assert.match(fn, /globalShortcut\.register\(prev, action\)/, '注册失败后没有把旧键接回去');
  // OCR 那条老路径不能因为重构而丢
  assert.match(main, /function applyOcrHotkey/, 'applyOcrHotkey 被重构掉了');
});

test('设置页：输入框 + 捕获按钮，且都接进了即时生效表', () => {
  const html = read('renderer/map.html');
  assert.match(html, /id="set-autoshot-hotkey"/, '设置页没有开关快捷键输入框');
  assert.match(html, /id="set-autoshot-hotkey-capture"/, '设置页没有捕获按钮');
  assert.match(html, /id="set-autoshot-hotkey-hint"/, '设置页没有提示行');

  return (async () => {
    const { LIVE_FIELDS, LIVE_ACTIONS } = await import('../renderer/common/settings-live.js');
    const f = LIVE_FIELDS.find((x) => x.sel === '#set-autoshot-hotkey');
    assert.ok(f, '#set-autoshot-hotkey 不在 LIVE_FIELDS 里（改了不生效）');
    assert.strictEqual(f.path, 'autoShotHotkey');
    assert.ok(LIVE_ACTIONS.includes('#set-autoshot-hotkey-capture'), '捕获按钮不在 LIVE_ACTIONS 里');
  })();
});

test('渲染层：回填 + 提示行 + 开关状态对齐', () => {
  const js = read('renderer/map.js');
  assert.match(js, /function renderAutoShotHotkey/, '没有 renderAutoShotHotkey（提示行不会更新）');
  assert.match(js, /\$\('#set-autoshot-hotkey'\)\.value = c\.autoShotHotkey \|\| 'F4'/, 'openSettings 没回填快捷键');
  assert.match(js, /wireAccelCapture\('#set-autoshot-hotkey-capture', '#set-autoshot-hotkey'\)/,
    '捕获按钮没接上');
  // 两个快捷键必须共用同一份捕获/提示实现，否则改一处漏一处
  assert.match(js, /wireAccelCapture\('#set-ocr-capture', '#set-ocr-hotkey'\)/, 'OCR 没走共用捕获实现');
  assert.match(js, /function renderHotkeyHint/, '提示行没有共用实现');
  // 快捷键改了开关 -> 设置页那个勾要跟着变
  assert.match(js, /s\.config\.autoShot[\s\S]{0,200}box\.checked = on/, '设置页的勾不会跟着快捷键变');
});

test('按下去有一声确认音（游戏在前台看不到界面）', () => {
  const main = read('main.js');
  assert.match(main, /kind: on \? 'autoshot-on' : 'autoshot-off'/, '切换时没有确认音');
  const js = read('renderer/map.js');
  assert.match(js, /'autoshot-on':/, 'BEEP_TONES 里没有 autoshot-on');
  assert.match(js, /'autoshot-off':/, 'BEEP_TONES 里没有 autoshot-off');
  // 提示音是事件不是状态：广播完必须清掉，否则后面每条状态推送都会再响一遍
  assert.match(main, /state\.raidAlert = null;/, '没清 raidAlert（会重复响）');
});

test('老存档/手改坏的值都兜得住', () => {
  const main = read('main.js');
  // 归一化循环里必须同时覆盖快捷键字段（按循环体定位，别按注释文案定位 —— 注释会改）
  const at = main.indexOf('normalizeAccelerator(merged[field])');
  assert.ok(at > 0, '找不到快捷键归一化循环');
  const block = main.slice(Math.max(0, at - 600), at + 400);
  assert.match(block, /\['ocrHotkey', defaults\.ocrHotkey\]/, '归一化没覆盖 ocrHotkey');
  assert.match(block, /\['autoShotHotkey', defaults\.autoShotHotkey\]/, '归一化没覆盖 autoShotHotkey');
  assert.match(block, /merged\[field\] = def/, '没有回退到默认键');
});
