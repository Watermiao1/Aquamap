'use strict';

/**
 * 小地图「居中」和设置页「定位后自动居中」必须是同一份配置（用户 2026-11-23）。
 *
 * 之前只有单向：设置页勾 -> 主进程广播 -> 雷达更新（通）。
 * 雷达窗口里点「居中」-> setConfig -> 主进程广播 -> **设置页的勾不更新**（断）。
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf-8');

test('雷达点「居中」-> 设置页的勾跟着变', () => {
  const mini = read('renderer/minimap.js');
  // 雷达自己的按钮：改本地状态 + 上报主进程
  assert.match(mini, /api\.setConfig\(\{ miniAutoCenter \}\)/, '雷达按钮没上报配置');
  // 收到新配置时要同步按钮高亮
  assert.match(mini, /miniAutoCenter = s\.config\.miniAutoCenter !== false;/, '没接配置');
  assert.match(mini, /syncCenterBtn\(\);/, '没同步按钮高亮');

  const map = read('renderer/map.js');
  // 主窗口收到 config 广播时把设置页的勾同步过来
  assert.match(map, /\$\('#set-mini-auto-center'\)\.checked = s\.config\.miniAutoCenter !== false;/, '设置页没同步');
});

test('设置页勾 -> 雷达也跟着变（另一条方向）', () => {
  const live = read('renderer/common/settings-live.js');
  assert.match(live, /\{ sel: '#set-mini-auto-center', path: 'miniAutoCenter', kind: 'bool' \}/, '设置项没绑配置');
  const mini = read('renderer/minimap.js');
  // 关掉时连 viewport 同步也不许把视野拉回玩家（否则开关被架空）
  assert.match(mini, /if \(!miniAutoCenter\) \{\n    applyMiniRotation\(\);\n    return;\n  \}/, 'viewport 同步没尊重开关');
});
