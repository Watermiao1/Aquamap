#!/usr/bin/env node
/**
 * 上游地图数据新鲜度检查。
 * tarkov.dev 已停用 GraphQL，地图检查改用 JSON API。
 * 用法：node tools/check-upstream.js [--gameMode=regular|pve|pvp-season]
 */
const fs = require('fs');
const path = require('path');
const REPO = path.join(__dirname, '..');
const BASE = 'https://json.tarkov.dev';
const UPSTREAM = { regular: 'regular', pve: 'pve', season: 'pvp-season', pvps: 'pvp-season' };
function countMap(m) {
  const n = (key) => Array.isArray(m[key]) ? m[key].length : 0;
  return { extracts: n('extracts'), transits: n('transits'), bosses: n('bosses'), locks: n('locks'), switches: n('switches'), hazards: n('hazards'), lootContainers: n('lootContainers'), lootLoose: n('lootLoose'), spawns: n('spawns'), stationaryWeapons: n('stationaryWeapons') };
}
async function getMaps(mode) {
  const url = `${BASE}/${UPSTREAM[mode] || mode}/maps`;
  const rsp = await fetch(url);
  if (!rsp.ok) throw new Error(`${url} -> HTTP ${rsp.status}`);
  const json = await rsp.json();
  return Object.values(json?.data?.maps || json?.maps || {});
}
(async () => {
  const arg = process.argv.find((a) => a.startsWith('--gameMode='));
  const gameMode = arg ? arg.split('=')[1] : 'pve';
  const maps = await getMaps(gameMode);
  const local = JSON.parse(fs.readFileSync(path.join(REPO, 'data', 'maps-dump.json'), 'utf8'));
  const localByKey = new Map((local.maps || []).map((m) => [m.detail.normalizedName || m.detail.key, m.detail]));
  let overlay = { maps: {} };
  const overlayPath = path.join(REPO, 'data', 'manual-extracts.json');
  if (fs.existsSync(overlayPath)) {
    try { overlay = JSON.parse(fs.readFileSync(overlayPath, 'utf8')); } catch (e) { console.warn('[warn] manual-extracts.json 解析失败:', e.message); }
  }
  const manualCount = (id, field) => {
    const list = overlay.maps && overlay.maps[id] && overlay.maps[id][field];
    return Array.isArray(list) ? list.length : 0;
  };
  const report = [];
  console.log(`[upstream] ${gameMode} JSON API 地图 ${maps.length} 张`);
  for (const m of maps) {
    const key = m.normalizedName;
    const up = countMap(m);
    const lm = localByKey.get(key);
    const localCounts = lm ? countMap(lm) : null;
    // JSON API 与 kaedeori 快照对 lootLoose / bosses 等字段的聚合口径不同，不把计数差异当作可直接覆盖的结论。
    const diff = [];
    report.push({ key, name: m.name, upstream: { counts: up }, local: lm ? { counts: localCounts } : null, diff });
    console.log(`\n[map] ${m.name} (${key})`);
    console.log('  上游:', Object.entries(up).map(([k, v]) => `${k}=${v}`).join(' '));
    console.log('  本地:', localCounts ? Object.entries(localCounts).map(([k, v]) => `${k}=${v}`).join(' ') : '缺失');
    console.log(localCounts ? '  ℹ 两个公开源的统计口径不同，计数仅作更新提示' : '  ⚠ 本地没有同名地图');
    if (lm) {
      const manual = Object.fromEntries(['extracts', 'transits', 'locks', 'switches'].map((k) => [k, manualCount(lm.id, k)]).filter(([, v]) => v));
      if (Object.keys(manual).length) console.log('  ＋人工补录:', Object.entries(manual).map(([k, v]) => `${k}=${v}`).join(' '));
    }
  }
  fs.mkdirSync(path.join(REPO, 'build'), { recursive: true });
  fs.writeFileSync(path.join(REPO, 'build', 'upstream-report.json'), JSON.stringify({ checkedAt: new Date().toISOString(), gameMode, source: `${BASE}/${UPSTREAM[gameMode] || gameMode}/maps`, report }, null, 2));
  console.log('\n[report] build/upstream-report.json 已保存');
  console.log('[svg] JSON API 不提供 svgPath，底图请用 npm run fetch:data -- --auto 后再检查 git diff。');
})().catch((e) => { console.error('[fatal]', e.message || e); process.exit(1); });
