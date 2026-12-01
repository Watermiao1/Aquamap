'use strict';

/**
 * 沙箱崩溃兜底（用户 2026-11-26）：
 *  - 走过崩溃兜底（关沙箱）→ 小地图默认切方形（不透明窗口下方形正好填满，圆形会露底色）
 *  - 主界面顶部弹一条提示说明原因和恢复方法
 *  - **最多弹 2 次**（用户明确要求：别每次崩都弹）
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf-8');

test('沙箱兜底触发后：小地图仍按用户设置画形状，不透明时靠窗口裁剪兜底', () => {
  const main = read('main.js');
  // 2026-11-30：形状改由"用户设置"决定，主进程只下发 miniOpaque 供样式微调
  assert.match(main, /let miniOpaqueMode = null/, '没有记录窗口是按透明还是不透明建的');
  // 两条下发路径（broadcast / state:get）必须共用 envFields()，否则页面首次加载拿不到
  assert.match(main, /function envFields\(\)/, '没有统一的环境字段');
  assert.match(main, /miniOpaque: miniOpaqueMode === null \? shouldUseOpaqueWindows\(\) : miniOpaqueMode/,
    'envFields 里没下发 miniOpaque');
  const getAt = main.indexOf("ipcMain.handle('state:get'");
  assert.ok(main.slice(getAt, getAt + 400).includes('envFields()'), 'state:get 没带 envFields（首屏拿不到形状）');
  assert.match(main, /const miniOpaque = shouldUseOpaqueWindows\(true\)/, '小地图没走统一的透明/不透明判定');
  // 圆形 + 不透明：必须真的把窗口裁成圆，否则四角是深色方块（上一版靠"锁死方形"绕过去）
  assert.match(main, /function applyMiniWindowShape\(win\)/, '没有圆形窗口裁剪');
  assert.match(main, /w\.setShape\(rects\)/, '没调用 setShape 裁窗口');
  const js = read('renderer/minimap.js');
  assert.match(js, /applyMiniShape\(s\.config\.miniShape, s\.miniOpaque\)/,
    '形状没按用户设置走（又锁死方形了）');
  // 不许再改用户设置：原来 settings.miniShape = 'square' 会把用户的圆形永久改掉
  assert.ok(!/settings\.miniShape = 'square'/.test(main), '又去改用户的 miniShape 设置了');
});

test('崩溃兜底参数：只关沙箱，不强制缩放（用户明确反对改 UI 缩放）', () => {
  const main = read('main.js');
  assert.match(main, /appendSwitch\('no-sandbox'\)/, '缺 --no-sandbox');
  assert.match(main, /appendSwitch\('disable-gpu-sandbox'\)/, '缺 --disable-gpu-sandbox（GPU 会起不来）');
  // 2026-11-26 撤掉：--force-device-scale-factor 会把整个软件变成 125%，用户明确反对
  assert.ok(!/appendSwitch\('force-device-scale-factor'/.test(main),
    '又加了强制缩放：会改整个 UI 的缩放，用户明确反对');
});

test('广播把兜底标记发给渲染层', () => {
  const main = read('main.js');
  assert.match(main, /sandboxFallback: sandboxFromCrash/, 'payload 里没带 sandboxFallback');
});

test('提示条最多弹 2 次，不是每次都弹', () => {
  const js = read('renderer/map.js');
  assert.match(js, /function maybeShowSandboxBanner/, '没有提示条逻辑');
  assert.match(js, /sandboxBannerShown/, '没有记显示次数');
  assert.match(js, /shown >= 2/, '没有「最多两次」的上限');
  // 已经在显示时不要重复计数
  assert.match(js, /classList\.contains\('hidden'\)/, '没判断"是不是已经在显示"');
});

test('提示条 DOM / 样式 / 关闭按钮齐全', () => {
  const html = read('renderer/map.html');
  const css = read('renderer/map.css');
  assert.match(html, /id="sandbox-banner"/, '没有提示条');
  assert.match(html, /id="sandbox-banner-close"/, '没有关闭按钮');
  assert.match(html, /no-sandbox\.flag/, '提示里没写恢复方法（删哪个文件）');
  assert.match(css, /\.sandbox-banner\b/, '没有样式');
  assert.match(css, /\.sandbox-banner\.hidden/, '没有 hidden 状态');
});
