'use strict';

/**
 * 地图数据加载与查询
 * data/maps-dump.json 结构: { maps: [ { id, name, detail } ] }
 * detail 含: key, name, transform, coordinateRotation, bounds, svgPath, svgLayer,
 *            layers(楼层), extracts, transits, bosses, spawns, btrStops,
 *            locks, switches, hazards, lootContainers, lootLoose, stationaryWeapons, labels
 *
 * 底图有两种：早期图的 svgPath（矢量）与实验室/迷宫/破冰船的 tilePath（原站卫星图瓦片）。
 * 后者需要 data/tiles 下真的下过瓦片才算可用，见 src/tiles.js。
 *
 * 上游缺漏的点位补在 data/manual-extracts.json，加载时由 applyOverlay 合并（见下）。
 */
const fs = require('fs');
const path = require('path');
const { localTileDirs } = require('./tiles');
const { applyExtractConditions } = require('./extract-conditions');
const { RAIDCODE_TO_MAPKEY, RAIDCODE_TO_MAPID, EVENT_RAIDCODE_RE } = require('./constants');

const OVERLAY_FILE = 'manual-extracts.json';
// 上游撤离点位置/轮廓的覆盖（用户实测坐标），见 extract-overrides.json
const EXTRACT_OVERRIDES_FILE = 'extract-overrides.json';
// 用户实测补录的轮机舱钥匙卡（地图内图标），见 manual-key-points.json
const MANUAL_KEY_POINTS_FILE = 'manual-key-points.json';
// 钥匙锁图标坐标覆盖（用户实测），见 lock-overrides.json
const LOCK_OVERRIDES_FILE = 'lock-overrides.json';
// 上游地图数据串图/挂错点的纠正层（如中心区混进森林的 UN路障 / Scav地堡）
const EXTRACT_FIXES_FILE = 'extract-fixes.json';
// 撤离点"谁能走"以 eftarkov 网站为准（用户 2026-12-10），见 tools/fetch-extract-sides.js
const EXTRACT_SIDES_FILE = 'extract-site-sides.json';
// 同名点位的判重半径（米）：撤离点/转移点这些点位尺度都在百米级，
// 超过这个距离的同名条目当作真的两个点，别误删。
const OVERLAY_DUP_RADIUS = 150;

/** 两个点位是不是同一个地方（没坐标就只按名字算）。 */
function samePlace(a, b) {
  if (!a || !b) return true;
  const ax = Number(a.x), az = Number(a.z != null ? a.z : a.y);
  const bx = Number(b.x), bz = Number(b.z != null ? b.z : b.y);
  if (![ax, az, bx, bz].every(Number.isFinite)) return true;
  return Math.hypot(ax - bx, az - bz) <= OVERLAY_DUP_RADIUS;
}

/**
 * 判重命中时，把人工补录里**上游缺的**字段补过去。
 *
 * 典型：灯塔「通往军事基地的载具撤离点」——上游后来补上了这个点，但只给了
 * `position`（连 `outline` 都没有），而人工补录那份是画好的 4 点多边形。
 * 直接删人工条目会连区域形状一起丢；两条都留就是地图上同一个点画两遍
 * （用户 2026-11-17："通往军事基地的路重复了"）。所以：合并成一条，缺什么补什么。
 */
const OVERLAY_FILL_FIELDS = ['outline', 'top', 'bottom', 'enName'];
function fillMissingFields(dst, src) {
  if (!dst || !src) return false;
  let filled = false;
  for (const k of OVERLAY_FILL_FIELDS) {
    if (dst[k] != null && dst[k] !== '') continue;   // 上游有就别覆盖
    if (src[k] == null || src[k] === '') continue;
    dst[k] = src[k];
    filled = true;
  }
  return filled;
}
// 每日在线刷新的 Boss 点位覆盖层（tools/update-bosses.js --out 写出来）
const BOSS_LIVE_FILE = 'bosses-live.json';
// BOSS 精确刷新点（含坐标，来自 eftarkov.com，2026-11-29）
const BOSS_POINTS_FILE = 'boss-points.json';
// BOSS 刷新**范围**（面状多边形，来自 eftarkov 的 area 标记，2026-12-08）
const BOSS_AREAS_FILE = 'boss-areas.json';
// 楼层映射（只有对不上编号的图才需要，见 applyBossAreas）
const BOSS_AREA_FLOORS_FILE = 'boss-area-floors.json';
// 个别范围的人工平移（用户实测某片偏了 N 米），见 boss-area-offsets.json
const BOSS_AREA_OFFSETS_FILE = 'boss-area-offsets.json';
// Boss 归属错误的人工纠正层（上游把 boss 挂错图时用，必须排在 BOSS_LIVE_FILE 之后）
const BOSS_FIXES_FILE = 'boss-fixes.json';
// 楼层高度纠正层（上游个别 2nd Floor 的高度区间写到了地面层）
const FLOOR_FIXES_FILE = 'floor-fixes.json';
// 地图地名覆盖层：以 eftarkov 地图页的「地图标注」为准（用户 2026-12-17），见 tools/fetch-eftarkov-labels.js
const LABEL_OVERRIDES_FILE = 'labels-eftarkov.json';

let DATA = null; // { maps, byId, byKey, tileDirs: Map<detailId, {...}>, manual: {applied, maps} }
// BOSS 刷新范围统计（声明在这里，load() 里赋值；放到函数后面会踩 TDZ）
let _bossAreaStat = { maps: 0, areas: 0 };

/**
 * 合并人工补录点位（data/manual-extracts.json）。
 *
 * 为什么要有这个：上游（kaedeori 站台，与 tarkov.dev 同源）的地图数据本身有缺漏，
 * 典型如灯塔缺「通往军事基地的路（载具撤离点）」等 5 条撤离点（游戏内实际存在）。
 * maps-dump.json 是抓取脚本的产物、会被 `npm run fetch:data` 整体覆盖，所以补录
 * 一律放 overlay 文件，在这里合并进 detail，抓取多少次都不会丢。
 *
 * 合并规则：按 detail[id] 分图，键名即 detail 里的数组字段（extracts/transits/...）；
 * 同 id 已存在（上游后来自己补上了）则跳过，避免重复。
 *
 * 踩过的坑：上游补齐那 5 条时用的是**它自己的 id**，不是补录文件里的 id，所以只按 id
 * 判重根本拦不住 —— 灯塔一度变成 18 条撤离点、其中 5 条重名（「南部大路」两份之类）。
 * 因此再加一条判重：同名字段 + 坐标距离在 OVERLAY_DUP_RADIUS 内，就算同一个点。
 *
 * @returns {{applied: number, maps: string[], skipped: number}}
 */
function applyOverlay(maps, dataRoot, file = OVERLAY_FILE) {
  const stat = { applied: 0, skipped: 0, maps: [] };
  const p = path.isAbsolute(file) ? file : path.join(dataRoot, file);
  if (!fs.existsSync(p)) return stat;
  let ov;
  try {
    ov = JSON.parse(fs.readFileSync(p, 'utf-8'));
  } catch (e) {
    console.error('[maps-data] manual-extracts.json 解析失败，已忽略:', e.message);
    return stat;
  }
  const ovMaps = (ov && ov.maps) || {};
  for (const m of maps) {
    const detail = m.detail;
    if (!detail) continue;
    const entry = ovMaps[detail.id] || ovMaps[m.id];
    if (!entry) continue;
    for (const [key, list] of Object.entries(entry)) {
      if (key.startsWith('_') || !Array.isArray(list)) continue;
      if (!Array.isArray(detail[key])) detail[key] = [];
      const ids = new Set(detail[key].map((x) => x && x.id).filter(Boolean));
      // 同名点位的位置集合：上游补齐时 id 不同但名字一样，靠它拦住重复
      const byName = new Map();
      for (const it of detail[key]) {
        if (!it || !it.name) continue;
        if (!byName.has(it.name)) byName.set(it.name, []);
        byName.get(it.name).push(it.position);
      }
      for (const item of list) {
        if (item && item.id && ids.has(item.id)) { stat.skipped++; continue; }
        if (item && item.name && byName.has(item.name)
          && byName.get(item.name).some((pos) => samePlace(pos, item.position))) {
          // 上游已经有这个点了（同名 + 150m 内）：**不再加一条**，否则地图上画两遍。
          // 但上游那份可能缺字段（实测只有 position、没有 outline），用人工的补上。
          const existing = detail[key].find((x) => x && x.name === item.name
            && samePlace(x.position, item.position));
          if (existing && fillMissingFields(existing, item)) stat.filled = (stat.filled || 0) + 1;
          stat.skipped++;
          continue;
        }
        detail[key].push(item);
        if (item && item.id) ids.add(item.id);
        if (item && item.name) {
          if (!byName.has(item.name)) byName.set(item.name, []);
          byName.get(item.name).push(item.position);
        }
        stat.applied++;
      }
    }
    if (!stat.maps.includes(detail.id)) stat.maps.push(detail.id);
  }
  return stat;
}

/**
 * 撤离点纠正层（data/extract-fixes.json）。
 *
 * 上游偶尔把别的图的撤离点串进来：中心区（Ground Zero）的 extracts 里就同时出现了
 * 森林的「UN路障」和「Scav地堡」，坐标和森林那两条几乎完全一样（Scav地堡连 y 都一样），
 * eftarkov 的中心区页面也没有这两个点。maps-dump.json 会被 fetch:data 覆盖，所以
 * 删除类纠正不能直接改 dump，只能放在这里按地图删。
 *
 * 三种纠正：
 *   removeExtracts  按名字删（串图 / 游戏里已移除）
 *   setFaction      按名字改阵营（上游把"双方通用"标成了单边）
 *   （都按地图 id 定位，dump 被 fetch 覆盖后仍然生效）
 *
 * 格式：{ maps: { <mapId|mapKey>: {
 *   removeExtracts: ['名字', ...],
 *   setFaction: [{ name, faction?, to }],   // faction 可选：同名多条时用来限定哪一条
 * } } }
 * @returns {{removed: number, patched: number, maps: string[]}}
 */
function applyExtractFixes(maps, dataRoot, file = EXTRACT_FIXES_FILE) {
  const stat = { removed: 0, patched: 0, maps: [] };
  const p = path.isAbsolute(file) ? file : path.join(dataRoot, file);
  if (!fs.existsSync(p)) return stat;
  let ov;
  try {
    ov = JSON.parse(fs.readFileSync(p, 'utf-8'));
  } catch (e) {
    console.error('[maps-data] extract-fixes.json 解析失败，已忽略:', e.message);
    return stat;
  }
  const ovMaps = (ov && ov.maps) || {};
  // 同一张图可能既删又改，别把图名记两遍（stat.maps 是给人看/给日志用的）
  const touchedIds = new Set();
  const touch = (detail) => {
    if (touchedIds.has(detail.id)) return;
    touchedIds.add(detail.id);
    stat.maps.push(detail.name || detail.id);
  };
  for (const m of maps) {
    const detail = m.detail;
    if (!detail) continue;
    const entry = ovMaps[detail.id] || ovMaps[m.id] || ovMaps[detail.key];
    if (!entry) continue;
    let list = Array.isArray(detail.extracts) ? detail.extracts : [];

    // ① 删除：上游串图 / 游戏里已经移除的点
    if (Array.isArray(entry.removeExtracts) && entry.removeExtracts.length) {
      const drop = new Set(entry.removeExtracts.map((x) => String(x)));
      const kept = list.filter((e) => !e || !drop.has(String(e.name)));
      const n = list.length - kept.length;
      if (n > 0) {
        detail.extracts = list = kept;
        stat.removed += n;
        touch(detail);
      }
    }

    // ② 改阵营：上游把"双方通用"标成了单边（海关拖车停车场，2026-12-08）
    if (Array.isArray(entry.setFaction)) {
      for (const rule of entry.setFaction) {
        const name = String((rule && rule.name) || '');
        const to = String((rule && (rule.to || rule.toFaction)) || '').toLowerCase();
        if (!name || !to) continue;
        const from = String((rule && rule.faction) || '').toLowerCase();
        for (const e of list) {
          if (!e || String(e.name) !== name) continue;
          if (from && String(e.faction || '').toLowerCase() !== from) continue;
          if (String(e.faction || '').toLowerCase() === to) continue;
          e.faction = to;
          stat.patched += 1;
          touch(detail);
        }
      }
    }
  }
  return stat;
}

/**
 * 撤离点阵营以 eftarkov 网站为准（data/extract-site-sides.json）。
 *
 * 上游 maps-dump 的 `faction` 和网站对不上：中心区 Tartowers销售办公室、立交桥 走私者隧道、
 * 海关 ZB-1011 这类，上游写 pmc，网站却列在 SCAV 栏里（也就是 Scav 能单独走）。
 * 用户 2026-12-10 定口径：「scav撤离点数量听它的」。
 *
 * 这里**不改 faction**（ dumps 每天刷新，改了也白改；上游字段还有别的消费者），
 * 只给每条命中的 extract 加 `siteSides = { pmc, scav }`，渲染层优先读它。
 * 网站没收录的点不写，渲染层退回上游 faction，不会凭空丢点。
 *
 * @returns {{applied: number, maps: string[]}}
 */
function applyExtractSides(maps, dataRoot, file = EXTRACT_SIDES_FILE) {
  const stat = { applied: 0, maps: [] };
  const p = path.isAbsolute(file) ? file : path.join(dataRoot, file);
  if (!fs.existsSync(p)) return stat;
  let ov;
  try {
    ov = JSON.parse(fs.readFileSync(p, 'utf-8'));
  } catch (e) {
    console.error('[maps-data] extract-site-sides.json 解析失败，已忽略:', e.message);
    return stat;
  }
  const byMap = (ov && ov.maps) || {};
  for (const m of maps) {
    const detail = m && m.detail;
    if (!detail) continue;
    const entry = byMap[detail.key] || byMap[detail.id] || byMap[m.id];
    if (!entry || !entry.byName) continue;
    let n = 0;
    for (const e of detail.extracts || []) {
      if (!e || !e.name) continue;
      const sides = entry.byName[e.name];
      if (!sides) continue;
      e.siteSides = { pmc: sides.pmc === true, scav: sides.scav === true };
      n++;
    }
    if (n) {
      stat.applied += n;
      stat.maps.push(detail.name || detail.id);
    }
  }
  return stat;
}

/**
 * 地图地名覆盖层（data/labels-eftarkov.json，tools/fetch-eftarkov-labels.js 生成）。
 *
 * 用户 2026-12-17：「让地图内的地名改正为 eftarkov 地图上的地名」——
 * 整张图的地名（detail.labels）换成 eftarkov 地图页「地图标注」分类那批：
 * 文字用它的 title，坐标是它底图像素经标定换算的世界坐标，上层标注带 layer + bottom/top。
 * 文件里没有的图（迷宫、码头、破冰船）保留上游原地名不动。
 *
 * @returns {{maps: number, labels: number}}
 */
function applyLabelOverrides(maps, dataRoot, file = LABEL_OVERRIDES_FILE) {
  const stat = { maps: 0, labels: 0 };
  const p = path.isAbsolute(file) ? file : path.join(dataRoot, file);
  if (!fs.existsSync(p)) return stat;
  let ov;
  try {
    ov = JSON.parse(fs.readFileSync(p, 'utf-8'));
  } catch (e) {
    console.error('[maps-data] labels-eftarkov.json 解析失败，已忽略:', e.message);
    return stat;
  }
  const byMap = (ov && ov.maps) || {};
  for (const m of maps) {
    const detail = m && m.detail;
    if (!detail) continue;
    const entry = byMap[detail.key] || byMap[detail.id] || byMap[m.id];
    if (!entry || !Array.isArray(entry.labels) || !entry.labels.length) continue;
    // 复制一份再挂上去：避免多张图/多次 load 共用同一个数组引用被下游改坏
    detail.labels = entry.labels.map((lb) => ({ ...lb, position: Array.isArray(lb.position) ? [...lb.position] : lb.position }));
    stat.maps += 1;
    stat.labels += detail.labels.length;
  }
  return stat;
}

let _labelStat = { maps: 0, labels: 0 };
function labelStats() { return _labelStat; }

/**
 * 活动变体图（万圣节「疫区」版）：id 形如 halloween-factory / halloween-laboratory，
 * 和主图**共用同一个 detail.key**（工厂疫区 key 也是 factory，实验室疫区 key 也是 the-lab），
 * 而 maps-dump.json 里它们排在最前面。
 *
 * 踩过的坑：byKey 原来"先到先得"，于是 getByKey('factory') 拿到的是工厂疫区、
 * getByKey('the-lab') 拿到的是实验室疫区 —— 日志一进普通工厂/实验室就切到疫区图
 * （底图一样，但任务/撤离点/钥匙全是活动版的，用户看到的就是"普通工厂被识别成疫情工厂"）。
 *
 * 规则：主图优先占 key，变体只保留自己的 id（byId 仍可精确访问，界面下拉框里也还在）。
 */
function isVariantMap(detail) {
  return /^halloween-/.test(String((detail && detail.id) || ''));
}

/**
 * 楼层高度纠正层（data/floor-fixes.json）。
 *
 * 两种写法：
 *   { "<mapId|mapKey>": { "<bounds 里的区域名>": { "height": [min, max] } } }
 *     —— 有区域矩形的地图（废弃工厂），按矩形名逐块改；
 *   { "<mapId|mapKey>": { "<层名>": { "height": [min, max] } } }
 *     —— **只有高度、没有 bounds** 的层（工厂主线：2nd Floor / 3rd Floor 的 extents
 *        只有 height），按层名改整层。没有这个分支时工厂的层高根本改不了 ——
 *        上游写 2nd Floor = [3,6]，玩家站在 6.05 的二楼夹层就被判成三楼
 *        （用户 2026-12-10 实测：6.05 = 二层、7.87 = 2.5 层、9.58 = 三层）。
 *
 * 只改 extents[].height，不动区域矩形；maps-dump 被重新抓取也不会丢。
 */
function applyFloorFixes(maps, dataRoot, file = FLOOR_FIXES_FILE) {
  const stat = { fixed: 0, maps: [] };
  const p = path.isAbsolute(file) ? file : path.join(dataRoot, file);
  if (!fs.existsSync(p)) return stat;
  let ov;
  try { ov = JSON.parse(fs.readFileSync(p, 'utf-8')); } catch (e) {
    console.error('[maps-data] floor-fixes.json 解析失败，已忽略:', e.message);
    return stat;
  }
  const byMap = (ov && ov.maps) || ov || {};
  for (const m of maps) {
    const detail = m.detail;
    if (!detail) continue;
    const entry = byMap[detail.id] || byMap[m.id] || byMap[detail.key];
    if (!entry) continue;
    const note = () => { if (!stat.maps.includes(detail.name || detail.id)) stat.maps.push(detail.name || detail.id); };
    for (const layer of detail.layers || []) {
      // 整层改：只在「这层没有任何区域矩形」时走，免得和按矩形名的写法打架
      const extents = layer.extents || [];
      const noBounds = extents.every((e) => !e || !e.bounds || !e.bounds.length);
      const layerFix = noBounds ? (entry[layer.name] || entry[layer.svgLayer]) : null;
      if (layerFix && Array.isArray(layerFix.height) && layerFix.height.length >= 2) {
        for (const ext of extents) {
          if (!ext) continue;
          ext.height = [Number(layerFix.height[0]), Number(layerFix.height[1])];
          stat.fixed += 1;
        }
        note();
        continue;
      }
      for (const ext of extents) {
        for (const rect of (ext && ext.bounds) || []) {
          const name = Array.isArray(rect) && rect[2];
          const fix = name && entry[name];
          if (!fix || !Array.isArray(fix.height) || fix.height.length < 2) continue;
          ext.height = [Number(fix.height[0]), Number(fix.height[1])];
          stat.fixed += 1;
          note();
        }
      }
    }
  }
  return stat;
}

/**
 * 上游 dump 的硬伤修正（这类没有独立修正文件，直接写在这里）。
 *
 * 破冰船（用户 2026-11-26）：transform 的 Y 缩放上游写成 3.5，实际应该是 2 ——
 * 用出生点范围反推，i=2 时 py 正好铺满瓦片 0~256（-65~255），i=3.5 时溢出到 -182~378。
 * 不改的话玩家位置会偏出去（实测医务室坐标被画到船尾甲板上）。
 */
function applyMapFixes(maps) {
  const fixed = [];
  for (const m of maps || []) {
    const d = m && m.detail;
    if (!d || d.key !== 'icebreaker') continue;
    // 用三个实测点反推（2026-11-26）：
    //   船头     x=-0.07 z=83.44  -> 瓦片 (3,7) 底部弧形尖端，py≈256
    //   停机坪   x=124   z=-32.86 -> 瓦片 (3,2) 圆形平台，py≈72
    //   医务室   x=0.58  z=61.81  -> 瓦片 (3,6) 南侧小房间，py≈224
    // 解得 Z 方向 i=1.6、a=124.8；X 方向 (n=2, r=125) 在船体上验证正常。
    // **按 mapId 无条件覆盖**（2026-11-29 发现原条件失效）：上游现在给的是
    // [0.2, 0, 0.2, 0]，而原判断写死 `transform[2]===3.5 && transform[3]===91`，
    // 上游一改值这段就静默跳过 —— 破冰船的坐标一直是错的（用户 2026-11-27 报的标记偏移）。
    if (Array.isArray(d.transform) && d.transform.length >= 4
      && (d.id === '65cc8f81a9aac3e77d0cfd3e' || d.key === 'icebreaker')) {
      const want = [2, 125, 1.6, 124.8];
      if (d.transform[0] !== want[0] || d.transform[2] !== want[2] || d.transform[3] !== want[3]) {
        d.transform = want;
        fixed.push(`icebreaker.transform ${JSON.stringify(d.transform)} -> ${JSON.stringify(want)}`);
      }
    }
    // 楼层高度整体偏低 1.75 米（用户 2026-11-27 实测：医疗层地面 20.96，
    // 数据写 18.92~19.56 → 被误判成停机坪层 19.57~22.1，任务标记全错）。
    // 停机坪实测 22.64 反推偏移 +1.81，医疗层 +1.72，取 +1.75 整体平移。
    const ICEBREAKER_FLOOR_OFFSET = 1.75;
    let shifted = 0;
    for (const l of d.layers || []) {
      for (const ext of l.extents || []) {
        const h = ext && ext.height;
        if (!Array.isArray(h) || h.length < 2) continue;
        if (!Number.isFinite(h[0]) || !Number.isFinite(h[1])) continue;
        h[0] += ICEBREAKER_FLOOR_OFFSET;
        h[1] += ICEBREAKER_FLOOR_OFFSET;
        shifted++;
      }
    }
    if (shifted) fixed.push(`icebreaker.extents +1.75 (共 ${shifted} 层)`);
  }
  return fixed;
}

/**
 * 人工补录的轮机舱钥匙卡（和撤离点分开，避免污染 manualStats().applied）
 */
function applyManualKeyPoints(maps, dataRoot, file = MANUAL_KEY_POINTS_FILE) {
  const p = path.isAbsolute(file) ? file : path.join(dataRoot, file);
  if (!fs.existsSync(p)) return 0;
  let ov;
  try { ov = JSON.parse(fs.readFileSync(p, 'utf-8')); } catch (e) {
    console.error('[maps-data] manual-key-points.json 解析失败，已忽略:', e.message);
    return 0;
  }
  let n = 0;
  for (const m of maps || []) {
    const d = m && m.detail;
    const list = d && ov && ov.maps && ov.maps[d.key];
    if (!Array.isArray(list)) continue;
    d.manualKeyPoints = list;
    n += list.length;
  }
  return n;
}

/**
 * 钥匙锁图标坐标覆盖：按 mapKey + 钥匙名 + 原坐标命中，只改 x/z（y 决定楼层，保留）。
 */
function applyLockOverrides(maps, dataRoot, file = LOCK_OVERRIDES_FILE) {
  const p = path.isAbsolute(file) ? file : path.join(dataRoot, file);
  if (!fs.existsSync(p)) return 0;
  let ov;
  try { ov = JSON.parse(fs.readFileSync(p, 'utf-8')); } catch (e) {
    console.error('[maps-data] lock-overrides.json 解析失败，已忽略:', e.message);
    return 0;
  }
  let n = 0;
  for (const m of maps || []) {
    const d = m && m.detail;
    const byName = d && ov && ov.maps && ov.maps[d.key];
    if (!byName || !Array.isArray(d.locks)) continue;
    const kept = [];
    for (const l of d.locks) {
      const rules = byName[l && l.key && l.key.name];
      if (!Array.isArray(rules) || !l.position) { kept.push(l); continue; }
      let hit = null;
      for (const r of rules) {
        if (!r || !Array.isArray(r.old)) continue;
        if (Math.abs(l.position.x - r.old[0]) > 0.05 || Math.abs(l.position.z - r.old[1]) > 0.05) continue;
        hit = r;
        break;
      }
      if (!hit) { kept.push(l); continue; }
      if (!hit.hide) {
        l.position.x = hit.x;
        l.position.z = hit.z;
        if (hit.layer) l.layer = hit.layer;
        kept.push(l);
      }
      n++;
    }
    d.locks = kept;
  }
  return n;
}

/**
 * 撤离点坐标/轮廓覆盖：上游表里已有的点只能改字段，不能再 add 一条（否则画两遍）。
 * 按 mapKey + name 命中，只覆盖文件里写到的字段。
 */
function applyExtractOverrides(maps, dataRoot, file = EXTRACT_OVERRIDES_FILE) {
  const p = path.isAbsolute(file) ? file : path.join(dataRoot, file);
  if (!fs.existsSync(p)) return 0;
  let ov;
  try { ov = JSON.parse(fs.readFileSync(p, 'utf-8')); } catch (e) {
    console.error('[maps-data] extract-overrides.json 解析失败，已忽略:', e.message);
    return 0;
  }
  let n = 0;
  for (const m of maps || []) {
    const d = m && m.detail;
    if (!d) continue;
    const byName = ov[d.key];
    if (!byName) continue;
    for (const ex of d.extracts || []) {
      const fix = byName[ex && ex.name];
      if (!fix) continue;
      for (const [k, v] of Object.entries(fix)) {
        if (k.startsWith('_')) continue;
        ex[k] = v;
      }
      n++;
    }
  }
  return n;
}

function load(dumpPath, opts = {}) {
  const raw = JSON.parse(fs.readFileSync(dumpPath, 'utf-8'));
  const maps = raw.maps;
  const dataRoot = opts.dataRoot || path.dirname(dumpPath);
  const manual = applyOverlay(maps, dataRoot, opts.overlayPath || OVERLAY_FILE);
  // 上游 dump 的硬伤修正（transform 写错这种，没有独立修正文件）
  applyMapFixes(maps);
  // 先删掉上游串图的撤离点（中心区混进森林的 UN路障 / Scav地堡），再标条件
  const extractFixes = applyExtractFixes(maps, dataRoot);
  // 先删串图的点，再按 eftarkov 网站口径标"谁能走"（用户：scav撤离点数量听它的）
  const extractSides = applyExtractSides(maps, dataRoot);
  const floorFixes = applyFloorFixes(maps, dataRoot);
  // 撤离点条件（储备站 D-2 拉闸、绿信号弹开门这类）：人工核对表 + switches/transferItem 推导，
  // 和 manual-extracts 一样属于 overlay —— maps-dump 被 fetch:data 覆盖后这里会重新标注。
  const conditions = applyExtractConditions(maps, dataRoot);
  const extractOverrides = applyExtractOverrides(maps, dataRoot);
  const manualKeyPoints = applyManualKeyPoints(maps, dataRoot);
  const lockOverrides = applyLockOverrides(maps, dataRoot);
  // 地名覆盖层：以 eftarkov 地图页的「地图标注」为准（用户 2026-12-17）
  _labelStat = applyLabelOverrides(maps, dataRoot);
  // Boss 每日刷新点覆盖层（data/bosses-live.json）：没有文件就是空操作
  const bosses = applyBossOverlay(maps, dataRoot);
  // Boss 归属纠正层（data/boss-fixes.json）：必须在每日覆盖层之后，
  // 否则 update-bosses 一跑就把上游的错误数据重新灌回来
  const bossFixes = applyBossFixes(maps, dataRoot);
  // BOSS 精确点位（必须在 bossFixes 之后：修正层可能删掉某些 boss，点位表只管坐标）
  const bossPoints = applyBossPoints(maps, dataRoot);
  // BOSS 刷新范围（面状）：和点位互补 —— 有点位的图不一定有范围，有范围的图也不一定有点位
  const bossAreas = applyBossAreas(maps, dataRoot);
  const byId = new Map();
  const byKey = new Map();
  const tileDirs = new Map();
  // 两轮：先让所有主图抢 key，再让变体补空位（否则变体排前面就赢）
  for (const pass of [0, 1]) {
    for (const m of maps) {
      const detail = m.detail;
      if (!detail) continue;
      if ((pass === 0) === isVariantMap(detail)) continue; // pass 0 只走主图，pass 1 只走变体
      byId.set(detail.id || m.id, detail);
      if (detail.key && !byKey.has(detail.key)) byKey.set(detail.key, detail);
      if (!byKey.has(m.id)) byKey.set(m.id, detail);
      // 本地瓦片只扫一次盘（listMaps 每次切图都会被调用，不能每次都 stat）
      const td = localTileDirs(dataRoot, detail);
      if (td) tileDirs.set(detail.id || m.id, td);
    }
  }
  DATA = {
    maps, byId, byKey, tileDirs, manual, extractFixes, extractSides, floorFixes, conditions, bosses, bossFixes,
    // 保留外壳引用（不额外占内存：maps 就是 raw.maps，同一批对象，只是多一个指针）。
    // main.js 的 mergedDump() 要给渲染层发 app://data/maps-dump.json，以前它又
    // readFileSync + JSON.parse 了一遍这 5.95MB，启动时白冻 150~300ms。
    raw,
    // 顺手把 fetchedAt 带出来：main.js 以前在 load() 之后又 readFileSync+JSON.parse
    // 一遍 6.2MB 的 maps-dump 只为取这一个字段（启动时白白多冻两三百毫秒）。
    fetchedAt: (raw && raw.fetchedAt) || null,
  };
  return DATA;
}

function get() {
  if (!DATA) throw new Error('maps data not loaded');
  return DATA;
}

function getById(id) {
  return DATA.byId.get(id) || null;
}

function getByKey(key) {
  return DATA.byKey.get(key) || null;
}

/**
 * 和主图共用同一个 key 的**活动变体图**（工厂疫区 / 实验室疫区）。
 * byKey 里查不到它们（那个位置留给主图了），只能反查。
 * @param {string} key 主图的 detail.key（factory / the-lab）
 * @returns {object|null}
 */
function getVariantByKey(key) {
  if (!DATA || !key) return null;
  for (const m of DATA.maps) {
    const d = m.detail;
    if (d && isVariantMap(d) && d.key === key) return d;
  }
  return null;
}

/**
 * raidCode → 地图 detail。**日志识图唯一入口**，别再自己查 RAIDCODE_TO_MAPKEY。
 *
 * 主图走 key，活动图走 id：
 *   工厂疫区 = raidCode `factory_event`，key 也是 `factory`，和普通工厂撞在一起。
 *   只查 key 的结果是"人在疫区里，软件给你开普通工厂"（用户反馈的原话就是"识别不到疫区地图"）。
 *
 * 顺序：① 显式 id（RAIDCODE_TO_MAPID）→ ② 活动图按 `<base>_event` 反推同 key 的变体图
 * → ③ 主图 key。第 ② 步是为了上游以后再加别的活动图时不用改代码。
 *
 * @param {string} raidCode 日志里的 raidCode（如 factory4_day / factory_event）
 * @returns {object|null}
 */
function getByRaidCode(raidCode) {
  if (!DATA || !raidCode) return null;
  const code = String(raidCode);
  const explicitId = RAIDCODE_TO_MAPID[code];
  if (explicitId) {
    const d = DATA.byId.get(explicitId);
    // 万圣节活动结束（2026-11-25）：显式映射指向的是疫区变体图时不再返回它，
    // 退回同 key 的主图（活动版 Boss也随之不出现）。
    if (d && !isVariantMap(d)) return d;
    // 数据里没这张变体图 / 是活动图：继续往下走，退回主图
  }
  let key = RAIDCODE_TO_MAPKEY[code];
  if (!key) {
    // 大小写兜底（用户 2026-11-26）：日志里的 raidCode 可能和表里大小写不一致
    // （破冰船实际是 Icebreaker，表里写的是小写），精确匹配不上时再忽略大小写找一遍。
    const lower = code.toLowerCase();
    for (const k of Object.keys(RAIDCODE_TO_MAPKEY)) {
      if (k.toLowerCase() === lower) { key = RAIDCODE_TO_MAPKEY[k]; break; }
    }
  }
  if (!key) return null;
  // 万圣节活动结束（用户 2026-11-25）：_event 码不再切到疫区变体图，
  // 一律退回同 key 的主图。活动版 Boss（工厂疫区的活动版 Tagilla）随之不再出现。
  // getVariantByKey 保留给历史数据/其它调用，但识图这条主路径不再走它。
  return getByKey(key);
}

function findByName(name) {
  const n = String(name || '').toLowerCase();
  for (const m of DATA.maps) {
    const d = m.detail;
    if (!d) continue;
    if (d.name && d.name.toLowerCase() === n) return d;
    if (d.normalizedName && d.normalizedName === n) return d;
    if (d.key && d.key === n) return d;
  }
  return null;
}

/** 列出全部地图（用于下拉选择 / 小地图列表） */
function listMaps() {
  return DATA.maps
    .map((m) => m.detail)
    .filter(Boolean)
    // 万圣节活动结束（用户 2026-11-25）：疫区图（工厂疫区 / 实验室疫区）不再出现在
    // 下拉框 / 小地图列表里。识图兜底仍留着（老会话万一写 factory_event 不至于崩），
    // 但玩家不该再看到这两张活动图，也不该看到挂在工厂疫区图上的活动版 Tagilla。
    .filter((d) => !isVariantMap(d))
    .map((d) => {
      const tiles = DATA.tileDirs.get(d.id) || null;
      return {
        id: d.id,
        key: d.key,
        name: d.name,
        hasSvg: Boolean(d.svgPath && d.svgLayer),
        // 瓦片底图：远端 tilePath -> 本地 data/tiles 目录（渲染层直接拿去拼 app:// 地址）
        tiles,
        hasBasemap: Boolean((d.svgPath && d.svgLayer) || tiles),
      };
    });
}

/**
 * 人工补录点位（overlay）合并统计：{ applied, skipped, maps }
 * 启动时打日志用，也方便验收脚本断言。
 */
function manualStats() {
  return DATA ? DATA.manual : null;
}

/** 撤离点串图纠正统计：{ removed, maps } */
function extractFixStats() {
  return DATA ? DATA.extractFixes : null;
}

/** 楼层高度纠正统计：{ fixed, maps } */
function floorFixStats() {
  return DATA ? DATA.floorFixes : null;
}

/** 撤离点条件标注统计：{ applied, maps, tableMissing } */
function conditionsStats() {
  return DATA ? DATA.conditions : null;
}

/**
 * 合并「每日在线刷新的 Boss 点位」（data/bosses-live.json）。
 *
 * 为什么要单独一层：Boss 的刷新点和概率随版本调整，但 maps-dump.json 是整套抓取
 * 的产物（含底图/物资/撤离点），每天重抓成本太高、也容易带进无关变化。所以只把
 * detail.bosses / detail.spawns 两个字段摘出来单独更新，其余保持发布时的快照。
 *
 * 覆盖层格式（tools/update-bosses.js --out 生成）：
 *   { fetchedAt, version, gameMode, source, maps: { <mapId>: { bosses: [...], spawns: [...] } } }
 * 只覆盖文件里出现的图；缺失/损坏就整层跳过，永远退回内置数据。
 *
 * @returns {{applied: number, maps: string[], fetchedAt: string|null}}
 */
function applyBossOverlay(maps, dataRoot, file = BOSS_LIVE_FILE) {
  const stat = { applied: 0, maps: [], fetchedAt: null };
  const p = path.isAbsolute(file) ? file : path.join(dataRoot, file);
  if (!fs.existsSync(p)) return stat;
  let ov;
  try {
    ov = JSON.parse(fs.readFileSync(p, 'utf-8'));
  } catch (e) {
    console.error('[maps-data] bosses-live.json 解析失败，已忽略:', e.message);
    return stat;
  }
  const byId = (ov && ov.maps) || {};
  stat.fetchedAt = (ov && ov.fetchedAt) || null;
  for (const m of maps) {
    if (!m.detail) continue;
    const entry = byId[m.id] || byId[m.detail.id];
    if (!entry) continue;
    if (Array.isArray(entry.bosses)) m.detail.bosses = entry.bosses;
    if (Array.isArray(entry.spawns)) m.detail.spawns = entry.spawns;
    stat.applied++;
    stat.maps.push(m.name);
  }
  return stat;
}

/** Boss 条目的归一化标识：优先 normalizedName，退回 id */
function bossKey(b) {
  const o = (b && (b.boss || b)) || {};
  return String(o.normalizedName || o.id || '').toLowerCase();
}

/**
 * 合并「Boss 归属纠正」（data/boss-fixes.json）。
 *
 * 为什么需要第三层：上游 kaedeori（与 tarkov.dev 同源）偶尔会把 boss 挂到错误的图上，
 * 典型如 Glukhar —— 上游写成「灯塔 Zone_Hellicopter 100%」，而 tarkov.dev 的灯塔页面
 * 里根本没有他，游戏内他一直在储备站。maps-dump.json 会被 fetch:data 覆盖，
 * bosses-live.json 每天被 update-bosses 覆盖，所以纠正只能放这个文件。
 *
 * **必须在 applyBossOverlay 之后调用**（每日覆盖层会整份替换 detail.bosses，
 * 先纠正后覆盖等于白改），src/maps-data.js 的 load() 与 main.js 的 mergedDump() 两处都要调。
 *
 * 格式：{ maps: { <mapKey|mapId>: { removeBosses: [normalizedName], addBosses: [<detail.bosses 条目>] } } }
 * - removeBosses 按 normalizedName/id 删；
 * - addBosses 里同 normalizedName 已存在则跳过（上游哪天自己修好了不会重复）；
 * - 文件缺失/损坏整层跳过，永远退回上游数据。
 *
 * @returns {{removed: number, added: number, maps: string[]}}
 */
/**
 * 挂上 BOSS 的**精确刷新点**（data/boss-points.json）。
 *
 * 上游 detail.bosses 只给 zone 名（spawnKey），界面拿 detail.spawns 里同名 zone 的
 * 中心点当坐标 —— 一个 zone 可能几十米宽，画出来就是"大概在那一片"。
 *
 * 这份数据 2026-12-08 起来自 takefu.cn（用户指定「boss 刷新位置都听这个网站」）：
 * 它直接给每个出生槽的**游戏世界坐标**，不用换算。旧版来自 eftarkov.com，坐标是像素经
 * transform+bounds 反算的，Reshala 有三点系统性偏 40~85 米。抓取见 tools/fetch-boss-points.js。
 *
 * 结构：{ maps: { <mapKey>: { points: [{ name, floor, x, z, alt, zone }] } } }
 * - name 是 boss.normalizedName（渲染层靠它配 detail.bosses 拿图标/概率）；
 * - zone 是游戏 bot zone 名，渲染层用「同 zone 只标一次文字」防止标签糊成一团。
 */
function applyBossPoints(maps, dataRoot) {
  const file = path.join(dataRoot, BOSS_POINTS_FILE);
  if (!fs.existsSync(file)) return { maps: 0, points: 0 };
  let j = null;
  try { j = JSON.parse(fs.readFileSync(file, 'utf-8')); } catch { return { maps: 0, points: 0 }; }
  const byKey = (j && j.maps) || {};
  let mapCount = 0, pointCount = 0;
  for (const m of maps || []) {
    const d = m && m.detail;
    if (!d) continue;
    const entry = byKey[d.key];
    if (!entry || !Array.isArray(entry.points) || !entry.points.length) continue;
    d.bossPoints = entry.points;
    mapCount++;
    pointCount += entry.points.length;
  }
  return { maps: mapCount, points: pointCount };
}

/**
 * 挂上 BOSS 的**刷新范围**（data/boss-areas.json，面状多边形）。
 *
 * 用户 2026-12-08：「boss生成范围听 eftarkov 的，这个最准确」「范围是个面状，
 * 做成淡灰色填充，虚线描边的面状就好」。数据是 eftarkov 地图页的 `marker_type=area`
 * 多边形，已经用每图仿射标定换成世界坐标（见 tools/fetch-boss-areas.js）。
 *
 * 和 bossPoints 是**互补**关系，不是替代：
 *   - eftarkov 只有 8 张图有 area（码头/工厂/实验室/中心区/迷宫没有）；
 *   - 同一张图里也不是每个 BOSS 都有 area（海关 Partisan 是游走型，没有范围）。
 * 渲染层按「这个 BOSS 有没有范围」决定画面还是画点，见 resolveBossSpawns。
 *
 * 结构：{ maps: { <mapKey>: { areas: [{ boss, floor, title, area, points: [{x,z}] }] } } }
 */
function applyBossAreas(maps, dataRoot) {
  const file = path.join(dataRoot, BOSS_AREAS_FILE);
  if (!fs.existsSync(file)) return { maps: 0, areas: 0 };
  let j = null;
  try { j = JSON.parse(fs.readFileSync(file, 'utf-8')); } catch { return { maps: 0, areas: 0 }; }
  const byKey = (j && j.maps) || {};
  // 楼层映射（可选）：只给「eftarkov 层号和我们的层名对不上」的图用（破冰船）。
  // 有映射就写进 area.layer，渲染层拿它**精确比层名**，不再靠序号猜。
  let floorMap = null;
  try {
    const f = path.join(dataRoot, BOSS_AREA_FLOORS_FILE);
    if (fs.existsSync(f)) floorMap = JSON.parse(fs.readFileSync(f, 'utf-8'));
  } catch (e) {
    console.error('[maps-data] boss-area-floors.json 解析失败，已忽略:', e.message);
  }
  // 人工平移（可选）：重新 fetch-boss-areas 也不会丢，改起来不用动代码
  let offsetMap = null;
  try {
    const f = path.join(dataRoot, BOSS_AREA_OFFSETS_FILE);
    if (fs.existsSync(f)) offsetMap = JSON.parse(fs.readFileSync(f, 'utf-8'));
  } catch (e) {
    console.error('[maps-data] boss-area-offsets.json 解析失败，已忽略:', e.message);
  }
  let mapCount = 0, areaCount = 0, mapped = 0, shifted = 0;
  for (const m of maps || []) {
    const d = m && m.detail;
    if (!d) continue;
    const entry = byKey[d.key];
    if (!entry || !Array.isArray(entry.areas) || !entry.areas.length) continue;
    const perMap = (floorMap && floorMap[d.key]) || null;
    const perMapOffset = (offsetMap && offsetMap[d.key]) || null;
    if (perMap) {
      for (const a of entry.areas) {
        if (!a) continue;
        const hit = perMap[String(a.floor)];
        if (hit) { a.layer = hit; mapped++; }
      }
    }
    // 人工平移：按 boss + floor_key 分组计数，支持 index 只挪其中一片
    if (perMapOffset) {
      const seen = new Map();
      for (const a of entry.areas) {
        if (!a) continue;
        const rule = perMapOffset[String(a.boss)];
        if (!rule) continue;
        const floorRules = rule[String(a.floor)];
        if (!floorRules) continue;
        const key = `${a.boss}/${a.floor}`;
        const i = seen.get(key) || 0;
        seen.set(key, i + 1);
        const rules = Array.isArray(floorRules) ? floorRules : [floorRules];
        for (const r of rules) {
          if (!r || (r.index != null && Number(r.index) !== i)) continue;
          const dx = Number(r.dx) || 0, dz = Number(r.dz) || 0;
          if (!dx && !dz) continue;
          for (const q of a.points || []) { q.x += dx; q.z += dz; }
          shifted++;
          break;
        }
      }
    }
    d.bossAreas = entry.areas;
    mapCount++;
    areaCount += entry.areas.length;
  }
  _bossAreaStat = { maps: mapCount, areas: areaCount, mapped, shifted };
  return _bossAreaStat;
}

/** 上一次 applyBossAreas 的统计（诊断页/日志用） */
function bossAreaStats() { return _bossAreaStat; }

function applyBossFixes(maps, dataRoot, file = BOSS_FIXES_FILE) {
  const stat = { removed: 0, added: 0, maps: [] };
  const p = path.isAbsolute(file) ? file : path.join(dataRoot, file);
  if (!fs.existsSync(p)) return stat;
  let ov;
  try {
    ov = JSON.parse(fs.readFileSync(p, 'utf-8'));
  } catch (e) {
    console.error('[maps-data] boss-fixes.json 解析失败，已忽略:', e.message);
    return stat;
  }
  const ovMaps = (ov && ov.maps) || {};
  for (const m of maps) {
    const detail = m.detail;
    if (!detail) continue;
    const entry = ovMaps[detail.key] || ovMaps[detail.id] || ovMaps[m.id];
    if (!entry) continue;
    const before = stat.removed + stat.added;
    if (Array.isArray(entry.removeBosses) && entry.removeBosses.length) {
      const drop = new Set(entry.removeBosses.map((x) => String(x).toLowerCase()));
      const list = Array.isArray(detail.bosses) ? detail.bosses : [];
      const kept = list.filter((b) => !drop.has(bossKey(b)));
      stat.removed += list.length - kept.length;
      detail.bosses = kept;
    }
    if (Array.isArray(entry.addBosses) && entry.addBosses.length) {
      if (!Array.isArray(detail.bosses)) detail.bosses = [];
      const have = new Set(detail.bosses.map(bossKey));
      for (const item of entry.addBosses) {
        if (!item || !item.boss) continue;
        const k = bossKey(item);
        if (!k || have.has(k)) continue;
        detail.bosses.push(item);
        have.add(k);
        stat.added++;
      }
    }
    if (stat.removed + stat.added > before) stat.maps.push(detail.name || detail.id);
  }
  return stat;
}

/** Boss 纠正层统计：{ removed, added, maps } */
function bossFixStats() {
  return DATA ? DATA.bossFixes : null;
}

/** Boss 覆盖层统计：{ applied, maps, fetchedAt } */
function bossStats() {
  return DATA ? DATA.bosses : null;
}

module.exports = { load, get, getById, getByKey, getVariantByKey, getByRaidCode, findByName, listMaps, applyOverlay, applyExtractFixes, applyExtractSides, applyFloorFixes, applyExtractConditions, applyBossOverlay, applyBossFixes, applyBossPoints, manualStats, extractFixStats, floorFixStats, conditionsStats, bossStats, bossFixStats, isVariantMap, applyExtractOverrides, applyManualKeyPoints, applyLockOverrides, applyBossAreas, applyLabelOverrides, bossAreaStats, labelStats, OVERLAY_FILE, EXTRACT_FIXES_FILE, EXTRACT_SIDES_FILE, FLOOR_FIXES_FILE, BOSS_LIVE_FILE, BOSS_FIXES_FILE, BOSS_AREAS_FILE, BOSS_AREA_FLOORS_FILE, BOSS_AREA_OFFSETS_FILE, LABEL_OVERRIDES_FILE };
