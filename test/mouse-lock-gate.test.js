'use strict';

/**
 * 鼠标锁定只读查询 + 两个门（用户 2026-11-25）：
 *  - 识图（OCR 查价）：没锁住才能识别；
 *  - 大地图快捷键：只有锁住才能打开。
 * 查询走常驻 PowerShell 助手的 GetClipCursor/Cursor.Clip（只读），不碰低级键盘钩子。
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const asSrc = fs.readFileSync(path.join(ROOT, 'src', 'auto-shot.js'), 'utf-8');
const mainSrc = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf-8');

test('助手：只读查询 mouse,locked 用 Cursor.Clip，不改 ClipCursor、不上钩子', () => {
  assert.match(asSrc, /Add-Type -AssemblyName System\.Windows\.Forms/, '没加载 WinForms（Cursor.Clip 要靠它）');
  assert.match(asSrc, /\[System\.Windows\.Forms\.Cursor\]::Clip/, '没读 Clip 矩形');
  assert.match(asSrc, /SystemInformation\]::VirtualScreen/, '没对比虚拟桌面（无法判断"整屏=没锁"）');
  assert.match(asSrc, /\$line -eq "mouse,locked"/, '助手没有 mouse,locked 命令');
  assert.ok(!/ClipCursor\s*\(/.test(asSrc), '居然调了 ClipCursor（会改系统状态，不是只读）');
  const api = asSrc.slice(asSrc.indexOf('mouseLocked() {'), asSrc.indexOf('alive: ()'));
  assert.match(api, /ask\('mouse,locked'/, 'mouseLocked() 没走助手查询');
});

test('主进程：封装 mouseLockedNow 复用现有助手', () => {
  assert.match(mainSrc, /async function mouseLockedNow\(\)/, '没封装查询');
  const fn = mainSrc.slice(mainSrc.indexOf('async function mouseLockedNow()'), mainSrc.indexOf('async function toggleBigMap'));
  assert.match(fn, /autoShotHelper \|\| fgHelper/, '没复用现有助手（会多起进程）');
  assert.match(fn, /typeof helper\.mouseLocked|typeof h\.mouseLocked/, '没检查助手支持新命令');
});

test('识图不做鼠标锁定门控（用户 2026-11-25：误判导致连框都不画）', () => {
  const at = mainSrc.indexOf('async function triggerOcrPrice()');
  const block = mainSrc.slice(at, at + 700);
  // 窗口/无边框模式下游戏一直 clip 光标，Mouse-Locked 永远返回"锁住"，
  // 拿它当 OCR 门控 = 按 F3 连黄框都不画（126 次全部跳过）。按 F3 就是明确要查价。
  assert.ok(!/await mouseLockedNow\(\)/.test(block), '识图又加回鼠标锁定门控了');
  assert.ok(!/await mouseLockedForHotkey\(\)/.test(block), '识图换了个 helper 又加回门控');
  assert.ok(!/鼠标被锁住，跳过/.test(block), '还在跳过查价');
});

test('大地图门控：只在明确查到"没锁"时才拦，查不到放行', () => {
  const at = mainSrc.indexOf('async function toggleBigMap(');
  const block = mainSrc.slice(at, at + 4200);
  // 用专用 helper（超时重建），并且**只有 locked === false 才拦**：
  // 原来写 locked !== true，等于"查询失败也拦"，helper 一抽风大地图就打不开。
  assert.match(block, /if \(fromHotkey[^)]*\)[\s\S]*await mouseLockedForHotkey\(\)[\s\S]*locked === false[\s\S]*return false/, '大地图门控没改成"明确没锁才拦"');
  assert.ok(!/locked !== true/.test(block), '还在用 locked !== true（查询失败也会拦）');
  // createBigMapWindow 必须在门控之后
  const gate = block.indexOf('locked === false');
  const create = block.indexOf('createBigMapWindow()');
  assert.ok(gate >= 0 && create > gate, '门控必须在大地图创建之前');
});

test('大地图「仅在操作人物时」开关：默认关、受设置控制、设置页有勾选框', () => {
  // 默认值 false
  assert.match(mainSrc, /bigmapOnlyWhenLocked:\s*false/, '默认值不是关');
  // 门控读设置，而不是无条件拦截
  const at = mainSrc.indexOf('async function toggleBigMap(');
  const block = mainSrc.slice(at, at + 4200);
  // 2026-11-26：字母热键已确认过鼠标锁定，传 mouseLockedTrusted 跳过二次查询
  assert.match(block, /fromHotkey && !opts\.mouseLockedTrusted && settings && settings\.bigmapOnlyWhenLocked/, '门控没读设置开关');
  // 设置页有勾选框 + 字段表有映射
  const html = fs.readFileSync(path.join(ROOT, 'renderer', 'map.html'), 'utf-8');
  assert.match(html, /id="set-bigmap-only-locked"/, '设置页没有勾选框');
  const live = fs.readFileSync(path.join(ROOT, 'renderer', 'common', 'settings-live.js'), 'utf-8');
  assert.match(live, /set-bigmap-only-locked', path: 'bigmapOnlyWhenLocked'/, '字段表没绑定（勾了不保存）');
});
