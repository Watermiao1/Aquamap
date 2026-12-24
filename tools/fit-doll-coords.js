#!/usr/bin/env node
'use strict';

/**
 * 从玩偶点同位点拟合「原始世界坐标 -> 用户实测正确坐标」的 2D 仿射（2026-12-10）。
 *
 * 输入 data/doll-coord-sites.json 的 maps.<key>.pairs：
 *   { raw: [x, z], correct: [x, z], note? }
 * 拟合 x' = a*x + b*z + c、z' = d*x + e*z + f，写回 _fit（对象格式 {a,b,c}，
 * 和 src/doll-coords.js 的读取方式一致，也和 player-coord-sites.json 保持同构）。
 *
 * 只作用于玩偶标记（mergedDump 挂 detail.dolls 时套用），不改全局 eftarkov 标定。
 *
 * 用法：node tools/fit-doll-coords.js [--report]
 *   --report 只打印不写文件（试算用）
 */
const fs = require('fs');
const path = require('path');
const { affineFit } = require('./lib/eftarkov-coords');

const FILE = path.join(__dirname, '..', 'data', 'doll-coord-sites.json');
const REPORT = process.argv.includes('--report');

/**
 * affineFit 用 px/py 字段名，回调只收点本身（不给索引），
 * 且是真正的最小二乘（多点全用上；solve3 只取前 3 点）。返回 {a,b,c}。
 */
function fit(pairs, pick) {
  const pts = pairs.map((p) => ({ px: p.raw[0], py: p.raw[1], _src: p }));
  return affineFit(pts, (p) => pick(p._src));
}

function evalFit(f, p) {
  return f.a * p.raw[0] + f.b * p.raw[1] + f.c;
}

function main() {
  const doc = JSON.parse(fs.readFileSync(FILE, 'utf-8'));
  for (const [key, entry] of Object.entries(doc.maps || {})) {
    const pairs = (entry.pairs || []).filter((p) => p && p.raw && p.correct);
    if (pairs.length < 3) {
      console.log(`[fit] ${key}: 只有 ${pairs.length} 点，完整仿射至少 3 点`);
      continue;
    }
    const fx = fit(pairs, (p) => p.correct[0]);
    const fz = fit(pairs, (p) => p.correct[1]);
    if (!fx || !fz) { console.log(`[fit] ${key}: 解不出仿射（点共线？）`); continue; }

    let maxErr = 0;
    const rows = [];
    for (const p of pairs) {
      const ex = evalFit(fx, p) - p.correct[0];
      const ez = evalFit(fz, p) - p.correct[1];
      const dist = Math.hypot(ex, ez);
      maxErr = Math.max(maxErr, dist);
      rows.push({ p, ex, ez, dist });
    }

    // 参考值：纯平移模型（Δ 的均值）。实测表明偏差的主体就是整体平移，
    // 仿射里的旋转/缩放项都 ≤1.5%，属于读数噪声。留这个字段方便以后判断
    // "到底该不该上完整仿射" —— 两者残差接近就别把地图拧歪。
    const n = pairs.length;
    const tx = pairs.reduce((s, p) => s + (p.correct[0] - p.raw[0]), 0) / n;
    const tz = pairs.reduce((s, p) => s + (p.correct[1] - p.raw[1]), 0) / n;
    let transErr = 0;
    for (const p of pairs) {
      transErr = Math.max(
        transErr,
        Math.hypot(p.raw[0] + tx - p.correct[0], p.raw[1] + tz - p.correct[1])
      );
    }

    console.log(`[fit] ${key}: ${pairs.length} 点，最大残差 ${maxErr.toFixed(4)}m`);
    console.log(`      fx = ${JSON.stringify(fx)}`);
    console.log(`      fz = ${JSON.stringify(fz)}`);
    console.log(
      `      纯平移 tx=${tx.toFixed(3)} tz=${tz.toFixed(3)}（模长 ${Math.hypot(tx, tz).toFixed(2)}m），` +
        `最大残差 ${transErr.toFixed(4)}m`
    );
    console.log('      逐点残差（预测 - 实测）：');
    for (const r of rows) {
      console.log(
        `        raw(${r.p.raw[0]}, ${r.p.raw[1]}) -> 实测(${r.p.correct[0]}, ${r.p.correct[1]})` +
          `  Δ(${r.ex >= 0 ? '+' : ''}${r.ex.toFixed(2)}, ${r.ez >= 0 ? '+' : ''}${r.ez.toFixed(2)})` +
          `  |${r.dist.toFixed(2)}m| ${r.p.note || ''}`
      );
    }

    if (!REPORT) {
      entry._fit = { fx, fz, _points: pairs.length, _maxResidual: +maxErr.toFixed(4) };
      entry._translate = {
        tx: +tx.toFixed(3),
        tz: +tz.toFixed(3),
        _maxResidual: +transErr.toFixed(4),
        _note: '参考值，不参与校正。实测偏差主体就是整体平移，仿射的旋转/缩放项属噪声。',
      };
    }
  }
  if (!REPORT) {
    fs.writeFileSync(FILE, JSON.stringify(doc, null, 2) + '\n');
    console.log('[out] ' + FILE);
  }
}

main();
