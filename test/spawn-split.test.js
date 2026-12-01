'use strict';

/**
 * 出生点分 PMC / Scav / 共用三类（用户 2026-11-30：「把 pmc 出生的与 scav 分开」）。
 *
 * 上游 `detail.spawns[].sides` 全库只有四种：["scav"] 1850 / ["all"] 755 / ["pmc"] 527 / ["none"] 2。
 * `all` 是"玩家和 bot 都能在这儿出生" —— 塞进 PMC 或 Scav 都是骗人，所以单列一类。
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const MV = fs.readFileSync(path.join(ROOT, 'renderer', 'common', 'map-view.js'), 'utf-8');
const MAIN = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf-8');

test('标记按 sides 拆成三个分组，none 直接跳过', () => {
  assert.match(MV, /const both = sides\.includes\('all'\) \|\| \(sides\.includes\('pmc'\) && sides\.includes\('scav'\)\)/,
    '没把 all（或同时含 pmc+scav）判成共用');
  assert.match(MV, /push\('spawn_' \+ kind,/, '没按 kind 分组建标记');
  assert.match(MV, /if \(!kind\) continue;/, 'none 没跳过');
});

test('三类各自有图例定义、图标和中文名', () => {
  for (const k of ['spawn_pmc', 'spawn_scav', 'spawn_all']) {
    assert.match(MV, new RegExp(`${k}: \\{ label: '[^']+'`), `${k} 没有 MARKER_GROUPS 定义`);
  }
  assert.match(MV, /case 'spawn_pmc': return has\('spawn_pmc'\)/, '图例图标没认 spawn_pmc');
  assert.match(MV, /case 'spawn_scav': return has\('spawn_scav'\)/, '图例图标没认 spawn_scav');
  assert.match(MV, /case 'spawn_all':/, '图例图标没认 spawn_all');
  // 地图上的图标
  assert.match(MV, /if \(m\.group === 'spawn_pmc'\)/, '标记图标没认 spawn_pmc');
  assert.match(MV, /if \(m\.group === 'spawn_scav'\) return has\('spawn_scav'\)/, '标记图标没认 spawn_scav');
  assert.match(MV, /if \(m\.group === 'spawn_all'\)/, '标记图标没认 spawn_all');
  // 共用不能和 PMC 用同一张图（否则两类又糊在一起）
  const allBlock = MV.slice(MV.indexOf("if (m.group === 'spawn_all')"), MV.indexOf("if (m.group === 'spawn')"));
  assert.ok(allBlock.includes('spawn_bot_pmc'), '共用没用自己的图标');
});

test('图例里三行都在，且归到「Boss · 出生点」大类', () => {
  assert.match(MV, /\['boss', 'spawn_pmc', 'spawn_scav', 'spawn_all'\]\.map\(entry\)/, '图例没生成三行');
  assert.match(MV, /k\.startsWith\('spawn_'\)\) return 'g-threat'/, 'spawn_* 没归到 g-threat');
  assert.match(MV, /g === 'spawn' \|\| g\.startsWith\('spawn_'\)\) return 7/, '雷达层级没认 spawn_*');
});

test('老存档只有一个 spawn 开关：拆分后跟着它走', () => {
  assert.match(MV, /for \(const k of \['spawn_pmc', 'spawn_scav', 'spawn_all'\]\) defaults\[k\] = on;/,
    '老配置的 spawn 开关没迁移（升级后可能突然满屏出生点，或反过来全没了）');
});

test('全新安装默认仍不画出生点（和拆分前一致）', () => {
  assert.match(MAIN, /spawn_pmc: false, spawn_scav: false, spawn_all: false,/, '默认值没跟着拆');
  assert.ok(!/markerToggles: \{[^}]*\bspawn: true/.test(MAIN), '默认值又把出生点打开了');
});
