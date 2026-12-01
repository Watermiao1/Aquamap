'use strict';

/**
 * 配置落盘不能挡事件循环 + 卡顿探针。
 *
 * 用户反馈（2026-11-11）："展开任务和缩小任务还是会卡死"、"点击之后，整个鼠标键盘失灵 1 秒"。
 * 排查结论：`config:set` 是每一次交互（勾选任务 / 切筛选 / 开合面板 / 拖透明度）都会走的路径，
 * 而它以前是 `fs.writeFileSync` —— 配置又落在用户选的盘上（机械盘 / 网络盘 / 被杀软实时扫描），
 * 一次同步写盘就能把主进程卡几百毫秒到一秒。主进程一卡，整个窗口的鼠标键盘事件全排队，
 * 表现就是"点一下，整台机器卡死一秒，然后自己好了"，且与点哪儿、雷达开不开都无关。
 *
 * 这里把三条约束钉住：
 *   1. 主进程不许再同步写 SETTINGS_FILE（退出兜底那一处除外）；
 *   2. 改动要合并（同一轮多次改动只落一次盘），且"写的过程中又改了"要能补上；
 *   3. 卡顿探针要在（主进程心跳 + 渲染层 longtask），否则下次再卡还是只能猜。
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const main = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf-8');
const mapJs = fs.readFileSync(path.join(ROOT, 'renderer', 'map.js'), 'utf-8');

/** 截出某个函数体（从 `function 名字` 到下一个顶格的 `}`），避免断言被别处的代码误伤 */
function body(src, name) {
  const at = src.indexOf(`function ${name}(`);
  if (at < 0) return '';
  const end = src.indexOf('\n}', at);
  return src.slice(at, end < 0 ? at + 2000 : end + 2);
}

test('saveSettings 不再同步写盘，改成合并 + 异步', () => {
  const fn = body(main, 'saveSettings');
  assert.ok(fn, '找不到 saveSettings');
  assert.ok(!/writeFileSync/.test(fn), 'saveSettings 里还在 writeFileSync —— 每次交互都会卡主进程');
  assert.match(fn, /settingsDirty\s*=\s*true/, 'saveSettings 没标记脏位');
  assert.match(fn, /scheduleSettingsSave\(\)/, 'saveSettings 没走合并调度');

  const pump = body(main, 'settingsPump');
  assert.match(pump, /fs\.promises\.writeFile\(SETTINGS_FILE/, '落盘没用异步写');
  // 写这一份期间又改过：必须再排一次，否则"最后一次改动"会丢
  assert.match(pump, /if \(settingsDirty\) scheduleSettingsSave\(\)/, '写完发现又脏了却没有补写');

  const sched = body(main, 'scheduleSettingsSave');
  assert.match(sched, /setTimeout\(settingsPump/, '没有合并窗口（每次改动都立刻写一次）');
  assert.match(sched, /settingsSaveTimer\s*\|\|\s*settingsSaving/, '没有"正在写/已排队"的闸门');
});

test('退出前要把没落盘的改动同步补上（否则刚改完就关会丢配置）', () => {
  assert.match(body(main, 'flushSettingsSync'), /writeFileSync\(SETTINGS_FILE/, '兜底写盘没有同步版本');
  const quit = main.slice(main.indexOf("app.on('before-quit'"), main.indexOf("app.on('before-quit'") + 600);
  assert.match(quit, /flushSettingsSync\(\)/, 'before-quit 里没调用 flushSettingsSync');
});

test('broadcast 落 state.json 也要异步（它在每次 config:set 的路径上）', () => {
  const at = main.indexOf('function broadcast(patch)');
  assert.ok(at > 0, '找不到 broadcast');
  const fn = main.slice(at, main.indexOf('\n}', at) + 2);
  const code = fn.replace(/^\s*\/\/.*$/gm, '');
  assert.ok(!/writeFileSync/.test(code), 'broadcast 还在同步写 state.json —— 每次点击都会走这条路');
  assert.match(code, /fs\.promises\.writeFile\(/, 'state.json 没改成异步写');
});

test('config:set 慢的时候要能报出是哪一段慢', () => {
  assert.match(main, /\[slow\] config:set 分段/, '没有分段计时，卡了也不知道卡在哪一步');
  const at = main.indexOf("ipcMain.handle('config:set'");
  // 2026-11-26：又加了 uiScale / ocrEnabled 的处理，函数体继续变长 —— 窗口放到 9000
  const fn = main.slice(at, at + 9000);
  assert.match(fn, /const tStart = Date\.now\(\)/, 'config:set 没有起点计时');
  assert.match(fn, /const tSave = Date\.now\(\)/, '没量 saveSettings 那段');
  assert.match(fn, /const tEnd = Date\.now\(\)/, '没量结尾');
});

test('卡顿探针在：主进程心跳 + 渲染层 longtask', () => {
  // 主进程：每 100ms 心跳一次，迟到超过 300ms 就写 app.log
  const wd = body(main, 'startLagWatchdog');
  assert.match(wd, /setInterval\(/, '主进程没有心跳定时器');
  assert.match(wd, /\[lag\] 主进程事件循环卡了/, '主进程卡顿没有日志');
  assert.match(wd, /startLagWatchdog\(\)/, '探针函数写了但没人启动');
  assert.ok(main.includes('startLagWatchdog();'), 'app.whenReady 里没有启动探针');

  // 渲染层：longtask 观察器。阈值 2026-11-11 从 300ms 降到 150ms ——
  // 用户报的"点一下卡一下"实测是 55~95ms 的整表重画，300ms 的阈值把它们全漏掉了。
  // 150ms 仍然远高于正常操作（勾选 ~44ms、展开任务行 ~7ms、缩放 ~6ms/帧），不会刷屏。
  assert.match(mapJs, /entryTypes: \['longtask'\]/, '渲染层没有 longtask 观察器');
  assert.match(mapJs, /\[lag\] 渲染层长任务/, '渲染层长任务没有日志');
  assert.match(mapJs, /e\.duration >= 150/, '渲染层阈值不是 150ms（正常操作会刷屏）');
  // 逐次点击计时：够不上长任务、但人手明显有感的那一档（60ms）也要能留痕，
  // 而且日志里要带被点的元素，否则又变成"知道卡了不知道卡在哪"。
  assert.match(mapJs, /\[jank\] 点击 /, '没有逐次点击计时');
  assert.match(mapJs, /addEventListener\('click'[\s\S]{0,80}true\)/, '点击探针没挂在 capture 阶段（会漏掉目标自己的监听器耗时）');
});
