'use strict';
/** 关闭窗口时最小化到系统托盘（用户 2026-11-24）。 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf-8');

test('主进程：默认关 + Tray 导入 + close 拦截 + 真退出放行', () => {
  const main = read('main.js');
  assert.ok(main.includes('minimizeToTray: false'), '没有默认关的配置');
  assert.match(main, /nativeImage, Tray } = require\('electron'\)/, '没导入 Tray');
  assert.match(main, /function ensureAppTray\(\)/, '没有创建托盘函数');
  assert.match(main, /function destroyAppTray\(\)/, '没有销毁托盘函数');
  const close = main.slice(main.indexOf("mainWin.on('close'"), main.indexOf("mainWin.on('closed'"));
  assert.match(close, /e\.preventDefault\(\)/, 'close 没拦截');
  assert.match(close, /mainWin\.hide\(\)/, '没隐藏到托盘');
  assert.match(close, /if \(reallyQuit\) return/, '没给真退出放行');
  assert.match(close, /settings\.minimizeToTray/, '没判断开关');
  assert.match(main, /reallyQuit = true;\n  destroyAppTray\(\);/, 'before-quit 没销毁托盘');
  assert.match(main, /reallyQuit = true; app\.quit\(\)/, '托盘退出菜单没设标志');
  assert.match(main, /minimizeToTrayChanged|hasOwnProperty\.call\(patch, 'minimizeToTray'\)/, '开关变化没联动托盘');
});

test('设置页：勾选 + 绑定 + 回填', () => {
  const html = read('renderer/map.html');
  assert.match(html, /id="set-minimize-to-tray"/, '设置页没这个勾');
  const live = read('renderer/common/settings-live.js');
  assert.match(live, /#set-minimize-to-tray.*minimizeToTray.*bool/, '没绑配置');
  const js = read('renderer/map.js');
  assert.match(js, /set-minimize-to-tray'\)\.checked = c\.minimizeToTray === true/, '没回填');
});

test('托盘图标必须真的能显示：内嵌 base64 + 极端兜底（用户 2026-11-25）', () => {
  const pkg = JSON.parse(read('package.json'));
  const files = (pkg.build && pkg.build.files) || [];
  // 2026-11-25 改：不再依赖 build/icon.png（打包后可能读不到，且往 files 塞 build 路径有风险）
  assert.ok(!files.includes('build/icon.png'), '不该再依赖 build/icon.png');
  const main = read('main.js');
  assert.match(main, /require\('\.\/src\/tray-icon'\)/, '没引入内嵌图标模块');
  const fn = main.slice(main.indexOf('function ensureAppTray()'), main.indexOf('function destroyAppTray()'));
  assert.match(fn, /createFromDataURL\('data:image\/png;base64,' \+ TRAY_ICON_PNG_B64\)/, '没用内嵌 base64 建图标');
  assert.match(fn, /if \(icon\.isEmpty\(\)\)/, '没判空图');
  assert.match(fn, /getFileIcon\(process\.execPath/, '极端兜底没了（内嵌图都解不出时要用 exe 图标）');
  assert.ok(!/new Tray\(icon\.isEmpty\(\) \? nativeImage\.createEmpty\(\)/.test(fn),
    '还在用 createEmpty() 兜底（那正是空白托盘的原因）');
  // 内嵌的 base64 必须真的是一张 PNG
  const { TRAY_ICON_PNG_B64 } = require('../src/tray-icon');
  const buf = Buffer.from(TRAY_ICON_PNG_B64, 'base64');
  assert.ok(buf.length > 1000, '内嵌图标太小，不像真图');
  assert.strictEqual(buf.slice(1, 4).toString(), 'PNG', '内嵌数据不是 PNG');
});
