'use strict';

/** 三狗提醒：点过「不再提示」的用户，能在「三狗报告」里重新打开（用户 2026-11-23）。 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf-8');

test('报告弹窗里有「打开提示」，按 goonAlert 显示/隐藏', () => {
  const html = read('renderer/map.html');
  assert.match(html, /id="goon-alert-enable"[^>]*hidden/, '按钮不存在或默认没藏');

  const js = read('renderer/map.js');
  assert.match(js, /let alertOff = !!\(state\.cfg && state\.cfg\.goonAlert === false\)/, '没判断开关状态');
  assert.match(js, /await api\.getConfig\(\)/, '缺字段时没现拉配置');
  assert.match(js, /\$\('#goon-alert-enable'\)\.hidden = !alertOff;/, '没按状态显示');
  assert.match(js, /\$\('#goon-alert-never'\)\.hidden = !!alertOff;/, '没把「不再提示」藏起来');
});

test('点「打开提示」= 重新写 goonAlert: true', () => {
  const js = read('renderer/map.js');
  const seg = js.slice(js.indexOf("$('#goon-alert-enable')?.addEventListener"), js.indexOf("$('#goon-alert-never')?.addEventListener"));
  assert.match(seg, /api\.setConfig\(\{ goonAlert: true \}\)/, '没写配置');
  assert.match(seg, /\$\('#set-goon-alert'\)\.checked = true;/, '设置页的勾没同步');
  assert.match(seg, /state\.cfg\.goonAlert = true;/, '本地状态没同步');
});
