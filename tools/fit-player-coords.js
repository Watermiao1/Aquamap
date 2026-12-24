#!/usr/bin/env node
'use strict';

/**
 * 从玩家同位点拟合「游戏坐标 -> 软件底图坐标」的 2D 仿射（用户 2026-12-10 起逐图给点）。
 *
 * 输入 data/player-coord-sites.json 的 maps.<key>.pairs：
 *   { game: [gx, gz], map: [mx, mz], floor: '楼层说明' }
 * 拟合 worldX = a*gx + b*gz + c、worldZ = d*gx + e*gz + f，把结果写回同文件的 _fit 字段。
 *
 * 只校正玩家定位/轨迹，不改地图与图标（那套是 eftarkov 标定，见 eftarkov-calibration.json）。
 * 用法：node tools/fit-player-coords.js [--report]
 */
const fs = require('fs');
const path = require('path');
const { affineFit } = require('./lib/eftarkov-coords');

const FILE = path.join(__dirname, '..', 'data', 'player-coord-sites.json');
const REPORT = process.argv.includes('--report');

/**
 * affineFit 用 px/py 字段名，回调只收点本身（不给索引），
 * 且是真正的最小二乘（多点全用上；solve3 只取前 3 点）。返回 {a,b,c}。
 */
function fit(pairs, pick) {
  const pts = pairs.map((p) => ({ px: p.game[0], py: p.game[1], _src: p }));
  return affineFit(pts, (p) => pick(p._src));
}

function main() {
  const doc = JSON.parse(fs.readFileSync(FILE, 'utf-8'));
  for (const [key, entry] of Object.entries(doc.maps || {})) {
    const pairs = (entry.pairs || []).filter((p) => p && p.game && p.map);
    if (pairs.length < 3) { console.log(`[fit] ${key}: 只有 ${pairs.length} 点，至少 3 点才能拟合`); continue; }
    const fx = fit(pairs, (p) => p.map[0]);
    const fz = fit(pairs, (p) => p.map[1]);
    if (!fx || !fz) { console.log(`[fit] ${key}: 解不出仿射（点共线？）`); continue; }
    let maxErr = 0;
    for (const p of pairs) {
      const ex = Math.abs(fx.a * p.game[0] + fx.b * p.game[1] + fx.c - p.map[0]);
      const ez = Math.abs(fz.a * p.game[0] + fz.b * p.game[1] + fz.c - p.map[1]);
      maxErr = Math.max(maxErr, ex, ez);
    }
    console.log(`[fit] ${key}: ${pairs.length} 点，最大残差 ${maxErr.toFixed(4)}m`);
    console.log(`      fx = ${JSON.stringify(fx)}`);
    console.log(`      fz = ${JSON.stringify(fz)}`);
    if (!REPORT) {
      entry._fit = { fx, fz, _points: pairs.length, _maxResidual: +maxErr.toFixed(4) };
    }
  }
  if (!REPORT) {
    fs.writeFileSync(FILE, JSON.stringify(doc, null, 2) + '\n');
    console.log('[out] ' + FILE);
  }
}

main();
