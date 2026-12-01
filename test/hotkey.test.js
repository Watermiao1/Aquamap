'use strict';

/**
 * OCR 查价快捷键的归一化/校验。
 *
 * 这一层的意义在于：快捷键值既可能来自设置页的「按下按键捕获」，也可能被人手改
 * settings.json。非法字符串丢给 globalShortcut.register 会抛异常，而注册失败的
 * 表现只是"按了没反应" —— 所以必须在进 Electron 之前就把写法统一掉、把垃圾挡掉。
 */
const test = require('node:test');
const assert = require('node:assert');
const { normalizeAccelerator, acceleratorAdvice, OCR_HOTKEY_DEFAULT } = require('../src/hotkey');

test('标准写法原样返回（同一个组合只有一种字符串形态）', () => {
  assert.strictEqual(normalizeAccelerator('Control+Alt+Q'), 'Control+Alt+Q');
  assert.strictEqual(normalizeAccelerator('Alt+D'), 'Alt+D');
  assert.strictEqual(normalizeAccelerator('Control+Shift+Space'), 'Control+Shift+Space');
  assert.strictEqual(normalizeAccelerator('F8'), 'F8');
  assert.strictEqual(normalizeAccelerator('Control+Alt+PrintScreen'), 'Control+Alt+PrintScreen');
});

test('别名、大小写、空格都归一化（手改配置写成 ctrl+alt+q 也能用）', () => {
  assert.strictEqual(normalizeAccelerator('ctrl+alt+q'), 'Control+Alt+Q');
  assert.strictEqual(normalizeAccelerator('Ctrl + Alt + Q'), 'Control+Alt+Q');
  assert.strictEqual(normalizeAccelerator('  control+ALT+q  '), 'Control+Alt+Q');
  assert.strictEqual(normalizeAccelerator('CmdOrCtrl+Alt+Q'), 'CommandOrControl+Alt+Q');
  assert.strictEqual(normalizeAccelerator('win+1'), 'Super+1');
  // 重复的修饰键只留一个
  assert.strictEqual(normalizeAccelerator('ctrl+control+alt+q'), 'Control+Alt+Q');
  // 功能键小写 -> 大写；numpad 键保留 num 前缀
  assert.strictEqual(normalizeAccelerator('shift+f12'), 'Shift+F12');
  assert.strictEqual(normalizeAccelerator('ctrl+num5'), 'Control+num5');
});

test('认不出来的写法返回空串（调用方回默认键）', () => {
  assert.strictEqual(normalizeAccelerator(''), '');
  assert.strictEqual(normalizeAccelerator('   '), '');
  assert.strictEqual(normalizeAccelerator(null), '');
  assert.strictEqual(normalizeAccelerator(undefined), '');
  assert.strictEqual(normalizeAccelerator('hello'), '');
  assert.strictEqual(normalizeAccelerator('Ctrl+'), '');
  // 前面多写的空段不算错（' +Q' 就是"没有修饰键 + Q"，现在允许绑）
  assert.strictEqual(normalizeAccelerator('+Q'), 'Q');
  // 两个主键：多半是手改配置写错了，不猜
  assert.strictEqual(normalizeAccelerator('Ctrl+A+B'), '');
  assert.strictEqual(normalizeAccelerator('ctrl+alt+q+x'), '');
});

test('不限制能绑什么键：裸字母/裸数字/裸空格都照收（抢打字键是用户自己的选择）', () => {
  assert.strictEqual(normalizeAccelerator('Q'), 'Q');
  assert.strictEqual(normalizeAccelerator('q'), 'Q');
  assert.strictEqual(normalizeAccelerator('1'), '1');
  assert.strictEqual(normalizeAccelerator('space'), 'Space');
  assert.strictEqual(normalizeAccelerator('F1'), 'F1');
  assert.strictEqual(normalizeAccelerator('F24'), 'F24');
  assert.strictEqual(normalizeAccelerator('PrintScreen'), 'PrintScreen');
  // 认不出来的键名仍然不行（那是写错了，不是"绑了个奇怪的键"）
  assert.strictEqual(normalizeAccelerator('F25'), '');
  assert.strictEqual(normalizeAccelerator('NoSuchKey'), '');
});

test('建议（不是错误）：不带修饰键的普通键会被提醒，功能键不啰嗦', () => {
  // 2026-11-25：单个字母/数字改走 uiohook（只观察不拦截、仅游戏内触发），
  // 解锁状态照常打字，所以不再提醒"会被抢走"。
  assert.strictEqual(acceleratorAdvice('Q'), '');
  assert.strictEqual(acceleratorAdvice('1'), '');
  assert.match(acceleratorAdvice('Space'), /修饰键/);
  assert.match(acceleratorAdvice(','), /修饰键/);
  assert.match(acceleratorAdvice('Control+Alt+Q'), /^$/);
  assert.strictEqual(acceleratorAdvice('F8'), '');
  assert.strictEqual(acceleratorAdvice('PrintScreen'), '');
  assert.strictEqual(acceleratorAdvice(''), '');
  assert.strictEqual(acceleratorAdvice(null), '');
});

test('默认快捷键本身必须合法（默认值写错了整个功能就没了）', () => {
  assert.strictEqual(normalizeAccelerator(OCR_HOTKEY_DEFAULT), OCR_HOTKEY_DEFAULT);
  // 2026-11-05 用户要求：查价默认键从 Control+Alt+Q 改成 F3（战斗中反复按，三键容易按丢）
  assert.strictEqual(OCR_HOTKEY_DEFAULT, 'F3');
});

test('按住 Shift 也要能触发（跑步时 Shift+F2 / Shift+F6）', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const at = main.indexOf('function applyHotkey(');
  const fn = main.slice(at, main.indexOf('/** OCR 查价快捷键', at));
  // 主键之外补一个 Shift 变体：RegisterHotKey 是"修饰键完全匹配"，只注册裸 F2 的话
  // 跑步时压着 Shift 按 F2 会直接漏掉（用户 2026-11-23 反馈）
  assert.match(fn, /const combos = \[want\];/, '没构造组合列表');
  assert.match(fn, /if \(!\/shift\\\+\/i\.test\(want\)\) combos\.push\('Shift\+' \+ want\);/, '没补 Shift 变体');
  // 重新注册前要把旧的（含 Shift 变体）全放开，否则会残留
  assert.match(fn, /for \(const acc of \[slot\.now, \.\.\.\(slot\.extra \|\| \[\]\)\]\)/, '换键时没清掉旧变体');
  assert.match(fn, /slot\.extra\.push\(acc\)/, '变体没登记，后面就清不掉');
  // 槽位要有 extra 字段
  assert.match(main, /autoShotHotkey: \{ label: '自动截图开关', now: null, extra: \[\], prevWant: null, err: null \}/, '槽位缺 extra');
});
