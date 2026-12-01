'use strict';

/**
 * 小地图两个新选项（用户 2026-11-22）：
 *   ① 形状可以换成方形；
 *   ② 按住 Alt 滚滚轮 = 缩放**雷达本身**（不带 Alt 还是缩放里面的地图）。
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf-8');
const MAIN = read('main.js');

test('形状：默认圆形、非法值归一化、方形按矩形判定命中', () => {
  assert.match(MAIN, /miniShape: 'circle'/, '默认配置没有 miniShape');
  assert.match(MAIN, /merged\.miniShape = merged\.miniShape === 'square' \? 'square' : 'circle';/, '加载时没归一化');
  const at = MAIN.indexOf('const cursorOnDisc = () => {');
  const block = MAIN.slice(at, at + 900);
  assert.match(block, /settings\.miniShape === 'square'/, '光标命中没考虑方形');
  assert.match(block, /c\.x >= b\.x && c\.x <= b\.x \+ b\.width/, '方形没按矩形判定');
});

test('Alt + 滚轮：缩放雷达本身，不是缩放地图', () => {
  const at = MAIN.indexOf("uIOhook.on('wheel'");
  const block = MAIN.slice(at, at + 1400);
  assert.match(block, /if \(e && e\.altKey\) \{ resizeMiniBy\(deltaY\); return; \}/, '没拦 Alt + 滚轮');
  assert.match(block, /miniWin\.webContents\.send\('mini:wheel', \{ deltaY \}\)/, '不带 Alt 的滚轮转发丢了');
  // 方形雷达的光标判定也要认
  assert.match(block, /const square = !!\(settings && settings\.miniShape === 'square'\);/, '滚轮钩子没认方形');
});

test('缩放：每格 20px、夹在 180~560、以圆心为基准、顺手记住', () => {
  const at = MAIN.indexOf('function resizeMiniBy(deltaY)');
  assert.ok(at > 0, '没有 resizeMiniBy');
  const block = MAIN.slice(at, at + 700);
  assert.match(block, /const step = Number\(deltaY\) < 0 \? 20 : -20;/, '每格不是 20px');
  assert.match(block, /clampMiniSize\(cur \+ step\)/, '没夹范围');
  assert.match(block, /applyMiniSize\(\)/, '没落到窗口上（applyMiniSize 内部以圆心为基准）');
  assert.match(block, /saveSettings\(\)/, '改完没记住');
});

test('IPC：新通道不能和老的 mini:resize 撞（那个是 scale 老接口）', () => {
  assert.match(MAIN, /ipcMain\.handle\('mini:resize-by'/, '没有新通道');
  assert.match(MAIN, /ipcMain\.on\('mini:resize'/, '老接口被删了？');
  const preload = read('preload.js');
  assert.match(preload, /miniResizeBy: \(deltaY\) => ipcRenderer\.invoke\('mini:resize-by', deltaY\)/, '没暴露给渲染层');
});

test('小地图窗口：方形样式 + 状态里应用形状 + 捕获阶段拦 Alt 滚轮', () => {
  const html = read('renderer/minimap.html');
  assert.match(html, /body\.square #mini-root \{/, '没有方形样式');
  const css = html.slice(html.indexOf('body.square #mini-root'), html.indexOf('body.square #mini-root') + 260);
  assert.match(css, /border-radius: 10px;/, '方形没改圆角');
  assert.match(css, /clip-path: none;/, '方形还在被圆形裁掉');
  const js = read('renderer/minimap.js');
  assert.match(js, /function applyMiniShape\(shape, opaque\)/, '没有形状应用函数');
  // 2026-11-30：形状**完全按用户设置**走；不透明模式下由主进程 setShape 把窗口裁成圆，
  // miniOpaque 只用来把角落按钮挪进圆内（上一版直接锁死方形，用户连圆形都选不了）
  assert.match(js, /applyMiniShape\(s\.config\.miniShape, s\.miniOpaque\)/,
    '状态更新时没按用户设置应用形状');
  assert.match(js, /classList\.toggle\('opaque', !!opaque\)/, '没有把 opaque 状态传给样式');
  assert.match(js, /\{ capture: true, passive: false \}/, 'Alt 滚轮没在捕获阶段拦');
  assert.match(js, /api\.miniResizeBy\(e\.deltaY\)/, '没调缩放接口');
});

test('设置页：形状下拉在总开关管辖范围内，且进绑定表', () => {
  const html = read('renderer/map.html');
  const body = html.slice(html.indexOf('id="mini-settings-body"'), html.indexOf('id="mini-settings-body"') + 1200);
  assert.match(body, /id="set-mini-shape"/, '形状下拉不在这一组里（关总开关时不会变灰）');
  assert.match(body, /<option value="square">方形<\/option>/, '没有方形选项');
  const live = read('renderer/common/settings-live.js');
  assert.match(live, /\{ sel: '#set-mini-shape', path: 'miniShape', kind: 'str' \}/, '没进绑定表（点了不写配置）');
  const mapJs = read('renderer/map.js');
  assert.match(mapJs, /\$\('#set-mini-shape'\)\.value = c\.miniShape === 'square' \? 'square' : 'circle';/, '打开设置没同步');
});
