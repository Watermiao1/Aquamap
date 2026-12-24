#!/usr/bin/env node
'use strict';

/**
 * 玩偶刷新点 → data/doll-spawns.json（用户 2026-12-10 定稿）。
 *
 * 用户给的源：https://www.eftarkov.com/map/<mapId>，页面 map-config 里的
 * `markers[].category_path === '物品刷新点 - 塔科夫玩偶'` 就是玩偶刷新点。
 * 每个 marker 的 `item_ids_json` 列出这一格能刷出的玩偶 id，`description` 明确写着
 * 「玩偶刷新点是共用的，所有的刷新点都会刷新以下玩偶：Mechanic / Scav / Tagilla / 邪教徒」——
 * 所以**每个点刷的都一样**，图例不需要按娃娃种类拆行（用户原话）。
 *
 * 旧数据源（economy-dump 玩偶 id × maps-dump 的 lootLoose 战利品池推算）**整个废弃**：
 * 那是猜出来的点， website 现在是实标点。main.js#mergedDump() 只读本文件。
 *
 * 像素 -> 世界坐标复用 tools/lib/eftarkov-coords.js（钥匙锚点仿射）。
 * 玩偶名从 economy-dump 按 id 查（网站只给 id，不给中文名）。
 *
 * 用法:
 *   node tools/fetch-doll-spawns.js            # 抓页面 + 写 json
 *   node tools/fetch-doll-spawns.js --report   # 只报数，不写盘
 */

const fs = require('fs');
const path = require('path');
const { calibrate, applyX } = require('./lib/eftarkov-coords');

const REPO = path.join(__dirname, '..');
const OUT = path.join(REPO, 'data', 'doll-spawns.json');
const IMG_DIR = path.join(REPO, 'data', 'doll-spawn-images');
const BASE = 'https://www.eftarkov.com';
const UA = 'Mozilla/5.0 (compatible; aquamap/2.6; +https://github.com/Watermiao1/Aquamap)';
const CATEGORY = '物品刷新点 - 塔科夫玩偶';
const REPORT_ONLY = process.argv.includes('--report');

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

/** 从描述里抠中文玩偶名，用作信息卡副标题（站点偶尔只给 id 不给名字时的兜底） */
function descOf(mk) {
  return String(mk.description || '').replace(/\r/g, '').trim();
}

/** 站点实拍图文件名：/uploads/infoImg/xxx.webp -> xxx.webp */
function imageFiles(mk) {
  const out = [];
  const push = (u) => {
    const name = String(u || '').split('/').pop();
    if (name && /\.webp?$/i.test(name) && !out.includes(name)) out.push(name);
  };
  try {
    const list = JSON.parse(mk.images_json || '[]');
    if (Array.isArray(list)) for (const u of list) push(typeof u === 'string' ? u : u && u.url);
  } catch {}
  for (const u of mk.image_urls || []) push(u);
  push(mk.image_url);
  return out;
}

async function download(url, file, tries = 3) {
  if (fs.existsSync(file) && fs.statSync(file).size > 0) return 'cached';
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url, { headers: { 'user-agent': UA } });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const buf = Buffer.from(await r.arrayBuffer());
      if (buf.length < 200) throw new Error('too small: ' + buf.length);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, buf);
      return 'ok';
    } catch (e) {
      last = e;
      await sleep(500 * 2 ** i);
    }
  }
  console.warn(`  [warn] 图片下载失败 ${url}: ${last && last.message}`);
  return 'fail';
}

async function main() {
  const dump = JSON.parse(fs.readFileSync(path.join(REPO, 'data', 'maps-dump.json'), 'utf-8'));
  const econ = JSON.parse(fs.readFileSync(path.join(REPO, 'data', 'economy-dump.json'), 'utf-8'));
  const itemName = new Map((econ.items || []).map((it) => [it.id, it.name]));

  const seen = new Set();
  const maps = {};
  const stats = [];

  for (const m of dump.maps || []) {
    const detail = m.detail || {};
    const id = String(detail.id || '');
    if (!/^[0-9a-f]{24}$/.test(id)) continue;   // 变体图的自造 slug 没有 eftarkov 页面
    if (seen.has(detail.key)) continue;
    seen.add(detail.key);

    let cfg;
    try {
      const html = await fetchText(`${BASE}/map/${id}`);
      const hit = html.match(/<script id="map-config" type="application\/json">([\s\S]*?)<\/script>/);
      if (!hit) throw new Error('页面里没有 map-config');
      cfg = JSON.parse(hit[1]);
      await sleep(200);
    } catch (e) {
      stats.push([detail.key, `抓取失败：${e.message}`]);
      continue;
    }

    const marks = (cfg.markers || []).filter((mk) => mk && mk.category_path === CATEGORY);
    if (!marks.length) { stats.push([detail.key, '网站没有玩偶刷新点']); continue; }
    const cal = calibrate(detail, cfg);
    if (!cal) { stats.push([detail.key, '锚点不足，无法标定']); continue; }

    const rows = [];
    let noItem = 0;
    let imgOk = 0, imgFail = 0;
    for (const mk of marks) {
      const px = Number(mk.x), py = Number(mk.y);
      if (!Number.isFinite(px) || !Number.isFinite(py)) continue;
      let ids = [];
      try {
        const raw = JSON.parse(mk.item_ids_json || '[]');
        if (Array.isArray(raw)) ids = raw.map(String).filter(Boolean);
      } catch {}
      if (!ids.length && mk.item_id) ids = [String(mk.item_id)];
      if (!ids.length) noItem++;
      // 每个刷新点的实拍图（站点 infoImg），下载到 data/doll-spawn-images/，信息卡显示
      const images = imageFiles(mk);
      for (const f of images) {
        const st = await download(`${BASE}/uploads/infoImg/${f}`, path.join(IMG_DIR, f));
        if (st === 'fail') imgFail++; else if (st === 'ok') imgOk++;
      }
      rows.push({
        x: +applyX(cal.fx, px, py).toFixed(2),
        z: +applyX(cal.fz, px, py).toFixed(2),
        // 不写 y：网站的 `y` 是像素纵坐标（工厂最大 1100+），当世界高度用会让标记飞到天上。
        // 楼层只留 floor_key（层号），高度交给渲染层按 x/z 的层高区间推（和钥匙刷新点一致）。
        floor: String(mk.floor_key == null ? '' : mk.floor_key),
        items: ids.map((it) => ({ id: it, name: itemName.get(it) || it })),
        images,
        desc: descOf(mk),
      });
    }
    if (!rows.length) continue;
    rows.sort((a, b) => a.z - b.z || a.x - b.x);
    maps[detail.key] = rows;
    stats.push([detail.key, `${rows.length} 点 / ${new Set(rows.flatMap((r) => r.items.map((i) => i.id))).size} 种玩偶`
      + (noItem ? `（${noItem} 点没标物品）` : '')
      + (imgOk || imgFail ? ` · 图 +${imgOk}${imgFail ? ` 失败 ${imgFail}` : ''}` : '')]);
  }

  console.log('[doll-spawns] eftarkov 玩偶刷新点');
  for (const [k, s] of stats) console.log(`  ${String(k).padEnd(18)} ${s}`);
  if (REPORT_ONLY) return;

  const total = Object.values(maps).reduce((n, r) => n + r.length, 0);
  const out = {
    _note: '玩偶刷新点：eftarkov 地图页分类「物品刷新点 - 塔科夫玩偶」的实标点（2026-12-10 起）。'
      + '每个点 item_ids 相同——站点描述写明"所有刷新点刷的都是同一批玩偶"，所以图例只一行。'
      + '坐标由像素按钥匙锚点仿射换算成世界坐标。旧的 economy-dump × lootLoose 推算数据已废弃。',
    _source: BASE + '/map/<mapId> → <script id="map-config"> markers[category_path=物品刷新点 - 塔科夫玩偶]',
    _fetchedAt: new Date().toISOString(),
    maps,
  };
  fs.writeFileSync(OUT, JSON.stringify(out, null, 1) + '\n');
  console.log(`\n[out] ${OUT}`);
  console.log(`[out] ${Object.keys(maps).length} 张图 / ${total} 点 · ${(fs.statSync(OUT).size / 1024).toFixed(1)} KB`);
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
