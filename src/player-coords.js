'use strict';

/**
 * 玩家坐标按图校正（用户 2026-12-10 起逐图给同位点）。
 *
 * 游戏截图文件名里的 (x,y,z) 是游戏世界坐标，和软件底图对不上（尤其破冰船：
 * 游戏原始坐标和 eftarkov 底图之间差一个缩放+平移）。用户上船实测给出
 * 「游戏内坐标 -- 软件内正确坐标与楼层」，这里按拟合出的仿射把玩家点搬到底图上。
 *
 * **只改玩家定位/轨迹**，不改地图、图标、任务点 —— 那些走 eftarkov 标定，
 * 和玩家定位是两套口径（见 data/eftarkov-calibration.json 的 _playerNote）。
 */
const fs = require('fs');
const path = require('path');

const FILE = path.join(__dirname, '..', 'data', 'player-coord-sites.json');
let cache = null;

function load() {
  if (cache !== null) return cache;
  try {
    cache = JSON.parse(fs.readFileSync(FILE, 'utf-8'));
  } catch {
    cache = { maps: {} };
  }
  return cache;
}

/** 清空缓存（用户改了 data 文件或测试用） */
function reset() { cache = null; }

/**
 * 校正一次定位的 x/z。没有该图的同位点/拟合系数就原样返回。
 * @param {string} mapKey  当前地图 detail.key（如 icebreaker）
 * @param {{x:number,y:number,z:number}} pos
 * @returns {{x:number,y:number,z:number,corrected:boolean}}
 */
function correct(mapKey, pos) {
  if (!pos) return { x: undefined, y: undefined, z: undefined, corrected: false };
  const out = { x: pos.x, y: pos.y, z: pos.z, corrected: false };
  if (!Number.isFinite(Number(pos.x)) || !Number.isFinite(Number(pos.z))) return out;
  const entry = (load().maps || {})[mapKey];
  if (!entry || !entry._fit) return out;
  const { fx, fz } = entry._fit;
  const gx = Number(pos.x), gz = Number(pos.z);
  const nx = fx.a * gx + fx.b * gz + fx.c;
  const nz = fz.a * gx + fz.b * gz + fz.c;
  if (!Number.isFinite(nx) || !Number.isFinite(nz)) return out;
  out.x = +nx.toFixed(3);
  out.z = +nz.toFixed(3);
  out.corrected = true;
  return out;
}

module.exports = { correct, load, reset, FILE };
