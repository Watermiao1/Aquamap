'use strict';

/**
 * 剧情路线选择：原站的选择按钮可点，选中结果要存盘。
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf-8');

test('剧情数据里确实有路线选择项', () => {
  const data = JSON.parse(read('data/storylines.json'));
  const steps = (data.storylines || []).flatMap((s) => s.steps || []).filter((s) => s.kind === 'choice');
  assert.ok(steps.length >= 3, '剧情选择步骤不足');
  assert.ok(steps.every((s) => Array.isArray(s.options) && s.options.length >= 2), '选择项数据不完整');
});

test('选择项渲染成按钮，点击能选中并保存 choices', () => {
  const js = read('renderer/map.js');
  assert.match(js, /class="story-opt\$\{chosen === o\.value \? ' on' : ''\}" data-choice=/, '选择项没渲染成可选按钮');
  assert.match(js, /story\.choices\[key\] = value/, '点击没有记录选择');
  assert.match(js, /choices: \{ \.\.\.story\.choices \}/, '保存剧情配置没带 choices');
  // 2026-11-21 起进度按模式存：启动时走 loadStoryByMode -> applyStoryProgress
  assert.match(js, /story\.byMode = loadStoryByMode\(cfg, state\.gameMode\);/, '启动时没读回进度');
  assert.match(js, /story\.choices = b\.choices;/, '没把 choices 挂到当前模式');
  assert.match(js, /s\.kind === 'choice' \? Boolean\(story\.choices\[storyChoiceKey\(sl, s\)\]\)/, '选择步骤没计入完成度');
  const main = read('main.js');
  assert.match(main, /choices: \{\}/, '主进程默认配置没有 story.choices');
});
