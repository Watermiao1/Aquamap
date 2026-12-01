'use strict';

/**
 * 开始匹配自动打开地图 / 一局结束自动收起（用户要求，带设置开关）。
 *
 * 判定依据来自真实日志（H:\SteamLibrary\...\Logs；1.3.0.0 及更早 134 个会话 +
 * 1.3.0.1 多个会话都翻过）：
 *   开始匹配  |application|Matching with group id: N
 *             —— **1.3.0.1 起这一行不再出现**，一局的开头直接是 MatchingCompleted:0
 *   已进图    |application|GameStarted:64.11(0) ...
 *   本局结束  |application|CompleteSelectedProfile ProfileId:...
 *             （打完回菜单时游戏重新加载档案；进图那一刻没有这一行）
 *   日志里**没有** GameEnded / EndOfRaid / RaidEnd 这种明确的结束行
 *   （唯一出现 RaidEnd 的地方是启动时打印的配置项 "MusicOnRaidEnd": true）。
 *
 * 要守住的三件事：
 *  1) 开关关着时**一根手指都不许动窗口**；
 *  2) 启动回放的历史日志不能把窗口弹出来（按时间过滤）；
 *  3) 启动/换档案时的那条 CompleteSelectedProfile 不能被当成"打完了一局"。
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf-8');

const { createAutoShow, DEFAULT_STALE_MS } = require('../src/auto-show.js');
const { parseLogLine } = require('../src/parsers.js');

const NOW = Date.parse('2026-11-02T13:13:00+08:00');
const mk = (opts = {}) => createAutoShow({ enabled: true, now: () => NOW, ...opts });
const ev = (type, ts = NOW - 1000) => ({ type, ts });

test('开关关着：开始匹配/本局结束都不动窗口', () => {
  const s = createAutoShow({ enabled: false, now: () => NOW });
  assert.strictEqual(s.feed(ev('matching-start')), null);
  assert.strictEqual(s.feed(ev('game-started')), null);
  assert.strictEqual(s.feed(ev('profile-selected')), null);
});

test('完整一局：匹配 -> 开图；结束 -> 收图；重复行不重复动', () => {
  const s = mk();
  assert.strictEqual(s.feed(ev('matching-start')), 'show', '开始匹配要弹出地图');
  assert.strictEqual(s.feed(ev('matching-start')), null, '同一局的重复 matching-start 不能再抢焦点');
  assert.strictEqual(s.feed(ev('game-started')), null);
  assert.strictEqual(s.feed(ev('profile-selected')), 'minimize', '回到菜单要收起地图');
  assert.strictEqual(s.feed(ev('profile-selected')), null, '同一局不能收两次');
  // 下一局照常
  assert.strictEqual(s.feed(ev('matching-start')), 'show');
});

test('只有匹配没有 GameStarted（日志缺行）也能正常收图', () => {
  const s = mk();
  assert.strictEqual(s.feed(ev('matching-start')), 'show');
  assert.strictEqual(s.feed(ev('profile-selected')), 'minimize');
});

test('1.3.0.1：日志里没有 Matching with group id，一局从 MatchingCompleted 开始 —— 也要开图', () => {
  const s = mk();
  assert.strictEqual(s.feed(ev('matching-completed')), 'show', 'MatchingCompleted 是 1.3.0.1 一局的第一个信号');
  assert.strictEqual(s.feed(ev('matching-completed')), null, '同一局的重复行不能再抢焦点');
  assert.strictEqual(s.feed(ev('matching-start')), null, '旧版行出现在同局也不能重复触发');
  assert.strictEqual(s.feed(ev('game-started')), null);
  assert.strictEqual(s.feed(ev('profile-selected')), 'minimize');
  // 下一局照常
  assert.strictEqual(s.feed(ev('matching-completed')), 'show');
});

test('MatchingCompleted 出现在局内（重连回放）不触发', () => {
  const s = mk();
  assert.strictEqual(s.feed(ev('matching-start')), 'show');
  assert.strictEqual(s.feed(ev('game-started')), null);
  assert.strictEqual(s.feed(ev('matching-completed')), null, '已经在局内，不能再弹');
});

test('启动回放的历史事件不触发（否则一开程序就把地图弹出来）', () => {
  const s = mk();
  const old = NOW - DEFAULT_STALE_MS - 5000;
  assert.strictEqual(s.feed({ type: 'matching-start', ts: old }), null, '旧日志不能弹窗');
  assert.strictEqual(s.feed({ type: 'profile-selected', ts: old }), null, '旧日志不能收窗');
  // 新鲜事件照常
  assert.strictEqual(s.feed(ev('matching-start')), 'show');
});

test('启动/换档案时的 CompleteSelectedProfile 不算"打完一局"', () => {
  const s = mk();
  // 还没开始匹配，先来一条 profile-selected：忽略
  assert.strictEqual(s.feed(ev('profile-selected')), null);
  assert.strictEqual(s.phase, 'idle');
});

test('开关中途关掉：状态复位，重新打开后还能正常触发', () => {
  const s = mk();
  assert.strictEqual(s.feed(ev('matching-start')), 'show');
  s.setEnabled(false);
  assert.strictEqual(s.feed(ev('profile-selected')), null, '关掉后不该收图');
  assert.strictEqual(s.phase, 'idle');
  s.setEnabled(true);
  assert.strictEqual(s.feed(ev('matching-start')), 'show', '重新打开后还能弹出');
});

test('日志解析：CompleteSelectedProfile = 本局结束；PrepareSelectedProfileLocally 不算', () => {
  const end = parseLogLine('2026-11-02 13:45:06.039|1.3.0.0.48484|Info|application|CompleteSelectedProfile ProfileId:6ac5f0cfa94ee2fe2a08beba AccountId:15108314');
  assert.ok(end, '这行必须能被认出来');
  assert.strictEqual(end.type, 'profile-selected');

  // 进图/启动时的那两行不能当结束
  const prep = parseLogLine('2026-11-02 13:45:02.806|1.3.0.0.48484|Info|application|PrepareSelectedProfileLocally ProfileId:6ac5f0cfa94ee2fe2a08beba');
  assert.ok(!prep || prep.type !== 'profile-selected', 'PrepareSelectedProfileLocally 不能被当成结束');

  // 开始匹配仍然是 matching-start
  const start = parseLogLine('2026-11-02 13:13:00.000|1.3.0.0.48484|Info|application|Matching with group id: 12345');
  assert.strictEqual(start.type, 'matching-start');
  const started = parseLogLine('2026-11-02 13:14:51.422|1.3.0.0.48484|Info|application|GameStarted:64.11(0) real:77.38(0) diff:13.26');
  assert.strictEqual(started.type, 'game-started');
});

test('主进程接线：默认关、开关即时生效、只动小地图（不碰主窗口）', () => {
  const main = read('main.js');
  // 出厂默认跟着作者自己那台机器的配置走（2.5.4 起的"开箱即用"设置）：
  // 开的是**小地图**悬浮窗，不是主窗口 —— 主窗口抢焦点会把全屏游戏踢出去，
  // 小地图不会，所以默认开是安全的。改这个默认值时记得同步 CHANGELOG。
  assert.match(main, /autoShowMap:\s*true/, '默认必须是开（只开小地图，不碰主窗口）');
  assert.match(main, /require\('\.\/src\/auto-show'\)/, '没引入 auto-show');
  assert.match(main, /autoShow = createAutoShow\(\{/, '没创建状态机');
  assert.match(main, /function feedAutoShow\(/, '没把日志事件喂给状态机');
  assert.match(main, /feedAutoShow\(ev\)/, 'applyLogEvent 里没调用');
  assert.match(main, /hasOwnProperty\.call\(patch, 'autoShowMap'\)/, 'config:set 没处理开关');

  // 用户要的是"自动开关小地图"，不是主窗口：
  // 主窗口本来就开着，show/focus 他根本感知不到；全屏游戏里抢焦点还会把游戏踢出全屏。
  assert.match(main, /function openMiniForMatch\(/, '缺少"匹配时开小地图"');
  assert.match(main, /function closeMiniAfterRaid\(/, '缺少"局末关小地图"');
  const open = main.slice(main.indexOf('function openMiniForMatch('), main.indexOf('function closeMiniAfterRaid('));
  assert.match(open, /settings\.miniVisible = true/, '打开小地图没改 miniVisible');
  assert.match(open, /applyMiniVisible\(\)/, '打开小地图没落到窗口上');
  const close = main.slice(main.indexOf('function closeMiniAfterRaid('), main.indexOf('function feedAutoShow('));
  assert.match(close, /settings\.miniVisible = false/, '关闭小地图没改 miniVisible');
  assert.match(close, /applyMiniVisible\(\)/, '关闭小地图没落到窗口上');

  // 接管语义（2026-11-22 用户第三次反馈"自动开关不起效"）：只要开关开着，
  // 这一局就由软件管 —— 本来就开着也要登记成"自动开"，否则局末永远不收起。
  assert.match(close, /autoMiniOpened/, '没区分"自动打开的"和"用户自己开的"');
  assert.match(open, /autoMiniOpened = true/, '本来就开着时没登记成"自动开的"，局末不会收起（功能等于不存在）');
  assert.match(open, /由自动开关接管/, '没说明"本来就开着"时这一局归谁管');
  // 2026-11-22 用户要求：无论手动还是自动，只要开关开着就"固定匹配打开、结束关闭"
  assert.match(close, /settings\.autoShowMap === false/, '局末没按开关判断（关掉开关时不该动用户手动开的雷达）');
  assert.ok(!/if \(!autoMiniOpened\) return/.test(close), '还在"不是自动打开的就不收"，手动开的雷达局末关不掉');
  // 换会话/日志目录没了要复位状态机，否则上一局异常退出后 phase 卡在 in-raid，
  // 下一局的 MatchingCompleted 会被同局去重挡掉
  const watcher = main.slice(main.indexOf('function startWatchers('), main.indexOf('shotWatcher = new'));
  assert.match(watcher, /if \(autoShow\) autoShow\.reset\(\)/, '换会话没复位自动开图状态机');
  // 自动开图不许再动主窗口（旧的 mainWin.minimize / focus 实现已废弃）
  assert.ok(!/function feedAutoShow[\s\S]{0,300}mainWin\.(minimize|focus)\(\)/.test(main), '自动开图不该再操作主窗口');
});

test('设置页有这个开关，且是即时生效的布尔项', () => {
  const html = read('renderer/map.html');
  assert.match(html, /id="set-auto-show-map"/, '设置页缺这个开关');
  const live = read('renderer/common/settings-live.js');
  assert.match(live, /#set-auto-show-map',\s*path: 'autoShowMap',\s*kind: 'bool'/, '开关没接到即时生效配置');
  const js = read('renderer/map.js');
  assert.match(js, /\$\('#set-auto-show-map'\)\.checked = !!c\.autoShowMap/, '打开设置时没回填勾选状态');
});
