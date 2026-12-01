'use strict';

/**
 * 打包路径换算（src/paths.js）。
 *
 * 背景：`npm run dist` 打出来的包里源码在 app.asar 归档里。主进程有 Electron 的 fs 补丁，
 * 但后台刷新价格是 **spawn 一个纯 node 子进程** 去跑 tools/fetch-economy.js ——
 * 纯 node 读不到 asar，路径不换成 app.asar.unpacked 就会"找不到文件"，
 * 跳蚤价格永远刷不成（而且只在打包后才犯，开发时完全看不出来）。
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf-8');
const { unpackedPath } = require('../src/paths.js');

test('未打包：路径原样返回', () => {
  const p = 'G:\\地图\\app\\tools\\fetch-economy.js';
  assert.strictEqual(unpackedPath(p, false), p);
});

test('打包后：app.asar 换成 app.asar.unpacked（Windows 反斜杠）', () => {
  assert.strictEqual(
    unpackedPath('C:\\app\\resources\\app.asar\\tools\\fetch-economy.js', true),
    'C:\\app\\resources\\app.asar.unpacked\\tools\\fetch-economy.js',
  );
});

test('打包后：正斜杠路径同样处理', () => {
  assert.strictEqual(
    unpackedPath('/opt/app/resources/app.asar/tools/fetch-market.js', true),
    '/opt/app/resources/app.asar.unpacked/tools/fetch-market.js',
  );
});

test('已经是 unpacked 的路径不会被二次替换', () => {
  const p = 'C:\\app\\resources\\app.asar.unpacked\\tools\\fetch-economy.js';
  assert.strictEqual(unpackedPath(p, true), p);
});

test('路径里没有 app.asar（理论上不会发生）也不炸', () => {
  assert.strictEqual(unpackedPath('C:\\tmp\\tools\\x.js', true), 'C:\\tmp\\tools\\x.js');
  assert.strictEqual(unpackedPath('', true), '');
  assert.strictEqual(unpackedPath(null, true), '');
});

test('接线：后台抓取脚本走 unpackedPath，且打包时不写缓存', () => {
  const main = read('main.js');
  assert.match(main, /require\('\.\/src\/paths'\)/, 'main.js 没引入 paths');
  assert.match(main, /unpackedPath\(path\.join\(REPO_ROOT, 'tools', script\), app\.isPackaged\)/,
    '抓取脚本路径没做 asar 换算');
  assert.match(main, /TARKOV_NO_CACHE/, '打包后仍会让脚本往 resources 里写缓存');
  // 脚本不存在时要有可读日志，而不是静默失败
  assert.match(main, /缺少抓取脚本/, '脚本缺失时没有日志');
});
