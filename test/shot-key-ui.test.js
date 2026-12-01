/**
 * 截图键的界面部分：
 *  1. 任务批量截图弹窗、主界面提示、房间说明里的键名不能写死 "Print Screen"，
 *     要跟着用户设置的截图键走（玩家把键改成鼠标侧键时，那句说明就是错的）；
 *  2. 设置页的"捕获"按钮要认鼠标侧键（mousedown 的 button 3/4 -> Mouse4/Mouse5）。
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const REPO = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(REPO, 'renderer', 'map.html'), 'utf8');
const js = fs.readFileSync(path.join(REPO, 'renderer', 'map.js'), 'utf8');

test('任务批量截图弹窗的说明跟着设置走，不写死 Print Screen', () => {
  assert.match(html, /id="qs-shot-key"/, '弹窗说明里没有可替换的键名节点');
  assert.doesNotMatch(html, /然后在游戏里按 <b>Print Screen<\/b>/, '弹窗说明又写死 Print Screen 了');
});

test('主界面提示与房间说明也跟设置走', () => {
  assert.match(html, /id="hint-shot-key"/);
  assert.match(html, /id="room-shot-key"/);
});

test('键名显示名与填充函数都在（Mouse4 要显示成中文侧键）', () => {
  assert.match(js, /function shotKeyLabel\(/, '缺 shotKeyLabel');
  assert.match(js, /function renderShotKeyHints\(/, '缺 renderShotKeyHints');
  assert.match(js, /Mouse4'\) return '鼠标侧键（后退）/, 'Mouse4 没有中文显示名');
  assert.match(js, /Mouse5'\) return '鼠标侧键（前进）/, 'Mouse5 没有中文显示名');
  // 三处说明都要被填
  for (const id of ['hint-shot-key', 'qs-shot-key', 'room-shot-key']) {
    assert.ok(js.includes(`'${id}'`), `renderShotKeyHints 没覆盖 ${id}`);
  }
});

test('截图弹窗空状态不再写死 Print Screen', () => {
  assert.doesNotMatch(js, /在游戏里按 <b>Print Screen<\/b>/, '空状态又写死 Print Screen 了');
  assert.match(js, /shotKeyLabel\(state\.cfg/, '空状态没有用设置里的键名');
});

test('捕获按钮认鼠标侧键（button 3/4）', () => {
  assert.match(js, /ev\.button === 3 \? 'Mouse4'/, '没处理侧键「后退」');
  assert.match(js, /ev\.button === 4 \? 'Mouse5'/, '没处理侧键「前进」');
  assert.match(js, /document\.addEventListener\('mousedown', onMouse, true\)/, '侧键监听没挂上');
  assert.match(js, /document\.removeEventListener\('mousedown', onMouse, true\)/, '捕获结束后没解绑，会残留监听');
});
