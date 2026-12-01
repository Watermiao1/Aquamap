'use strict';

/**
 * 启动时恢复上次的地图（用户 2026-11-21：
 * 「每次打开地图默认是上一次开启的地图，如果是第一次打开那么就放中心区」）。
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf-8');

test('设置里有 lastMapId，且换图时会被记住', () => {
  const main = read('main.js');
  assert.match(main, /lastMapId: ''/, '默认设置里没有 lastMapId');
  // 所有换图入口最后都走 broadcast，记住这一处就不会漏
  assert.match(main, /if \(patch && patch\.mapId && settings && settings\.lastMapId !== patch\.mapId\)/,
    'broadcast 里没记住最后看的图');
  assert.match(main, /settings\.lastMapId = patch\.mapId;/, '没有写入 lastMapId');
});

test('启动地图：有存档用存档，第一次打开落到中心区', () => {
  const main = read('main.js');
  assert.match(main, /const last = settings\.lastMapId \? mapsData\.getById\(settings\.lastMapId\) : null;/,
    '没有读上次的图');
  assert.match(main, /const start = last \|\| mapsData\.getByKey\('ground-zero'\)/, '第一次打开没落到中心区');
  // 必须在建窗口之前摆好，否则窗口一建好会先拉到一个空地图
  const startAt = main.indexOf("mapsData.getByKey('ground-zero')");
  const winAt = main.indexOf('createMainWindow();', main.indexOf('app.whenReady'));
  assert.ok(startAt > 0 && winAt > 0 && startAt < winAt, '启动地图要在 createMainWindow 之前');
});

test('中心区这张图真的存在（key 拼错就永远落不到）', () => {
  const dump = JSON.parse(read('data/maps-dump.json'));
  const gz = dump.maps.find((m) => m.detail && m.detail.key === 'ground-zero');
  assert.ok(gz, '数据里没有 key=ground-zero 的图');
  assert.strictEqual(gz.name, '中心区');
});

test('界面：启动来源显示「上次打开」而不是一个破折号', () => {
  const js = read('renderer/map.js');
  assert.match(js, /s\.lastMapSource === 'startup' \? '上次打开'/, '来源没显示上次打开');
});
