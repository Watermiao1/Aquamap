'use strict';

/**
 * 小地图雷达拆成两级开关（用户 2026-11-21）：
 *   「启用小地图雷达」= 总开关，不开的话下面所有设置都没法用；
 *   「显示小地图」= 原来的那个开关（以前也叫"启用小地图雷达"，名字被占用了）。
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf-8');

test('界面：两个开关，名字各归各的', () => {
  const html = read('renderer/map.html');
  // 用户 2026-11-26：总开关移到「功能开关」块，名字简化成「小地图」
  assert.match(html, /<input type="checkbox" id="set-mini-radar" \/> 小地图/, '没有总开关');
  assert.match(html, /<input type="checkbox" id="set-mini" \/> 显示小地图/, '旧开关没改名成「显示小地图」');
  // 旧开关不能再顶着「启用小地图雷达」这个名字
  assert.ok(!/id="set-mini"[^>]*\/> 小地图/.test(html), '两个开关同名了');
  // 下面那些设置要被一个容器包住，才能整组禁用
  assert.match(html, /<div id="mini-settings-body">/, '设置项没有包在可禁用的容器里');
  assert.match(html, /id="set-mini-radar-off"/, '没有"雷达已停用"的提示');
});

test('主进程：总开关关着时窗口建不出来、也开不了', () => {
  const main = read('main.js');
  assert.match(main, /miniRadar: true,/, '默认配置里没有 miniRadar');
  // 建窗
  assert.match(main, /function createMiniWindow\(reason = 'startup'\) \{\s*\/\/[^\n]*\n\s*if \(settings && settings\.miniRadar === false\)/,
    'createMiniWindow 没拦总开关');
  // 顶栏按钮 / F6
  assert.match(main, /if \(settings && settings\.miniRadar === false\) \{ miniLog\('toggle: radar disabled -> ignore'\); return false; \}/,
    'toggleMiniVisible 没拦总开关');
  // 落窗口
  assert.match(main, /if \(settings\.miniVisible && settings\.miniRadar !== false\) \{/, 'applyMiniVisible 没认总开关');
  // 设置页勾掉要立刻收窗口
  assert.match(main, /hasOwnProperty\.call\(patch, 'miniRadar'\)/, 'config:set 没处理 miniRadar');
  // 顶栏按钮的"亮着"状态也要跟着总开关
  assert.match(main, /enabled: !!\(settings && settings\.miniVisible\) && !\(settings && settings\.miniRadar === false\)/,
    'miniStatus.enabled 没算总开关');
});

test('界面：总开关一关，这一组控件全部 disabled', () => {
  const js = read('renderer/map.js');
  assert.match(js, /function applyMiniSettingsDisabled\(\)/, '没有禁用逻辑');
  assert.match(js, /body\.querySelectorAll\('input, button, select'\)/, '没有批量禁用');
  assert.match(js, /el\.disabled = off;/, '没有真的禁用');
  assert.match(js, /hint\.hidden = !off;/, '提示没跟着切换');
  // 打开设置页、收到配置补丁、手动点开关，三个入口都要刷
  const n = (js.match(/applyMiniSettingsDisabled\(\)/g) || []).length;
  assert.ok(n >= 3, `applyMiniSettingsDisabled 只被调了 ${n} 次（打开设置/配置补丁/点开关）`);
});

test('声明式绑定表里两个开关都在（否则点了不写配置）', () => {
  const live = read('renderer/common/settings-live.js');
  assert.match(live, /\{ sel: '#set-mini-radar', path: 'miniRadar', kind: 'bool' \}/, '总开关没进绑定表');
  assert.match(live, /\{ sel: '#set-mini', path: 'miniVisible', kind: 'bool' \}/, '显示开关的绑定丢了');
});
