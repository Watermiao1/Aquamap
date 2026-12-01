'use strict';

/**
 * 任务栏「日志识别任务」：默认开，实时监听 push-notifications，按模式同步任务栏/任务线。
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

test('任务栏标题右边是日志识别按钮，不再有数字角标', () => {
  const html = read('renderer/map.html');
  const css = read('renderer/map.css');
  assert.match(html, /id="quest-log-sync"[^>]*class="quest-log-sync active"/, '按钮不存在或默认没开');
  assert.doesNotMatch(html, /id="quest-badge"/, '旧数字角标还在');
  assert.doesNotMatch(css, /\.quest-badge\b/, '旧角标样式还在');
  const js = read('renderer/map.js');
  assert.doesNotMatch(js, /quest-badge/, '旧角标代码还在');
});

test('默认 logSync=true，按钮可暂停，主进程广播按模式快照', () => {
  const js = read('renderer/map.js');
  const main = read('main.js');
  assert.match(js, /logSync: true/, '默认没开');
  assert.match(js, /function applyQuestLogProgress/, '没有应用日志快照');
  assert.match(js, /quest\.ui\.logSync === false/, '没有按开关拦截');
  assert.match(js, /api\.questLogSync\(\)/, '按钮没有手动重扫');
  assert.match(main, /logSync: true/, '主进程默认配置没开');
  assert.match(main, /new QuestLogWatcher/, '没有实时监听');
  assert.match(main, /broadcast\(\{ questLogProgress \}\)/, '没有广播任务快照');
  assert.match(read('preload.js'), /questLogSync: \(\) => ipcRenderer\.invoke\('quest:log-sync'\)/, 'preload 没接 IPC');
});
