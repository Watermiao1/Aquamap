'use strict';

/**
 * 剧情进度：① 按模式分开（用户 2026-11-21：「剧情也是 PVE/PVP/PVPS 分开的吧？不是的话应该分开」）
 *          ② 跟随日志（完成通知里出现剧情步骤的 objId 就勾上）
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf-8');
const JS = read('renderer/map.js');

test('剧情进度按模式分开存（结构照抄任务的 byMode）', () => {
  assert.match(JS, /byMode: null,\s+\/\/ \{regular\|pve\|pvps: \{checked:Set, choices:Object\}\}/, 'story 没有 byMode');
  assert.match(JS, /function loadStoryByMode\(cfg, activeMode\)/, '没有加载函数');
  assert.match(JS, /function applyStoryProgress\(mode\)/, '没有切换函数');
  assert.match(JS, /function serializeStoryByMode\(byMode\)/, '没有序列化函数');
  // 切模式必须换集合，否则剧情进度还是全局一份
  assert.match(JS, /const m = applyQuestProgress\(mode\);\s*\/\/[^\n]*\n\s*applyStoryProgress\(mode\);/, '切模式没换剧情进度');
  // 保存要带上 byMode（config:set 对 story 是整体替换，漏了就被抹掉）
  assert.match(JS, /byMode: serializeStoryByMode\(story\.byMode\)/, '保存时没写 byMode');
});

test('老存档迁移：全局那一份只给当前模式，别的模式空着（别把模式搞混）', () => {
  assert.match(JS, /const hasMode = raw && STORY_MODES\.some/, '没判断新老结构');
  assert.match(JS, /const src = hasMode \? \(raw\[k\] \|\| \{\}\) : \(k === active \? c : \{\}\);/, '老存档没只迁移到当前模式');
  assert.match(JS, /const STORY_MODES = \['regular', 'pve', 'pvps'\];/, '模式列表不对');
});

test('日志 -> 剧情：完成通知按 objId 勾上对应步骤', () => {
  assert.match(JS, /function buildStoryIndex\(\)/, '没有 objId 索引');
  assert.match(JS, /if \(!\/\^\[0-9a-f\]\{24\}\$\/i\.test\(id\)\) continue;/, '分支选择那种手写 objId 也被当任务 id 了');
  assert.match(JS, /story\.index\.get\(String\(id\)\)/, '日志没有查索引');
  assert.match(JS, /story\.checked\.add\(h\.key\)/, '命中了却没勾上');
  assert.match(JS, /if \(storyChanged\) \{\s*saveStoryCfg\(\);/, '勾上之后没存盘');
});

test('真实数据：能建出索引的步骤数（分支步骤要排除）', () => {
  const data = JSON.parse(read('data/storylines.json'));
  let total = 0;
  let hex = 0;
  for (const sl of data.storylines) {
    for (const st of sl.steps || []) {
      total++;
      if (/^[0-9a-f]{24}$/i.test(String(st.objId || ''))) hex++;
    }
  }
  assert.ok(total > 200, `剧情步骤只有 ${total} 个？`);
  assert.ok(hex > total * 0.9, `能当任务 id 用的步骤只有 ${hex}/${total}`);
  // 分支选择步骤（choice:xxx）确实存在，必须被排除
  assert.ok(hex < total, '没有分支步骤？那排除规则就是多余的');
});

test('日志里目前确实没有剧情 id（这条同步暂时是"接好了没数据"）', () => {
  // 这不是断言功能，是把现状钉在测试里：哪天日志里出现了剧情 id，这条会变红提醒我们放开
  const dump = JSON.parse(read('data/quests-dump.json'));
  const ids = new Set(dump.tasks.map((t) => t.id));
  const data = JSON.parse(read('data/storylines.json'));
  let overlap = 0;
  for (const sl of data.storylines) {
    for (const st of sl.steps || []) if (ids.has(st.objId)) overlap++;
  }
  assert.strictEqual(overlap, 0, '剧情步骤开始和任务库重合了，说明上游改了口径，重新评估同步逻辑');
});
