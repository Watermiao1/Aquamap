'use strict';

/**
 * 两个监听器必须盯着**同一个（最新的）会话**。
 *
 * 用户 2026-11-22 报「不会自动切换地图」「自动开小图没效果」：日志里地图监听盯着
 * `log_2026.11.20_10-24-50`、任务监听盯着 `log_2026.11.20_9-27-38` —— 因为任务监听
 * 按**字符串**排序，'9' > '1'，早上 9 点那场被当成最新的。
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf-8');

function makeRoot(names) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sess-'));
  for (const n of names) {
    const d = path.join(root, n);
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, 'application_000.log'), 'x');
  }
  return root;
}

test('sessionDirTime：单数字小时也要按时间算', () => {
  const { sessionDirTime } = require('../src/log-watcher');
  const a = sessionDirTime('log_2026.11.20_9-27-38_1.3.0.2.48779', '');
  const b = sessionDirTime('log_2026.11.20_10-24-50_1.3.0.2.48779', '');
  assert.ok(a && b, '解析失败');
  assert.strictEqual(b.timestamp > a.timestamp, true, '10:24 应该比 9:27 新');
  assert.strictEqual(a.version, '1.3.0.2.48779');
});

test('任务监听按时间选最新会话，不按字符串', () => {
  const { QuestLogWatcher } = require('../src/quest-log-watcher');
  const root = makeRoot(['log_2026.11.20_9-27-38_1.3.0.2.48779', 'log_2026.11.20_10-24-50_1.3.0.2.48779']);
  const w = new QuestLogWatcher(root, () => {}, () => {});
  const ses = w.latestSession();
  assert.ok(ses, '没选到会话');
  assert.strictEqual(ses.name, 'log_2026.11.20_10-24-50_1.3.0.2.48779', `选错了会话：${ses.name}`);
});

test('两个监听器对同一批目录的选择一致', () => {
  const { QuestLogWatcher } = require('../src/quest-log-watcher');
  const { LogWatcher } = require('../src/log-watcher');
  const root = makeRoot([
    'log_2026.11.19_23-59-59_1.3.0.2.48779',
    'log_2026.11.20_9-27-38_1.3.0.2.48779',
    'log_2026.11.20_10-24-50_1.3.0.2.48779',
  ]);
  const q = new QuestLogWatcher(root, () => {}, () => {}).latestSession();
  const m = new LogWatcher(root, () => {}, () => {}).sessionDirs()[0];
  assert.strictEqual(q.name, m.name, `两边选的不一样：任务=${q.name} 地图=${m.name}`);
});

test('跨天时仍然取最新的那一天（9 点 vs 前一天 23 点）', () => {
  const { QuestLogWatcher } = require('../src/quest-log-watcher');
  const root = makeRoot(['log_2026.11.19_23-59-59_1.3.0.2.48779', 'log_2026.11.20_9-27-38_1.3.0.2.48779']);
  const ses = new QuestLogWatcher(root, () => {}, () => {}).latestSession();
  assert.strictEqual(ses.name, 'log_2026.11.20_9-27-38_1.3.0.2.48779');
});

test('日志里要报出"会话最后写入多久以前"，方便判断是不是盯死了旧目录', () => {
  const main = read('main.js');
  assert.match(main, /function sessionAgeNote\(root, session\)/, '没有会话新鲜度诊断');
  assert.match(main, /最后写入 \$\{txt\}/, '没有把最后写入时间写进日志');
  assert.match(main, /sessionAgeNote\(s\.root, s\.session\)/, 'log session 那行没带上新鲜度');
});
