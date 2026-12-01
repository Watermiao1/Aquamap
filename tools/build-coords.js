#!/usr/bin/env node
'use strict';

/**
 * 把 eftarkov 的「像素坐标」换算成游戏世界坐标，落进本地数据文件。
 *
 * 为什么需要换算：eftarkov 的剧情点 / 钥匙点存的是**它自己底图的像素**（各图尺寸不同，
 * 海岸线 1700×1100、破冰船 3000×5400、森林 2800×2800），而且底图留白跟我们的 SVG 不一样，
 * 直接用「像素 ÷ 画布宽 × 我们的像素框」算出来会偏几十米（实测灯塔偏 57m）。
 *
 * 标定方法（每张图独立）：
 *   拿**钥匙锁点**当锚点 —— 上游 maps-dump 的 `locks` 是游戏世界坐标（精确），
 *   eftarkov 地图页的 `key_item_id` 标记是同一把钥匙的像素点。同一把钥匙配成一对，
 *   拟合一个仿射变换 `world = A·pixel + b`（带旋转，能吃掉底图的翻转/留白）。
 *   实测残差：海岸线 0.7m、海关 0.9m、储备站 1.0m、街区 1.2m、灯塔 1.8m。
 *   灯塔那一条用用户给的 Paradigm 航运文件锚点验证：偏差 2.2m。
 *
 * 产出两份数据（都是生成物，但**不覆盖**上游抓的 storylines.json / 手工修正）：
 *   1. data/story-point-fixes.json —— 每条剧情步骤的 worldX/worldZ（渲染层已在用）；
 *   2. data/key-locations.json 里的 `world` 字段 —— 上游没有锁点、只有 wiki 标记的钥匙，
 *      补上坐标后资料库才会出现「定位」按钮（例：检查哨站钥匙）。
 *
 * 用法:
 *   node tools/build-coords.js              # 用缓存标定（build/upstream/keys/map-*.json）
 *   node tools/build-coords.js --report     # 只打印标定质量，不写文件
 *
 * 依赖: 先跑过 `npm run fetch:keys`（会缓存各图 map-config）
 */

const fs = require('fs');
const path = require('path');

const REPO = path.join(__dirname, '..');
const DATA = path.join(REPO, 'data');
const CACHE = path.join(REPO, 'build', 'upstream', 'keys');
const REPORT_ONLY = process.argv.includes('--report');

// ---- 最小二乘：world = a*px + b*py + c ----
function solve3(A, b) {
  const M = A.map((r, i) => [...r, b[i]]);
  for (let i = 0; i < 3; i++) {
    let p = i;
    for (let k = i + 1; k < 3; k++) if (Math.abs(M[k][i]) > Math.abs(M[p][i])) p = k;
    if (Math.abs(M[p][i]) < 1e-12) return null;
    [M[i], M[p]] = [M[p], M[i]];
    for (let k = 0; k < 3; k++) {
      if (k === i) continue;
      const f = M[k][i] / M[i][i];
      for (let j = i; j < 4; j++) M[k][j] -= f * M[i][j];
    }
  }
  return [M[0][3] / M[0][0], M[1][3] / M[1][1], M[2][3] / M[2][2]];
}

function affineFit(pts, pick) {
  const S = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
  const T = [0, 0, 0];
  for (const p of pts) {
    const v = [p.px, p.py, 1];
    const y = pick(p);
    for (let i = 0; i < 3; i++) {
      for (let j = 0; j < 3; j++) S[i][j] += v[i] * v[j];
      T[i] += v[i] * y;
    }
  }
  const c = solve3(S, T);
  return c ? { a: c[0], b: c[1], c: c[2] } : null;
}

const applyX = (f, px, py) => f.a * px + f.b * py + f.c;

/** 上游投影（和渲染层 makeProjection/mapPixelBounds 同一套），用来做粗匹配的初值 */
function projection(detail) {
  const [n, r, i, a] = detail.transform || [];
  const rot = ((detail.coordinateRotation || 0) * Math.PI) / 180;
  const cos = Math.cos(rot), sin = Math.sin(rot);
  const project = (x, z) => ({ x: (x * cos - z * sin) * n + r, y: (x * sin + z * cos) * -i + a });
  const unproject = (px, py) => {
    const x0 = (px - r) / n, z0 = (py - a) / -i;
    return { x: x0 * cos + z0 * sin, z: -x0 * sin + z0 * cos };
  };
  const [c1, c2] = detail.bounds || [[0, 0], [0, 0]];
  const pts = [project(c1[0], c1[1]), project(c1[0], c2[1]), project(c2[0], c1[1]), project(c2[0], c2[1])];
  const xs = pts.map((p) => p.x), ys = pts.map((p) => p.y);
  const minX = Math.min(...xs), minY = Math.min(...ys);
  return { unproject, px: { minX, minY, width: Math.max(...xs) - minX, height: Math.max(...ys) - minY } };
}

/** 一张图的标定：返回 { w, h, fx, fz, n, med } */
function calibrate(detail, cfg) {
  const floor0 = (cfg.floors || [])[0];
  if (!floor0 || !detail.locks || !detail.locks.length) return null;
  const W = Number(floor0.width), H = Number(floor0.height);
  if (!(W > 0 && H > 0)) return null;
  const proj = projection(detail);
  const locks = new Map();
  for (const l of detail.locks) {
    const id = l.key && l.key.id;
    if (!id || !l.position) continue;
    if (!locks.has(id)) locks.set(id, []);
    locks.get(id).push({ x: l.position.x, z: l.position.z });
  }
  const cands = [];
  for (const mk of cfg.markers || []) {
    if (!mk.key_item_id || /刷/.test(String(mk.title))) continue;
    const lk = locks.get(mk.key_item_id);
    if (!lk) continue;
    const ex = Number(mk.x), ey = Number(mk.y);
    if (!Number.isFinite(ex) || !Number.isFinite(ey)) continue;
    const nw = proj.unproject(proj.px.minX + (ex / W) * proj.px.width, proj.px.minY + (ey / H) * proj.px.height);
    let best = null;
    for (const w of lk) {
      const dd = Math.hypot(w.x - nw.x, w.z - nw.z);
      if (!best || dd < best.d) best = { d: dd, w };
    }
    if (best && best.d < 150) cands.push({ px: ex, py: ey, wx: best.w.x, wz: best.w.z });
  }
  if (cands.length < 4) return null;
  let pts = cands;
  let fx = null, fz = null;
  for (let round = 0; round < 3; round++) {
    fx = affineFit(pts, (p) => p.wx);
    fz = affineFit(pts, (p) => p.wz);
    if (!fx || !fz) return null;
    const res = pts.map((p) => Math.hypot(applyX(fx, p.px, p.py) - p.wx, applyX(fz, p.px, p.py) - p.wz));
    const med = res.slice().sort((a, b) => a - b)[Math.floor(res.length / 2)];
    const keep = pts.filter((p, i) => res[i] <= Math.max(med * 3, 15));
    if (keep.length === pts.length || keep.length < 4) break;
    pts = keep;
  }
  const res = pts.map((p) => Math.hypot(applyX(fx, p.px, p.py) - p.wx, applyX(fz, p.px, p.py) - p.wz));
  return {
    w: W, h: H, fx, fz, n: pts.length,
    med: res.slice().sort((a, b) => a - b)[Math.floor(res.length / 2)],
    max: Math.max(...res),
  };
}

function readJson(p) { return JSON.parse(fs.readFileSync(p, 'utf-8')); }

function main() {
  const dump = readJson(path.join(DATA, 'maps-dump.json'));
  const calib = new Map();
  const rows = [];
  for (const m of dump.maps || []) {
    const d = m.detail;
    if (!d) continue;
    const f = path.join(CACHE, `map-${d.id}.json`);
    if (!fs.existsSync(f)) continue;
    const c = calibrate(d, readJson(f));
    if (!c) { rows.push([m.name, '锚点不足']); continue; }
    calib.set(d.id, { name: m.name, ...c });
    rows.push([m.name, `${c.n} 锚点，残差 ${c.med.toFixed(1)}m（最大 ${c.max.toFixed(0)}m）`]);
  }
  console.log('[coords] 标定结果');
  for (const [n, s] of rows) console.log(`  ${String(n).padEnd(6)} ${s}`);
  if (REPORT_ONLY) return;
  if (!calib.size) {
    console.error('[coords] 没有任何图能标定 —— 先跑 npm run fetch:keys 缓存各图 map-config');
    process.exit(1);
  }

  // ---- 1) 剧情点 ----
  const storyFile = path.join(DATA, 'storylines.json');
  const fixFile = path.join(DATA, 'story-point-fixes.json');
  const stories = readJson(storyFile);
  const oldFixes = fs.existsSync(fixFile) ? readJson(fixFile) : {};
  const fixes = { _note: '剧情点世界坐标（tools/build-coords.js 生成）。worldX/worldZ 由 eftarkov 像素坐标经每图独立标定换算，残差 1~3 米。手工改动会被下次生成覆盖，要固定某个点请改 _manual。' };
  let converted = 0, skipped = [];
  for (const sl of stories.storylines || []) {
    for (const st of sl.steps || []) {
      for (const m of st.maps || []) {
        const c = calib.get(m.mapId);
        if (!c) { skipped.push(`${sl.name} / ${st.title}（${m.mapName || m.mapId} 无标定）`); continue; }
        if (!Number.isFinite(Number(m.x)) || !Number.isFinite(Number(m.y))) continue;
        const px = Number(m.x), py = Number(m.y);
        if (!fixes[st.objId]) fixes[st.objId] = {};
        fixes[st.objId][m.markerId] = {
          worldX: +applyX(c.fx, px, py).toFixed(1),
          worldZ: +applyX(c.fz, px, py).toFixed(1),
        };
        converted++;
      }
    }
  }
  // 人工锚点：永远以手工值为准（用户实测的 Paradigm 航运文件）。
  // **只认 `_manual`**，不要从顶层条目里"捡" —— 顶层全是本工具生成的，
  // 捡回来当手工值会让每次重跑都冻结上一轮的旧结果，永远算不出新标定。
  const manual = oldFixes._manual || {};
  let manualCount = 0;
  for (const [objId, byMarker] of Object.entries(manual)) {
    if (!byMarker || typeof byMarker !== 'object') continue;
    fixes[objId] = fixes[objId] || {};
    for (const [mid, v] of Object.entries(byMarker)) { fixes[objId][mid] = v; manualCount++; }
  }
  fixes._manual = manual;
  // 全局偏移不再需要：每个点都是单独换算过的，再加偏移就是二次修正
  fixes._offset = { x: 0, z: 0 };
  fs.writeFileSync(fixFile, JSON.stringify(fixes, null, 1) + '\n');
  console.log(`[coords] 剧情点：换算 ${converted} 个（手工锚点 ${manualCount} 个）` + (skipped.length ? `，跳过 ${skipped.length}` : ''));
  for (const s of skipped.slice(0, 8)) console.log('  跳过 ' + s);

  // ---- 2) 钥匙：上游没锁点、只有 wiki 标记的，补 world 坐标 ----
  const keyFile = path.join(DATA, 'key-locations.json');
  const keys = readJson(keyFile);
  const lockHas = new Map();
  for (const m of dump.maps || []) {
    for (const l of (m.detail && m.detail.locks) || []) {
      const id = l.key && l.key.id;
      if (id) lockHas.set(id, true);
    }
  }
  // mapId -> keyId -> 标记像素
  const markers = new Map();
  for (const [mapId, c] of calib) {
    const cfg = readJson(path.join(CACHE, `map-${mapId}.json`));
    for (const mk of cfg.markers || []) {
      if (!mk.key_item_id || /刷/.test(String(mk.title))) continue;
      if (!markers.has(mapId)) markers.set(mapId, new Map());
      const byKey = markers.get(mapId);
      if (!byKey.has(mk.key_item_id)) byKey.set(mk.key_item_id, []);
      byKey.get(mk.key_item_id).push({ px: Number(mk.x), py: Number(mk.y), floor: String(mk.floor_key || '') });
    }
  }
  const floorText = (fk) => (/^-(\d+)$/.test(fk) ? `地下${fk.slice(1)}层` : (/^\d+$/.test(fk) ? `${fk}层` : ''));
  let keyAdded = 0;
  for (const [keyId, entry] of Object.entries(keys.keys || {})) {
    if (lockHas.has(keyId)) continue; // 上游有锁点，本来就有坐标
    for (const loc of entry.locations || []) {
      if (loc.world) continue;
      const c = calib.get(loc.mapId);
      const byKey = markers.get(loc.mapId);
      if (!c || !byKey || !byKey.has(keyId)) continue;
      const list = byKey.get(keyId);
      // 楼层能对上、且只有一个候选时才落坐标；多个候选不猜
      const floors = (loc.floors || []).map(floorText).filter(Boolean);
      const cand = floors.length ? list.filter((x) => floors.includes(floorText(x.floor))) : list;
      if (cand.length !== 1) continue;
      const p = cand[0];
      if (!Number.isFinite(p.px) || !Number.isFinite(p.py)) continue;
      loc.world = { x: +applyX(c.fx, p.px, p.py).toFixed(1), z: +applyX(c.fz, p.px, p.py).toFixed(1) };
      keyAdded++;
    }
  }
  keys._worldNote = 'locations[].world 是 wiki 标记点换算出来的游戏坐标（tools/build-coords.js）；上游 locks 里有的钥匙不需要它。';
  fs.writeFileSync(keyFile, JSON.stringify(keys, null, 1) + '\n');
  console.log(`[coords] 钥匙：补坐标 ${keyAdded} 处`);
}

try {
  main();
} catch (e) {
  console.error('[coords] 失败：', (e && e.stack) || e);
  process.exit(1);
}
