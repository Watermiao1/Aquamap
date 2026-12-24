'use strict';

/**
 * 玩偶刷新点坐标校正（用户 2026-12-10 上船实测给同位点）。
 *
 * data/doll-spawns.json 的坐标由 eftarkov 像素经**自动标定**换算，用户实测有 1~3m 误差。
 * 按用户给的「原始坐标 -- 软件内正确坐标」拟合仿射，只在挂 detail.dolls 时套用。
 *
 * 两种模式，都存成 _fit（纯平移本身就是一个仿射，读法不用分叉）：
 *   拟合   —— pairs ≥3 时由 tools/fit-doll-coords.js 算出 {a,b,c}（工厂 6 点）
 *   平移   —— 用户只给一组点、明确说「整体平移」时手填 a=1,b=0 / a=0,b=1（海关）
 *
 * 只改玩偶标记坐标，不改全局 eftarkov 标定（那套管钥匙/物资/任务），也不改玩家坐标
 * （玩家走 src/player-coords.js）。三套口径互不干扰。
 */
const fs = require('fs');
const path = require('path');

const FILE = path.join(__dirname, '..', 'data', 'doll-coord-sites.json');
let cache = null;

function load() {
  if (cache !== null) return cache;
  try { cache = JSON.parse(fs.readFileSync(FILE, 'utf-8')); }
  catch { cache = { maps: {} }; }
  return cache;
}
function reset() { cache = null; }

/**
 * 校正玩偶点的 x/z。无该图拟合系数就原样返回。
 * @param {string} mapKey 地图 detail.key
 * @param {{x:number,z:number}} p
 * @returns {{x:number,z:number,corrected:boolean}}
 */
function correct(mapKey, p) {
  if (!p || !Number.isFinite(Number(p.x)) || !Number.isFinite(Number(p.z))) {
    return { x: p && p.x, z: p && p.z, corrected: false };
  }
  const entry = (load().maps || {})[mapKey];
  if (!entry || !entry._fit) return { x: p.x, z: p.z, corrected: false };
  const { fx, fz } = entry._fit;
  const gx = Number(p.x), gz = Number(p.z);
  const nx = fx.a * gx + fx.b * gz + fx.c;
  const nz = fz.a * gx + fz.b * gz + fz.c;
  if (!Number.isFinite(nx) || !Number.isFinite(nz)) return { x: p.x, z: p.z, corrected: false };
  return { x: +nx.toFixed(2), z: +nz.toFixed(2), corrected: true };
}

module.exports = { correct, load, reset, FILE };
