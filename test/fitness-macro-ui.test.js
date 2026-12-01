'use strict';

/**
 * 自动健身宏的接线：设置卡最下面、默认关、默认 F9 双击、主进程注册/注销。
 * 以及用户这次同时要求的：自动截图默认开、描述改成"冷却 60 秒"。
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf-8');

test('设置卡最下面有健身宏开关 + 按住快捷键 + 捕获按钮', () => {
  const html = read('renderer/map.html');
  assert.match(html, /id="set-fitness-enabled"/, '缺少健身宏开关');
  assert.match(html, /id="set-fitness-hotkey"/, '缺少健身宏快捷键输入框');
  assert.match(html, /id="set-fitness-hotkey-capture"/, '缺少按下按键捕获按钮');
  assert.match(html, /id="set-fitness-delays"/, '缺少「更改延迟」按钮');
  assert.match(html, /id="fitness-delays-dialog"/, '缺少延迟编辑弹窗');
  assert.match(html, /id="fitness-delay-grid"/, '缺少延迟输入网格');
  assert.doesNotMatch(html, /fitness-delays-save/, '实时保存后不该再有「保存并关闭」按钮');
  assert.match(html, /id="fitness-delays-cancel">关闭</, '缺少唯一的关闭按钮');
  assert.match(html, /默认关/, '健身宏没写默认关');
  assert.ok(html.indexOf('set-fitness-enabled') > html.indexOf('set-autoshot-hint'), '健身宏应放在自动截图后面（最下面）');
});

test('默认值：健身宏关、F9；自动截图开', () => {
  const main = read('main.js');
  assert.match(main, /fitnessMacroEnabled:\s*false/, '健身宏默认不是关');
  assert.match(main, /fitnessMacroHotkey:\s*FITNESS_MACRO_HOTKEY_DEFAULT/, '健身宏默认键没接常量');
  assert.match(main, /autoShot:\s*\{[\s\S]{0,80}enabled:\s*true/, '自动截图默认不是开');
  const hk = read('src/hotkey.js');
  assert.match(hk, /FITNESS_MACRO_HOTKEY_DEFAULT\s*=\s*'F9'/, '默认键不是 F9');
});

test('主进程：按住 0.5 秒才触发、关闭时停、退出时收助手', () => {
  const main = read('main.js');
  const html = read('renderer/map.html');
  assert.match(main, /FITNESS_HOLD_MS\s*=\s*500/, '没有按住判定时长');
  assert.match(main, /onFitnessKeyDown/, '没有 keydown 起定时器');
  assert.match(main, /onFitnessKeyUp/, '没有 keyup 取消');
  assert.match(main, /setTimeout\(\(\) => \{[\s\S]{0,120}triggerFitnessMacro/, '没有按住 500ms 触发');
  assert.match(main, /FITNESS_MOVE_CANCEL_PX\s*=\s*20/, '没有鼠标移动取消阈值');
  assert.match(main, /getCursorScreenPoint\(\)/, '没有检查光标位置');
  // 设置页那句描述（用户 2026-12-01 指定）：场景 + 默认延迟不可靠的提醒。
  // 「按住 0.5 秒 / 移动鼠标取消」这些细节交给上面那行动态热键提示，描述里不再重复。
  assert.match(html, /面对健身器材，按住/, '设置页没写使用场景（面对健身器材）');
  assert.match(html, /fit-warn">不准确</, '默认延迟「不准确」必须标红提醒，别让人以为能直接用');
  assert.match(html, /id="fit-desc-key"/, '描述里的按键名要留 id，用户改键后跟着变');
  assert.match(main, /runFitnessMacro\(\{/, '没有调用宏流程');
  assert.match(main, /helper\.press\('KeyF'\)/, '没有按 F');
  assert.match(main, /helper\.leftClick\(\)/, '没有左键');
  assert.match(main, /applyFitnessMacroHotkey\(settings\.fitnessMacroHotkey\)/, '启动时没注册');
  assert.match(main, /stopFitnessMacro\(\);/, '退出时没停止助手');
  assert.match(main, /normalizeFitnessDelays\(settings\.fitnessMacroDelays\)/, 'config:set 没清洗延迟');
});

test('自动截图描述：默认开 + 冷却 60 秒，不再写"自动暂停"', () => {
  const html = read('renderer/map.html');
  assert.match(html, /启用定时自动截图（<b>默认开<\/b>）/, '自动截图没写默认开');
  assert.match(html, /冷却 60 秒再试/, '自动截图描述没改成冷却');
  assert.doesNotMatch(html, /自动暂停/, '还在写"自动暂停"');
});

test('设置页即时生效映射：开关/快捷键/捕获都接上', () => {
  const live = read('renderer/common/settings-live.js');
  assert.match(live, /#set-fitness-enabled[\s\S]{0,80}fitnessMacroEnabled/, '开关没接配置');
  assert.match(live, /#set-fitness-hotkey[\s\S]{0,80}fitnessMacroHotkey/, '快捷键没接配置');
  assert.match(live, /#set-fitness-hotkey-capture/, '捕获按钮没登记为 action');
  const map = read('renderer/map.js');
  assert.match(map, /wireAccelCapture\('#set-fitness-hotkey-capture'/, '捕获按钮没接线');
  assert.match(map, /renderFitnessHotkey\(\)/, '没有提示行刷新');
  assert.match(map, /commitFitnessDelays/, '延迟编辑没有实时提交函数');
  assert.match(map, /addEventListener\('input', \(\) => commitFitnessDelays\(false\)\)/, '延迟输入没有实时生效');
  assert.match(map, /commitFitnessDelays\(true\)/, '关闭按钮没有落盘当前输入');
  assert.match(map, /fitnessMacroDelays/, '延迟没写进配置');
});
