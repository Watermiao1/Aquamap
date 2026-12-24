#!/usr/bin/env node
'use strict';

/**
 * 撤离点阵营以 eftarkov **网站为准**（用户 2026-12-10：「scav撤离点数量听它的」）。
 *
 * 网站 https://www.eftarkov.com/map/<mapId> 页面里 `<script id="map-config">` 的 markers
 * 带 `category_path`：
 *   - `撤离点 - PMC`  / `撤离点 - SCAV`
 * 同一个门**会同时出现在两栏**（双方各自都能走），合作点也两边都列 —— 网站没有单独的
 * 「合作」分类，它只回答"谁能走"，不回答"是不是必须一起走"（后者仍由名字里的「合作」判定）。
 *
 * 我们上游 `maps-dump.json` 的 `faction` 跟网站对不上，实测（2026-12-10）：
 *   中心区 Tartowers销售办公室、立交桥 走私者隧道、海关 ZB-1011 … 我们写 pmc，网站列 SCAV；
 *   实验室三个电梯我们写 shared，网站根本没列在 SCAV。
 * 所以生成一张覆盖表，渲染层按 **我们的撤离点名字** 查表，拿网站的"谁能走"重算分组。
 *
 * 配对顺序：名字归一化 → 世界坐标最近（≤15m，复用钥匙锚点仿射）。
 * 中心区自动标定残差大，四个点里有三个配不上坐标，靠名字兜底正好补回来。
 *
 * 输出 data/extract-site-sides.json：
 *   { maps: { <detail.key>: { byName: { <我们的撤离点原名>: { pmc, scav, siteNames } } } } }
 * 没配上的点**不写进表**，渲染层退回原 faction 逻辑，不会凭空丢点。
 */
const fs = require('fs');
const path = require('path');
const { readConfig, calibrate, pixelToWorld } = require('./lib/eftarkov-coords');

const REPO = path.join(__dirname, '..');
const OUT = path.join(REPO, 'data', 'extract-site-sides.json');
const BASE = 'https://www.eftarkov.com';
const UA = 'Mozilla/5.0 (compatible; aquamap/2.6; +https://github.com/Watermiao1/Aquamap)';
const NEAR_M = 15;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchText(url, tries = 3) {
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url, { headers: { 'user-agent': UA, accept: 'text/html' } });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return await r.text();
    } catch (e) {
      last = e;
      await sleep(700 * (i + 1));
    }
  }
  throw new Error(`${url} 失败：${last && last.message}`);
}

/** 去括号后缀（合作撤离点/合作撤离）、空格和分隔符，英文大小写归一 */
function nameKey(s) {
  return String(s || '')
    .replace(/[（(][^）)]*[）)]/g, '')
    .replace(/[\s\u3000·・\-_]/g, '')
    .toLowerCase();
}

function num(v, d) { return Number.isFinite(Number(v)) ? Number(v) : d; }

function sitePointsOf(cfg) {
  const byKey = new Map();
  for (const mk of cfg.markers || []) {
    const cp = String(mk.category_path || '');
    if (!cp.startsWith('撤离点 - ')) continue;
    const side = cp.slice(5).trim().toLowerCase();
    if (side !== 'pmc' && side !== 'scav' && side !== '转移点') continue;
    if (side === '转移点') continue; // 转移点单独一类，不参与阵营覆盖
    const k = nameKey(mk.title);
    if (!k) continue;
    let rec = byKey.get(k);
    if (!rec) {
      rec = { name: mk.title, pmc: false, scav: false, px: num(mk.x, 0), py: num(mk.y, 0), siteNames: [] };
      byKey.set(k, rec);
    }
    rec[side] = true;
    rec.siteNames.push(String(mk.title || ''));
  }
  return [...byKey.values()];
}

async function main() {
  const dump = JSON.parse(fs.readFileSync(path.join(REPO, 'data', 'maps-dump.json'), 'utf-8'));
  const seen = new Set();
  const maps = {};
  const stats = [];
  const near2 = NEAR_M * NEAR_M;

  for (const m of dump.maps || []) {
    const d = m.detail || {};
    const id = String(d.id || '');
    if (!/^[0-9a-f]{24}$/.test(id)) continue; // 变体图的自造 slug 没有 eftarkov 页面
    if (seen.has(d.key)) continue;
    seen.add(d.key);

    let cfg = null;
    try {
      const html = await fetchText(`${BASE}/map/${id}`);
      const hit = html.match(/<script id="map-config" type="application\/json">([\s\S]*?)<\/script>/);
      if (!hit) throw new Error('页面里没有 map-config');
      cfg = JSON.parse(hit[1]);
      await sleep(250);
    } catch (e) {
      console.log(`[sides] 抓取失败 ${m.name}：${e.message}（用缓存）`);
      cfg = readConfig(id);
    }
    if (!cfg) { stats.push([m.name, '无 map-config']); continue; }

    const site = sitePointsOf(cfg);
    if (!site.length) { stats.push([m.name, '网站没有撤离点分类']); continue; }
    const cal = calibrate(d, cfg);

    const ours = (d.extracts || []).filter((e) => e && e.name && e.position);
    const byName = new Map();
    const usedSite = new Set();
    let byNameHit = 0, byCoordHit = 0;

    // ① 名字归一化直配（中心区坐标标不准时全靠它）
    for (const e of ours) {
      const k = nameKey(e.name);
      const s = site.find((x) => nameKey(x.name) === k && !usedSite.has(x));
      if (!s) continue;
      usedSite.add(s);
      byName.set(e.name, { pmc: s.pmc, scav: s.scav, siteNames: s.siteNames });
      byNameHit++;
    }
    // ② 坐标兜底：名字写法不同（EMERCOM 检查站 vs Emercom 检查点）
    if (cal) {
      for (const s of site) {
        if (usedSite.has(s)) continue;
        const w = pixelToWorld(cal, s.px, s.py);
        let best = null, bd = near2;
        for (const e of ours) {
          if (byName.has(e.name)) continue;
          const dx = num(e.position.x, 0) - w.x, dz = num(e.position.z, 0) - w.z;
          const dd = dx * dx + dz * dz;
          if (dd < bd) { bd = dd; best = e; }
        }
        if (!best) continue;
        usedSite.add(s);
        byName.set(best.name, { pmc: s.pmc, scav: s.scav, siteNames: s.siteNames });
        byCoordHit++;
      }
    }

    if (byName.size) maps[d.key] = { byName: Object.fromEntries(byName) };
    stats.push([m.name, `${byName.size} 条（名字 ${byNameHit} / 坐标 ${byCoordHit}；网站 ${site.length}）`]);
  }

  console.log('[sides] eftarkov 撤离点阵营覆盖表');
  for (const [n, s] of stats) console.log(`  ${String(n).padEnd(8)} ${s}`);

  const payload = {
    _note: '撤离点"谁能走"以 eftarkov 网站为准（用户 2026-12-10）。按我们的撤离点原名索引，'
      + 'pmc/scav 来自网站 map-config 的 category_path；同一个门两边都能走时两个都是 true。'
      + '没配上的点不写进来，渲染层退回上游 faction。合作与否则仍按名字里的「合作」判定。',
    _source: 'https://www.eftarkov.com/map/<mapId> → <script id="map-config"> markers[category_path]',
    fetchedAt: new Date().toISOString(),
    maps,
  };
  fs.writeFileSync(OUT, JSON.stringify(payload, null, 1) + '\n');
  const total = Object.values(maps).reduce((n, v) => n + Object.keys(v.byName).length, 0);
  console.log(`\n[out] ${OUT}`);
  console.log(`[out] ${Object.keys(maps).length} 张图 / ${total} 条 · ${(fs.statSync(OUT).size / 1024).toFixed(1)} KB`);
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
