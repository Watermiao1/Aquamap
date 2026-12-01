'use strict';

/**
 * 出厂默认必须是"干净"的（用户要求：新用户第一次打开时任务全部未勾选）。
 *
 * 背景：这个项目的 DEFAULTS 是照作者自己那台机器的习惯手调的（标记开关、自动开图之类），
 * 但**任务勾选绝不能跟着走** —— 作者自己机器上有几十个勾着的任务，一旦被写进 DEFAULTS，
 * 所有新用户一打开就是别人的任务列表，还以为软件坏了。
 *
 * 同时守住另一半：打包不能把用户数据目录（tarkov-offline-map-temp）带进产物，
 * 否则把文件夹发给别人，别人拿到的就是作者的配置。
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const main = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf-8');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf-8'));

test('出厂默认里三个模式的任务进度都是空的（quests.byMode.*.checked: []）', () => {
  // 进度按模式分开存（用户 2026-11-12）：三套模式各一份，出厂必须都是空数组，
  // 否则新用户一开就"看到别人的任务"
  assert.match(main, /byMode: \{\s*regular: \{ checked: \[\], done: \[\], doneSkip: \[\], ignored: \[\] \},\s*pve: \{ checked: \[\], done: \[\], doneSkip: \[\], ignored: \[\] \},\s*pvps: \{ checked: \[\], done: \[\], doneSkip: \[\], ignored: \[\] \},/,
    'DEFAULTS 的 quests.byMode 三个模式不全 / 不是空数组');
});

test('渲染层拿不到 checked 时也兜底成空集合（老存档缺字段不会变成"全勾"）', () => {
  const mapJs = fs.readFileSync(path.join(ROOT, 'renderer', 'map.js'), 'utf-8');
  // 读配置的活儿挪到 renderer/common/quest-progress.js（纯函数，能单测），
  // 那边对缺失/坏数据的兜底是空数组；这里守"渲染层确实走它"
  assert.match(mapJs, /quest\.byMode = loadProgressByMode\(cfg\)/,
    '渲染层没走 loadProgressByMode（缺字段时可能不是空集合）');
  const prog = fs.readFileSync(path.join(ROOT, 'renderer', 'common', 'quest-progress.js'), 'utf-8');
  assert.match(prog, /const arr = \(v\) => \(Array\.isArray\(v\) \? v : \[\]\);/,
    'quest-progress 没把缺字段兜成空数组');
});

test('打包白名单里没有用户数据目录（发出去的 exe 不带任何人的配置）', () => {
  const files = pkg.build && pkg.build.files ? pkg.build.files : [];
  for (const f of files) {
    assert.ok(!/Aquamap_data/.test(f), `打包白名单里混进了用户数据目录：${f}`);
    assert.ok(!/settings\.json|annotations\.json|state\.json/.test(f), `打包白名单里混进了用户数据文件：${f}`);
  }
});
