'use strict';

/**
 * 任务栏：勾选框放大并垂直居中；同一张图多个已勾选、有地点的任务用不同颜色，
 * 行右侧「详情/完成」左边显示彩条，地图任务区域同色。
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf-8');

test('勾选框 18px，热区垂直居中，仍在最左边', () => {
  const css = read('renderer/map.css');
  assert.match(css, /\.quest-check-hit\s*\{[^}]*align-items:\s*center/, '勾选框没有垂直居中');
  assert.match(css, /\.quest-check-hit input\s*\{[^}]*width:\s*18px;[^}]*height:\s*18px/, '勾选框没放大到 18px');
  assert.match(css, /\.quest-row-color\s*\{/, '缺少任务颜色条带样式');
});

test('定位与显示里有任务颜色开关，默认关，勾选行不换行', () => {
  const html = read('renderer/map.html');
  const live = read('renderer/common/settings-live.js');
  const js = read('renderer/map.js');
  const css = read('renderer/map.css');
  assert.match(html, /id="set-task-colors"/, '设置页缺少任务颜色开关');
  assert.match(live, /#set-task-colors[\s\S]{0,80}quests\.taskColors/, '任务颜色开关没接配置');
  assert.match(js, /taskColors: false,/, '任务颜色默认不是关');
  assert.match(css, /label\.row-check\s*\{[^}]*grid-template-columns:\s*auto 1fr/, '长勾选行没做防换行布局');
  assert.match(html, /id="set-auto-zoom"[^>]*\/> 定位自动缩放/, '自动缩放勾选框结构变了');
});

test('多个有地点的勾选任务才分色，并给行加彩条', () => {
  const js = read('renderer/map.js');
  assert.match(js, /const QUEST_TASK_COLORS = \[/, '没有任务颜色盘');
  assert.match(js, /quest\.colorCoded = quest\.ui\.taskColors === true && items\.length >= 2/, '没有按“多个任务 + 开关”启用分色');
  assert.match(js, /it\.color = QUEST_TASK_COLORS\[/, '地图任务项没拿到颜色');
  assert.match(js, /function syncQuestColorStrips\(\)/, '没有同步行右侧彩条');
  assert.match(js, /colorStrip\.className = 'quest-row-color'/, '任务行没建彩条元素');
  assert.match(js, /main\.append\(checkHit, text, colorStrip, actions\)/, '彩条没放在详情/完成左边');
  const mv = read('renderer/common/map-view.js');
  assert.match(mv, /const color = item\.color \|\| QUEST_COLOR;/, '地图任务区域没吃任务颜色');
});
