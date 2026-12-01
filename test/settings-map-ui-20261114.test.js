'use strict';

/**
 * 2026-11-14 四批改动的接线（静态断言 + 纯函数）：
 *   A 首次启动目录默认值 / 日志目录轮询 / 需要手动设置
 *   B 右键长按 1 秒标点、单击取消、人-点连线（主地图 + 雷达）
 *   C 设置模块折叠 + OCR/自动截图合并前移
 *   D 同一任务目标多个地点时的切换箭头
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf-8').replace(/\r\n/g, '\n');
const main = read('main.js');
const preload = read('preload.js');
const html = read('renderer/map.html');
const css = read('renderer/map.css');
const mapJs = read('renderer/map.js');
const miniJs = read('renderer/minimap.js');
const mapView = read('renderer/common/map-view.js');
const py = read('ocr-helper/paddle_ocr.py');

// ── A 首次启动目录 ──────────────────────────────────────────────────
test('A1 日志目录候选：14 个盘符路径，先整轮 SteamLibrary 再整轮 steam', () => {
  const m = main.match(/function steamLogsCandidates\(\)[\s\S]*?\n\}/);
  assert.ok(m, '没有 steamLogsCandidates');
  const list = new Function('path', m[0] + '; return steamLogsCandidates();')(path);
  assert.strictEqual(list.length, 14, `候选应该是 7 盘 × 2 布局，实际 ${list.length}`);
  assert.deepStrictEqual(list.map((p) => p[0]),
    ['C', 'D', 'E', 'F', 'G', 'H', 'I', 'C', 'D', 'E', 'F', 'G', 'H', 'I']);
  assert.ok(list.slice(0, 7).every((p) => p.includes('\\SteamLibrary\\')), '第一轮不是 SteamLibrary');
  assert.ok(list.slice(7).every((p) => p.includes('\\steam\\')), '第二轮不是 steam');
  assert.ok(list.every((p) => p.endsWith('\\build\\Logs')), '有的候选不是 build\\Logs');
});

test('A2 截图目录固定文档 Screenshots；日志目录全新安装留空，探测不到也清空', () => {
  assert.match(main, /const DEFAULT_SCREENSHOTS_DIR = path\.join\(\s*os\.homedir\(\), 'Documents', 'Escape from Tarkov', 'Screenshots'\s*\);/);
  assert.match(main, /logsPath: '',/, '全新安装没把 logsPath 留空');
  assert.match(main, /logsPath: firstExisting\(logsCandidates\),/, '找不到时还在塞假默认路径');
  assert.match(main, /if \(!exists\(merged\.logsPath\)\) merged\.logsPath = exists\(det\.logsPath\) \? det\.logsPath : '';/);
  assert.ok(!/DEFAULT_LOGS_DIR/.test(main), '文档目录 Logs 的偷偷兜底还在');
});

test('A3 设置页显示「需要手动设置」', () => {
  assert.match(html, /id="set-logs-need"[^>]*>需要手动设置/, '没有提示元素');
  assert.match(mapJs, /needLogs\.hidden = !!c\.logsPath;/, '没有按空 logsPath 显示提示');
  assert.match(css, /\.hint\.warn/, '提示没有警示样式');
});

// ── B 右键标点 ──────────────────────────────────────────────────────
test('B1 右键长按 0.5 秒追加点；短按撤销最后一个；拖动不算；菜单仍屏蔽', () => {
  assert.match(mapView, /contextmenu', \(e\) => e\.preventDefault\(\)\)/, '右键菜单没屏蔽');
  assert.match(mapView, /const RIGHT_HOLD_MS = 500;/, '长按时长常量不是 500ms');
  assert.match(mapView, /setTimeout\(\(\) => \{[\s\S]{0,260}?this\.addRightPin\(\{ x: wp\.x, z: wp\.z \}\);[\s\S]{0,80}?\}, RIGHT_HOLD_MS\)/,
    '不是按住 RIGHT_HOLD_MS 才追加点');
  assert.match(mapView, /this\.popRightPin\(\);\s*\/\/ 单击 = 取消刚刚标记的最后一个点/, '短按没有撤销最后一个点');
  assert.match(mapView, /Math\.hypot\(e\.clientX - rightHold\.startX/, '拖动没有取消长按计时');
});

test('B2 人-点连线 + 点间折线：主地图 / 雷达共用 MapView，端点随玩家重算', () => {
  assert.match(mapView, /line\.setAttribute\('class', 'right-pin-line'\)/, '没有连线元素');
  assert.match(mapView, /class', 'right-pin-path'/, '没有点间折线');
  assert.match(mapView, /this\.proj\.project\(this\.player\.x, this\.player\.z\)/, '没按玩家坐标算起点');
  assert.match(mapView, /setAttribute\('x1', String\(a\.x\)\)/, '端点没有每次重绘更新');
  assert.match(mapView, /setAttribute\('display', 'none'\)/, '不在局内时没有隐藏连线');
  assert.match(mapView, /this\.rightPinLine = null;/, '换图时没有清掉连线缓存');
});

test('B3 标点跨窗口广播：preload / 主进程 / 主窗口 / 雷达全接上', () => {
  assert.match(preload, /setRightPin: \(pin\) => ipcRenderer\.invoke\('right-pin:set', pin\)/);
  assert.match(main, /ipcMain\.handle\('right-pin:set'/);
  assert.match(main, /const raw = pin && Array\.isArray\(pin\.path\) \? pin\.path : \(pin \? \[pin\] : \[\]\);/);
  assert.match(main, /state\.rightPin = path\.length/);
  assert.match(mapJs, /view\.onRightPinChange = \(pin\) =>/);
  assert.match(mapJs, /applyingRemotePin = true;/, '主窗口没有防广播回环');
  assert.match(miniJs, /rightPinSignature\(remotePin\) === rightPinSignature\(curPin\)/, '雷达没按整条路径同步');
});

// ── C 设置页布局 ────────────────────────────────────────────────────
test('C1 所有设置模块都能折叠，状态落 localStorage', () => {
  assert.match(mapJs, /function initSettingsCollapse\(\)/);
  // 2026-11-26：功能开关块在 .settings-row2 里，也要能折叠
  assert.match(mapJs, /document\.querySelectorAll\('\.settings-mode, \.settings-grid > \.settings-card, \.settings-row2 > \.settings-card'\)/);
  assert.match(css, /\.settings-card\.collapsed > :not\(h3\)/, '卡片折叠没隐藏内容');
  assert.match(css, /\.settings-mode\.collapsed > :not\(\.settings-mode-head\)/, '模式条折叠会把标题一起藏掉');
  assert.match(mapJs, /localStorage\.setItem\(KEY, JSON\.stringify\(saved\)\)/, '折叠状态没记住');
  assert.match(mapJs, /h\.firstChild && h\.firstChild\.textContent\.trim\(\)/, '房间标题里会变的 span 会污染 key');
});

test('C2 OCR 快捷键 + 自动截图合并，且紧跟在「目录」模块后面', () => {
  const dirAt = html.indexOf('<h3>目录</h3>');
  const mergedAt = html.indexOf('快捷键设置');
  const posAt = html.indexOf('<h3>定位与显示</h3>');
  assert.ok(dirAt > 0 && mergedAt > 0 && posAt > 0);
  assert.ok(dirAt < mergedAt && mergedAt < posAt, '合并模块没有紧跟目录（= 目录右边）');
  assert.strictEqual((html.match(/<h3>自动截图（定时刷新定位）<\/h3>/g) || []).length, 0, '旧模块还在');
  assert.strictEqual((html.match(/<h3>OCR 查价快捷键<\/h3>/g) || []).length, 0, '旧模块还在');
  for (const id of ['set-ocr-hotkey', 'set-ocr-capture', 'set-autoshot',
    'set-autoshot-hotkey', 'set-autoshot-interval', 'set-autoshot-key', 'set-autoshot-capture']) {
    assert.ok(html.includes(`id="${id}"`), `合并时丢了 ${id}`);
  }
});

// ── D 任务多目标点 ──────────────────────────────────────────────────
test('D1 同一目标多个地点：定位下方箭头循环切换', () => {
  assert.match(mapJs, /const targets = \[\.\.\.\(o\.zones \|\| \[\]\), \.\.\.\(o\.spots \|\| \[\]\)\]\.filter/,
    '没有把 zones + spots 全收起来');
  assert.match(mapJs, /if \(targets\.length > 1\)/, '单地点目标不该显示箭头');
  assert.match(mapJs, /next\.textContent = '▶ ' \+ \(idx \+ 1\) \+ '\/' \+ targets\.length;/, '没显示第几个/共几个');
  assert.match(mapJs, /focusWorld\(targets\[idx\]\.x, targets\[idx\]\.z\);/, '切换时没有重新定位');
  assert.match(css, /\.quest-obj-next/, '箭头没有样式');
});

test('D2 数据前提：油料快车同一个目标有 4 个可完成地点', () => {
  const tasks = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'quests-dump.json'), 'utf-8')).tasks;
  const q = tasks.find((t) => t.name === '油料快车');
  assert.ok(q, '任务数据里没有油料快车');
  assert.strictEqual(((q.objectives || [])[0] || {}).zones?.length, 4,
    '前提变了：油料快车不再是 4 个点，这个用例要重写');
});

// ── 最左优先 / 花瓶误识别（用户 2026-11-14 截图 + "应该优先搜最左侧的文字"）──
test('E1 OCR 引擎：查价路径按文本框 x 排序，任务截图路径保持原顺序', () => {
  assert.match(py, /def _ocr_image\(img, scale=None, prefer_left=False\):/, '没有 prefer_left 开关');
  assert.match(py, /boxes = res\.get\("rec_boxes", None\)/, '没读 rec_boxes');
  assert.match(py, /pairs\.sort\(key=lambda p: \(p\[0\], p\[1\]\)\)/, '没按 x 坐标升序');
  assert.match(py, /return _ocr_image\(img, SCALE, prefer_left=True\)/, '查价 recognize() 没开最左优先');
  assert.match(py, /return _ocr_image\(img\)\s*$/m, 'recognize_file 必须保持原顺序（不带 prefer_left）');
});

test('E2 主进程：行块优先识别，「搜」用完整识别文字', () => {
  assert.match(main, /ocrLineCandidates, DEFAULT_W/, '没引入行块候选');
  assert.match(main, /for \(const s of ocrLineCandidates\(rawText\)\)/, '没有先按行块匹配');
  assert.match(main, /while \(!lineHit && \(wPhys = probe\.next\(\)\) != null\)/, '行块命中后没有跳过前缀探测');
  assert.match(main, /searchText = lineHit\.text;/, '定案的行块文字没给「搜」');
  assert.match(main, /replace\(\/\\r\?\\n\/g, ' '\)/, '没有把多行 OCR 拼成完整搜索文字');
});

test('E3 两段说明文字只留用户指定的那几句', () => {
  assert.match(html, /<div class="hint">把鼠标停在物品名上按这个键：截取光标上方一小块区域做 OCR，查跳蚤价 \/ 24h 均价 \/ 收购价 \/ 最低买价。<\/div>/);
  assert.ok(!/想绑什么键都行/.test(html), 'OCR 说明又长回来了');
  assert.ok(!/仅向系统发一次按键/.test(html), '自动截图说明又长回来了');
  assert.match(html, /连续 3 次没拿到新坐标会冷却 60 秒再试（一直没效果就检查截图键）。<\/div>/);
});
