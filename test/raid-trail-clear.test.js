'use strict';

/**
 * 下一次匹配要把上一局的路径删掉（用户 2026-11-21：
 * 「如果一直在玩同一个地图匹配了好几次，下一次匹配把路径删除」）。
 *
 * 以前只在 scene-preset（进图加载场景）时清轨迹，同一张图连续开局时，
 * 从"匹配"到"场景加载完"这一整段都挂着上一局的假路线。
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const main = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf-8');

test('匹配开始 / 匹配成功都会清上一局的轨迹', () => {
  assert.match(main, /ev\.type === 'matching-start' \|\| ev\.type === 'matching-completed'/,
    '没接匹配事件');
  const at = main.indexOf("ev.type === 'matching-start' || ev.type === 'matching-completed'");
  const block = main.slice(at, at + 1200);
  assert.match(block, /broadcast\(\{ trail: \[\], position: null, quaternion: null, headingDeg: null, positionAt: null, lastFile: null \}\)/,
    '匹配时没清轨迹');
  assert.match(block, /\[raid\] .*清空上一局的轨迹/, '清轨迹没留日志（排查时看不到）');
});

test('回放历史日志时不能把当前定位抹掉（只在轨迹更旧时清）', () => {
  const at = main.indexOf("ev.type === 'matching-start' || ev.type === 'matching-completed'");
  const block = main.slice(at, at + 1200);
  assert.match(block, /state\.positionAt == null \|\| !Number\.isFinite\(ev\.ts\) \|\| state\.positionAt < ev\.ts/,
    '没有"轨迹比这次匹配更旧"的保护');
});

test('进图时（scene-preset / network-game-create）仍然照旧清', () => {
  // 匹配阶段清一次、进图阶段再清一次，是幂等的；不能为了加匹配清空把进图清空删掉
  assert.match(main, /if \(newRaid && \(state\.positionAt == null \|\| !Number\.isFinite\(ev\.ts\) \|\| state\.positionAt < ev\.ts\)\)/,
    '进图清轨迹的逻辑被改坏了');
});
