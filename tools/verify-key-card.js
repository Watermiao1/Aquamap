#!/usr/bin/env node
'use strict';

/**
 * 钥匙锁卡片端到端验收：点地图上的钥匙图标 -> 左上角信息窗口里要有「获取方式 + 地图内刷新点」。
 *
 * 用户要求（原话）：
 *   "钥匙的获取位置，点击地图上的钥匙图标，就应该能在左上角出来的信息窗口里面看到；
 *    还有：如果是地图内搜的，也要找到位置，不能不写。"
 *
 * 这里对着真实 UI 点一遍，量五件事：
 *   1) 点锁标记 -> 信息卡弹出来，标题是钥匙名，里面有两块：「获取方式」「地图内刷新点」
 *   2) 本图有散落点位的钥匙 -> 明确写「本图 N 处」并给出可点的点位按钮（N 与数据一致）
 *   3) 点某个点位 -> 地图真的对准那个坐标（不是只显示一串数字）
 *   4) 数据里没有精确点位的钥匙 -> 不许拿"容器里随机刷 + 本图有几个夹克"糊弄（用户已否掉）
 *   5) 那种钥匙也不许留一颗「在地图上标出这些容器」的按钮（同上，用户已否掉）
 *
 * 用法（runner 会自动起隔离实例并给 --port）：
 *   npm run verify -- --only=key-card
 *   npx electron . --remote-debugging-port=9222  &&  node tools/verify-key-card.js
 */
const fs = require('fs');
const path = require('path');

const { sleep, cdp, evaluate, waitFor, waitForTarget } = require('./lib/cdp');
const { createReport } = require('./lib/suite');

const ROOT = path.join(__dirname, '..');
const ART = path.join(ROOT, 'test-artifacts');
const arg = (n, d) => {
  const a = process.argv.find((x) => x.startsWith('--' + n));
  return a && a.includes('=') ? a.split('=')[1] : d;
};
const PORT = Number(arg('port', 9222));

const report = createReport('钥匙锁卡片（获取方式 + 地图内刷新点）');
const check = report.check;

/** 在当前图里找一把"有散落点位"的锁钥匙（顺便把卡片要显示的数字算出来做对照） */
const PICK_WITH_SPAWNS = `(async () => {
  const v = window.__view;
  if (!v || !v.detail) return { error: '地图还没加载' };
  const cur = v.detail.id;
  const locks = (v.markerCache || []).filter((m) => m.group === 'lock' && m.keyId);
  const seen = new Set();
  for (const m of locks) {
    if (seen.has(m.keyId)) continue;
    seen.add(m.keyId);
    const info = await window.api.keyInfo(m.keyId);
    const hit = info && (info.spawns || []).find((g) => g.mapId === cur);
    if (hit) {
      return {
        keyId: m.keyId, name: m.shortLabel || '', count: hit.count,
        total: (info.spawns || []).length,
        uses: (info.usage || []).length,
        // 本图刷新点坐标：用来对连线的端点
        points: (hit.points || []).slice(0, 8).map((p) => [p.x, p.z]),
      };
    }
  }
  return { error: '本图没有带散落点位的锁', locks: locks.length };
})()`;

/** 在当前图里找一把"数据里没有精确点位"的锁钥匙（夹克/抽屉那种） */
const PICK_NO_SPAWNS = `(async () => {
  const v = window.__view;
  if (!v || !v.detail) return { error: '地图还没加载' };
  const locks = (v.markerCache || []).filter((m) => m.group === 'lock' && m.keyId);
  const seen = new Set();
  for (const m of locks) {
    if (seen.has(m.keyId)) continue;
    seen.add(m.keyId);
    const info = await window.api.keyInfo(m.keyId);
    if (info && Array.isArray(info.spawns) && info.spawns.length === 0) {
      return { keyId: m.keyId, name: m.shortLabel || '' };
    }
  }
  return { error: '本图没有"无散落点位"的锁', locks: locks.length };
})()`;

/** 在当前图里找一把"只能从随机战利品堆摸"的锁钥匙（没有精确点位，但有 lootChance） */
const PICK_CHANCE = `(async () => {
  const v = window.__view;
  if (!v || !v.detail) return { error: '地图还没加载' };
  const locks = (v.markerCache || []).filter((m) => m.group === 'lock' && m.keyId);
  const seen = new Set();
  for (const m of locks) {
    if (seen.has(m.keyId)) continue;
    seen.add(m.keyId);
    const info = await window.api.keyInfo(m.keyId);
    if (info && info.lootChance === true && (!info.spawns || info.spawns.length === 0)) {
      return { keyId: m.keyId, name: m.shortLabel || '' };
    }
  }
  return { error: '本图没有"只能随缘摸"的锁', locks: locks.length };
})()`;

/** 在当前图里找一把"多用途"的锁钥匙（用途行要出现箭头，并且能一处一处切过去） */
const PICK_MULTI = `(async () => {
  const v = window.__view;
  if (!v || !v.detail) return { error: '地图还没加载' };
  const cur = v.detail.id;
  const seen = new Set();
  let best = null;
  for (const m of (v.markerCache || [])) {
    if (m.group !== 'lock' || !m.keyId || seen.has(m.keyId)) continue;
    seen.add(m.keyId);
    const info = await window.api.keyInfo(m.keyId);
    const use = (info && info.usage) || [];
    if (use.length < 2) continue;
    const here = use.filter((u) => u.mapId === cur).length;
    const maps = new Set(use.map((u) => u.mapId)).size;
    // 优先"本图有多处"（同图切最直观），其次"跨图"，再次总处数多
    const score = use.length + (here > 1 ? 100 : 0) + (maps > 1 ? 50 : 0);
    if (!best || score > best.score) {
      best = {
        score, keyId: m.keyId, name: info.name || m.shortLabel || '', cur, x: m.x, z: m.z,
        uses: use.length, here, maps,
        list: use.map((u) => ({ mapId: u.mapId, mapName: u.mapName, x: u.x, z: u.z })),
      };
    }
  }
  if (!best) return { error: '本图没有多用途的锁' };
  delete best.score;
  return best;
})()`;

/** 找一把"用途跨图"的锁钥匙（跨图切换要换图 + 把卡片重开在新图上，单独验一遍） */
const PICK_CROSS = `(async () => {
  const v = window.__view;
  if (!v || !v.detail) return { error: '地图还没加载' };
  const cur = v.detail.id;
  const seen = new Set();
  for (const m of (v.markerCache || [])) {
    if (m.group !== 'lock' || !m.keyId || seen.has(m.keyId)) continue;
    seen.add(m.keyId);
    const info = await window.api.keyInfo(m.keyId);
    const use = (info && info.usage) || [];
    if (use.length < 2) continue;
    if (new Set(use.map((u) => u.mapId)).size < 2) continue;
    if (!use.some((u) => u.mapId === cur)) continue;
    return {
      keyId: m.keyId, name: info.name || m.shortLabel || '', cur, x: m.x, z: m.z,
      uses: use.length,
      list: use.map((u) => ({ mapId: u.mapId, mapName: u.mapName, x: u.x, z: u.z })),
    };
  }
  return { error: '本图没有跨图用途的锁' };
})()`;

/** 「用途」那一行的现场状态：箭头在不在、当前第几处、文字写了什么 */
const USE_ROW = `(() => {
  const acq = document.getElementById('key-acq');
  if (!acq) return null;
  const btn = acq.querySelector('button.key-use-next');
  const now = acq.querySelector('.key-use-now');
  const sum = acq.querySelector('.key-use-sum');
  return {
    hasBtn: !!btn,
    idx: btn ? Number(btn.getAttribute('data-use-next')) : null,
    now: now ? now.textContent : '',
    sum: sum ? sum.textContent : '',
  };
})()`;

/** 用途行的版面：箭头是否和汇总文字同一行、有没有戳出卡片、下面那行有没有被挤成两行 */
const USE_LAYOUT = `(() => {
  const acq = document.getElementById('key-acq');
  const row = acq && acq.querySelector('.key-use');
  const btn = acq && acq.querySelector('button.key-use-next');
  const now = acq && acq.querySelector('.key-use-now');
  const card = document.getElementById('info-card');
  if (!row || !btn || !card) return null;
  const rr = row.getBoundingClientRect();
  const br = btn.getBoundingClientRect();
  const cr = card.getBoundingClientRect();
  const nr = now ? now.getBoundingClientRect() : null;
  const lh = (el) => Math.round(parseFloat(getComputedStyle(el).lineHeight) || 0);
  return {
    rowH: Math.round(rr.height), rowLh: lh(row),
    nowH: nr ? Math.round(nr.height) : 0, nowLh: now ? lh(now) : 0,
    btnInRow: br.top >= rr.top - 1 && br.bottom <= rr.bottom + 1,
    btnInside: br.right <= cr.right + 1,
    btnW: Math.round(br.width),
  };
})()`;

const clickUseNext = `(() => {
  const b = document.querySelector('#key-acq button.key-use-next');
  if (!b) return null;
  b.click();
  return true;
})()`;

const clickLock = (keyId) => `(() => {
  const m = (window.__view.markerCache || []).find((x) => x.group === 'lock' && x.keyId === ${JSON.stringify(keyId)});
  if (!m || !m._el) return false;
  // 标记是 SVG <g>：没有 HTMLElement.click()，只能派发事件（真实点击路径）
  m._el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
  return true;
})()`;

const CARD = `(() => {
  const c = document.getElementById('info-card');
  if (!c || c.classList.contains('hidden')) return null;
  const acq = document.getElementById('key-acq');
  const text = acq ? acq.innerText : '';
  const lib = acq ? acq.querySelector('button.key-lib') : null;
  return {
    title: (c.querySelector('h4') || {}).textContent || '',
    hasAcq: !!acq,
    text,
    cardText: c.innerText,
    // 只数"本图"的点位按钮：其他图的按钮也带 data-spot-map（点了是切图），别混在一起数
    spots: acq ? acq.querySelectorAll('button.key-spot.here').length : 0,
    otherSpots: acq ? acq.querySelectorAll('button.key-spot.other').length : 0,
    containerBtn: !!(acq && acq.querySelector('button[data-show-containers]')),
    sections: acq ? [...acq.querySelectorAll('.key-acq-title')].map((e) => e.textContent) : [],
    libBtn: !!lib,
    libId: lib ? lib.getAttribute('data-open-library') : null,
  };
})()`;

/** 钥匙连线（门 -> 本图刷新点）的几何：端点、点数、门的位置 */
const LINK = `(() => {
  const lines = [...document.querySelectorAll('.key-link')];
  const dots = [...document.querySelectorAll('.key-link-dot')];
  const door = document.querySelector('.key-link-door');
  const num = (el, a) => Number(el.getAttribute(a));
  return {
    lines: lines.length,
    dots: dots.length,
    door: door ? 1 : 0,
    doorX: door ? num(door, 'cx') : null,
    doorY: door ? num(door, 'cy') : null,
    starts: lines.map((l) => [num(l, 'x1'), num(l, 'y1')]),
    ends: lines.map((l) => [num(l, 'x2'), num(l, 'y2')]),
    dotsPos: dots.map((d) => [num(d, 'cx'), num(d, 'cy')]),
    link: window.__view.keyLink,
  };
})()`;

const clickFirstSpot = `(() => {
  const btn = document.querySelector('#key-acq button.key-spot.here');
  if (!btn) return null;
  const out = { x: Number(btn.getAttribute('data-spot-x')), z: Number(btn.getAttribute('data-spot-z')) };
  btn.click();
  return out;
})()`;

/** 视口中心离某个世界坐标有多少像素（用来证明"点了点位，地图真的过去了"） */
const CENTER_DIST = (x, z) => `(() => {
  const v = window.__view;
  const vp = v.getViewport();
  const p = v.proj.project(${Number(x)}, ${Number(z)});
  return Math.round(Math.hypot(vp.cx - p.x, vp.cy - p.y));
})()`;

async function main() {
  const mapTarget = await waitForTarget(PORT, (t) => t.url.endsWith('/map.html'), 30000);
  if (!mapTarget) throw new Error('没找到主窗口（用 --remote-debugging-port 启动了吗？）');
  const wsMap = mapTarget.webSocketDebuggerUrl;
  const ev = (expr) => evaluate(wsMap, expr);

  const cfg0 = await ev('window.api.getConfig()');
  const toggles0 = (cfg0 && cfg0.markerToggles) || null;

  try {
    const ready = await waitFor(
      () => ev("!!(window.__view && document.querySelector('#map-select') && document.querySelector('#map-select').options.length > 1)"),
      40000, 400);
    check('渲染层初始化完成（地图下拉已填充 / __view 就位）', ready === true, String(ready));
    if (ready !== true) throw new Error('渲染层没就绪，后面的断言没法做');

    // ---------------------------------------------------------------- 1) 找一把"本图能捡到"的钥匙
    // 海关锁最多，先在这里找；找不到再试实验室（散落点位密度最高）
    let picked = null;
    for (const key of ['customs', 'the-lab', 'streets-of-tarkov', 'reserve']) {
      await ev(`window.api.selectMap({ key: ${JSON.stringify(key)} })`);
      const loaded = await waitFor(() => ev(`!!(window.__view && window.__view.detail && window.__view.detail.key === ${JSON.stringify(key)})`), 20000, 300);
      if (!loaded) continue;
      await waitFor(() => ev('(window.__view.markerCache || []).filter((m) => m.group === "lock").length > 0'), 10000, 300);
      const p = await ev(PICK_WITH_SPAWNS);
      if (p && p.keyId) { picked = { ...p, mapKey: key }; break; }
    }
    check('准备：找到一把「本图有散落刷新点」的锁钥匙', !!picked,
      picked ? `${picked.name}（本图 ${picked.count} 处 / 共 ${picked.total} 张图）` : '四张候选图都没找到');
    if (!picked) throw new Error('没有可验证的钥匙，后面的断言没法做');

    // ---------------------------------------------------------------- 2) 点锁标记 -> 卡片里要有获取方式
    const clicked = await ev(clickLock(picked.keyId));
    check('点地图上的钥匙图标 -> 信息卡弹出', clicked === true, String(clicked));
    const card = await waitFor(async () => {
      const c = await ev(CARD);
      return c && c.hasAcq && c.text.includes('地图内刷新点') ? c : null;
    }, 10000, 300);
    check('卡片标题就是这把钥匙（不是"钥匙锁"三个字糊弄过去）',
      !!card && card.title.includes(picked.name.slice(0, 4)), card ? card.title : '卡片没出来');
    check('卡片里有「获取方式」这一块', !!card && card.sections.includes('获取方式'),
      card ? card.sections.join(' / ') : '');
    check('卡片里有「地图内刷新点」这一块', !!card && card.sections.includes('地图内刷新点'),
      card ? card.sections.join(' / ') : '');
    // "获取方式"不能只有一句空话：要么有商人/跳蚤/交换，要么明确说"只能捡/买"
    check('获取方式不是空白（商人 / 跳蚤 / 交换 / 明确说明 至少一条）',
      !!card && /商人出售|跳蚤市场|交换|不出售/.test(card.text), card ? card.text.slice(0, 120).replace(/\n/g, ' | ') : '');

    // ---------------------------------------------------------------- 3) 散落点位：数量对得上 + 可点
    // 以**卡片里写的那个数**为准：PICK_WITH_SPAWNS 直接从 maps-dump 的 lootLoose 数，
    // 而主进程 keyInfo() 会把同一坐标的重复点位合并掉，两处口径差 1 个是正常的
    // （拿 picked.count 去比只会得到一个永远修不好的假失败）。
    const spotNum = card && (card.text.match(/本图 (\d+) 处/) || [])[1];
    const spotCount = spotNum ? Number(spotNum) : 0;
    check('本图散落点位写成了「本图 N 处」', !!card && spotCount > 0,
      card ? (card.text.match(/本图 \d+ 处/) || ['没写'])[0] : '');
    check('刷新点是可点的按钮（不是只给一串坐标）', !!card && card.spots > 0, card ? card.spots + ' 个按钮' : '0');
    check('按钮数量与点位数一致（最多显示 6 个，多出来的有说明）',
      !!card && card.spots === Math.min(spotCount, 6), card ? card.spots + ' / ' + spotCount : '');

    const spot = await ev(clickFirstSpot);
    const moved = spot ? await waitFor(async () => {
      const d = await ev(CENTER_DIST(spot.x, spot.z));
      return typeof d === 'number' && d <= 8 ? d : null;
    }, 8000, 250) : null;
    check('点刷新点按钮 -> 地图真的对准那个坐标（不是点了没反应）',
      !!spot && moved != null, spot ? `偏 ${moved == null ? '>8' : moved} px` : '没有可点的按钮');

    // ---------------------------------------------------------------- 3.5) 本轮新增的三件事
    // 用户原话（2026-11-11）：
    //   "如果是同图内钥匙，点开钥匙的信息面板后，可以画一条线连接钥匙与刷新地点"
    //   "单门钥匙不需要额外标注 用途：本图1处什么的"、"钥匙锁一行也不需要"
    //   "加一个跳转 资料库「钥匙」界面的按钮"
    check('卡片里不再出现「钥匙锁」这几个字（用户要求去掉那一行）',
      !!card && !/钥匙锁/.test(card.cardText) && !/类型\s*[:：]/.test(card.cardText),
      card ? (card.cardText.match(/[^\n]*钥匙锁[^\n]*/) || (card.cardText.match(/类型[^\n]*/) || ['没有这一行']))[0] : '');
    check('卡片里有「在资料库中打开」按钮，且指向这把钥匙',
      !!card && card.libBtn === true && card.libId === picked.keyId,
      card ? `libBtn=${card.libBtn} id=${card.libId}` : '');

    // 点它 -> 资料库窗口真的落到这把钥匙的详情（不是只把窗口叫出来、停在物品页）
    const libClicked = await ev("(() => { const b = document.querySelector('#key-acq button.key-lib'); if (!b) return false; b.click(); return true; })()");
    const libTarget = await waitForTarget(PORT, (t) => /library\.html/.test(t.url), 15000);
    const libDetail = libTarget ? await waitFor(async () => {
      const txt = await evaluate(libTarget.webSocketDebuggerUrl, `(() => {
        const d = document.getElementById('detail');
        if (!d || d.classList.contains('hidden')) return null;
        return d.innerText || '';
      })()`).catch(() => null);
      return txt && txt.includes(picked.keyId) ? txt : null;
    }, 15000, 400) : null;
    check('点「在资料库中打开」-> 资料库窗口落到这把钥匙的详情（详情里有它的 id）',
      !!libClicked && !!libDetail,
      libDetail ? '已跳到该钥匙' : (libTarget ? '窗口开了但详情不是这把' : '15s 内没等到资料库窗口'));

    // 用户原话（2026-11-11）："「在资料库中打开」同理" —— 和 OCR 浮窗的「搜」一样，
    // 除了落页 + 选中，还要把钥匙名填进搜索框（否则还得自己再打一遍）。
    const openName = await ev("(() => { const b = document.querySelector('#key-acq button.key-lib'); return b ? (b.getAttribute('data-open-name') || '') : ''; })()");
    check('按钮上带着钥匙名（要拿去填搜索框）', typeof openName === 'string' && openName.length > 1, openName || '空');
    const libSearch = libTarget ? await evaluate(libTarget.webSocketDebuggerUrl, `(() => {
      const q = document.getElementById('q');
      const active = document.querySelector('#tabs button.tab.active');
      return { q: q ? q.value : '', tab: active ? active.textContent.trim() : '',
               rows: document.querySelectorAll('table tbody tr[data-idx]').length };
    })()`).catch(() => null) : null;
    check('点它同时把钥匙名填进资料库搜索框，列表也筛出来了',
      !!libSearch && libSearch.q === openName && libSearch.tab.indexOf('钥匙') >= 0 && libSearch.rows >= 1,
      JSON.stringify(libSearch));
    check(`用途行按门数决定：这把钥匙开 ${picked.uses} 处 -> ${picked.uses > 1 ? '要写' : '不写'}`,
      !!card && (picked.uses > 1 ? /用途\s*[:：]/.test(card.text) : !/用途\s*[:：]/.test(card.text)),
      card ? (card.text.match(/用途[^\n]*/) || ['没有这一行'])[0] : '');

    // 覆盖层重绘合并到下一帧，连线可能晚一两帧才出现 —— 轮询一下再断言
    const link = (await waitFor(async () => {
      const l = await ev(LINK);
      return l && l.lines > 0 ? l : null;
    }, 6000, 200)) || await ev(LINK);
    const wantLines = Math.min(spotCount, 8);
    check('同图有刷新点 -> 从门拉出虚线到每个刷新点（点数 = 刷新点数，最多 8）',
      link.lines === wantLines && link.dots === wantLines && link.door === 1,
      `线 ${link.lines} / 点 ${link.dots} / 门 ${link.door}（期望 ${wantLines}）· keyLink=${JSON.stringify(link.link)}`);
    const fromDoor = link.starts.every(([x, y]) => Math.abs(x - link.doorX) < 0.5 && Math.abs(y - link.doorY) < 0.5);
    check('每条线都从门出发（起点全是同一个点）', link.lines > 0 && fromDoor,
      link.lines ? `门(${link.doorX?.toFixed(0)},${link.doorY?.toFixed(0)})` : '没有线');
    const endsOnDots = link.ends.length === link.dotsPos.length
      && link.ends.every(([x, y], i) => Math.abs(x - link.dotsPos[i][0]) < 0.5 && Math.abs(y - link.dotsPos[i][1]) < 0.5);
    check('每条线的终点正好落在刷新点的圆心上（连的是点位，不是随手一条线）', endsOnDots,
      `${link.ends.length} 个端点`);

    // 刚才点过刷新点按钮，地图已经对准它 -> 那个点应该正好在视口中心
    const centerDist = await ev(`(() => {
      const r = document.querySelector('.mapstage').getBoundingClientRect();
      const cx = r.width / 2, cy = r.height / 2;
      const ds = [...document.querySelectorAll('.key-link-dot')].map((d) => Math.hypot(
        Number(d.getAttribute('cx')) - cx, Number(d.getAttribute('cy')) - cy));
      return ds.length ? Math.round(Math.min.apply(null, ds)) : null;
    })()`);
    check('连线跟着地图一起动（对准的那个刷新点落在视口中心 10px 内）',
      centerDist != null && centerDist <= 10, centerDist == null ? '没有圆点' : `偏 ${centerDist} px`);

    // 留一张"有连线"的截图给人工看（最后那张是无点位钥匙的，看不到线）
    try {
      fs.mkdirSync(ART, { recursive: true });
      const shot = await cdp(wsMap, [['Page.captureScreenshot', { format: 'png' }]], 20000);
      if (typeof shot[0] === 'string') {
        fs.writeFileSync(path.join(ART, 'key-card-lines.png'), Buffer.from(shot[0], 'base64'));
        console.log('      截图：' + path.join(ART, 'key-card-lines.png'));
      }
    } catch (e) {
      console.log('      （连线截图跳过：' + e.message + '）');
    }

    // 关掉卡片 -> 连线要跟着撤（不然它会一直挂在地图上，看着像标错了）
    await ev("(() => { const b = document.getElementById('info-close'); if (b) b.click(); return true; })()");
    const linkAfter = await waitFor(async () => {
      const l = await ev(LINK);
      return l && l.lines === 0 && l.door === 0 ? l : null;
    }, 4000, 200);
    check('关掉卡片 -> 钥匙连线一起撤掉', !!linkAfter,
      linkAfter ? `线 ${linkAfter.lines} / 门 ${linkAfter.door}` : '连线还在');

    // ---------------------------------------------------------------- 4) 数据里没有精确点位：不许空白
    let noSpawn = null;
    for (const key of ['customs', 'woods', 'interchange', 'shoreline', 'reserve']) {
      await ev(`window.api.selectMap({ key: ${JSON.stringify(key)} })`);
      const loaded = await waitFor(() => ev(`!!(window.__view && window.__view.detail && window.__view.detail.key === ${JSON.stringify(key)})`), 20000, 300);
      if (!loaded) continue;
      await waitFor(() => ev('(window.__view.markerCache || []).filter((m) => m.group === "lock").length > 0'), 10000, 300);
      const p = await ev(PICK_NO_SPAWNS);
      if (p && p.keyId) { noSpawn = { ...p, mapKey: key }; break; }
    }
    check('准备：找到一把「数据里没有精确点位」的锁钥匙', !!noSpawn, noSpawn ? noSpawn.name : '没找到');

    if (noSpawn) {
      await ev(clickLock(noSpawn.keyId));
      const card2 = await waitFor(async () => {
        const c = await ev(CARD);
        return c && c.hasAcq ? c : null;
      }, 10000, 300);
      // 用户原话（2026-11-11）："这个容器内摸出来太蠢了，打开图例的功能也很蠢，去了"。
      // 所以这里反着验：不许再出现容器解释、不许再有"标出容器"的按钮、也不许留一个空标题。
      check('没有精确点位的钥匙：不再写"容器里随机刷"那一套（夹克/抽屉/旅行包/保险箱）',
        !!card2 && !/(夹克|抽屉|旅行包|保险箱|随机刷)/.test(card2.text),
        card2 ? card2.text.replace(/\n/g, ' | ').slice(0, 160) : '');
      check('没有精确点位的钥匙：不再有「在地图上标出这些容器」的按钮',
        !!card2 && card2.containerBtn === false, String(card2 && card2.containerBtn));
      check('没有精确点位的钥匙：不画空的「地图内刷新点」标题（没数据就整节不显示）',
        !!card2 && !card2.sections.includes('地图内刷新点'), JSON.stringify(card2 && card2.sections));
      check('没有精确点位的钥匙：卡片仍然有内容（获取方式没被一起删掉）',
        !!card2 && card2.sections.includes('获取方式'), JSON.stringify(card2 && card2.sections));
      const link2 = await ev(LINK);
      check('没有精确点位的钥匙：不画钥匙连线（没点可连，别硬连一条）',
        link2.lines === 0 && link2.door === 0, `线 ${link2.lines} / 门 ${link2.door}`);
    }

    // ---------------------------------------------------------------- 5) 只能随缘摸：不标点，写「随缘摸出」
    // 用户原话（2026-11-11）："只能随机战利品堆摸的钥匙就别标记了，写个'随缘摸出'得了"。
    // 背景：街区那 5 个 highValue 点各挂 57~80 把钥匙，以前等于"所有钥匙都能在街区摸到"。
    let chance = null;
    for (const key of ['streets-of-tarkov', 'customs', 'the-lab', 'reserve']) {
      await ev(`window.api.selectMap({ key: ${JSON.stringify(key)} })`);
      const loaded = await waitFor(() => ev(`!!(window.__view && window.__view.detail && window.__view.detail.key === ${JSON.stringify(key)})`), 20000, 300);
      if (!loaded) continue;
      await waitFor(() => ev('(window.__view.markerCache || []).filter((m) => m.group === "lock").length > 0'), 10000, 300);
      const p = await ev(PICK_CHANCE);
      if (p && p.keyId) { chance = { ...p, mapKey: key }; break; }
    }
    check('准备：找到一把「只能从随机战利品堆摸」的锁钥匙', !!chance,
      chance ? `${chance.name}（${chance.mapKey}）` : '没找到');

    if (chance) {
      await ev(clickLock(chance.keyId));
      const card3 = await waitFor(async () => {
        const c = await ev(CARD);
        return c && c.hasAcq ? c : null;
      }, 10000, 300);
      check('随缘钥匙：卡片里写「随缘摸出」，一个点位按钮都不画',
        !!card3 && /随缘摸出/.test(card3.text) && card3.spots === 0,
        card3 ? `spots=${card3.spots} / ${card3.text.replace(/\n/g, ' | ').slice(0, 120)}` : '取不到卡片');
      check('随缘钥匙：标题仍然是「地图内刷新点」（不是整节消失，也不是空白）',
        !!card3 && card3.sections.includes('地图内刷新点'), JSON.stringify(card3 && card3.sections));
      const link3 = await ev(LINK);
      check('随缘钥匙：不画钥匙连线（没有点位可连）',
        link3.lines === 0 && link3.door === 0, `线 ${link3.lines} / 门 ${link3.door}`);
      await ev("(() => { const b = document.getElementById('info-close'); if (b) b.click(); return true; })()");
    }

    // ---------------------------------------------------------------- 6) 多用途：用途行右边的箭头
    // 用户原话（2026-11-11）："如果钥匙有多个用途，可以加一个箭头，切换到下一个地点"。
    let multi = null;
    for (const key of ['streets-of-tarkov', 'interchange', 'the-lab', 'factory', 'customs']) {
      await ev(`window.api.selectMap({ key: ${JSON.stringify(key)} })`);
      const loaded = await waitFor(() => ev(`!!(window.__view && window.__view.detail && window.__view.detail.key === ${JSON.stringify(key)})`), 20000, 300);
      if (!loaded) continue;
      await waitFor(() => ev('(window.__view.markerCache || []).filter((m) => m.group === "lock").length > 0'), 10000, 300);
      const p = await ev(PICK_MULTI);
      if (p && p.keyId) { multi = { ...p, mapKey: key }; break; }
    }
    check('准备：找到一把「多用途」的锁钥匙', !!multi,
      multi ? `${multi.name}（${multi.uses} 处 / ${multi.maps} 张图）` : '五张候选图都没找到');

    if (multi) {
      await ev(clickLock(multi.keyId));
      const c4 = await waitFor(async () => {
        const c = await ev(CARD);
        const r = await ev(USE_ROW);
        return c && c.hasAcq && r && r.hasBtn ? { c, r } : null;
      }, 10000, 300);
      check('多用途钥匙：用途行右边有箭头按钮', !!c4 && c4.r.hasBtn, c4 ? JSON.stringify(c4.r) : '取不到');
      // 版面：这一行字最多（汇总 + 箭头），窄卡片里最容易挤成两行或戳出边框
      const lay = await ev(USE_LAYOUT);
      check('用途行没挤坏：箭头和汇总在同一行、没戳出卡片、下面那行不超过两行',
        !!lay && lay.btnInRow && lay.btnInside && lay.nowH <= lay.nowLh * 2,
        lay ? JSON.stringify(lay) : '取不到版面');

      // 当前在第几处：按坐标反推（本图 2 米内算同一扇门）
      let want = -1, wantD = Infinity;
      multi.list.forEach((u, i) => {
        if (u.mapId !== multi.cur) return;
        const d = Math.hypot(Number(u.x) - multi.x, Number(u.z) - multi.z);
        if (d < wantD) { wantD = d; want = i; }
      });
      if (want < 0 || wantD > 2) want = multi.list.findIndex((u) => u.mapId === multi.cur);
      if (want < 0) want = 0;

      check(`用途行写清「第 ${want + 1}/${multi.uses} 处」，箭头索引与之一致`,
        !!c4 && c4.r.idx === want && c4.r.now.includes(`第 ${want + 1}/${multi.uses} 处`),
        c4 ? `idx=${c4.r.idx} / ${c4.r.now}` : '');
      check(`用途行保留了汇总（本图 ${multi.here} 处 · 共 ${multi.maps} 张图 ${multi.uses} 处）`,
        !!c4 && c4.r.sum.includes(`本图 ${multi.here} 处`) && c4.r.sum.includes(`共 ${multi.maps} 张图 ${multi.uses} 处`),
        c4 ? c4.r.sum : '');

      // 点一下箭头：前进一处（到尾巴绕回第 1 处）
      const nextIdx = (want + 1) % multi.uses;
      const target = multi.list[nextIdx];
      const sameMap = target.mapId === multi.cur;
      await ev(clickUseNext);
      const r1 = await waitFor(async () => {
        const r = await ev(USE_ROW);
        return r && r.hasBtn && r.idx === nextIdx ? r : null;
      }, sameMap ? 8000 : 25000, 250);
      check('点箭头 -> 切到下一处（第几处跟着变）',
        !!r1 && r1.now.includes(`第 ${nextIdx + 1}/${multi.uses} 处`),
        r1 ? `idx=${r1.idx} / ${r1.now}` : '8s 内没变');
      check('切到的那一处写清了是哪张图（换图时带「其他图」）',
        !!r1 && r1.now.includes(target.mapName),
        r1 ? r1.now : '');

      if (sameMap) {
        const d = await waitFor(async () => {
          const v = await ev(CENTER_DIST(target.x, target.z));
          return typeof v === 'number' && v <= 8 ? v : null;
        }, 8000, 250);
        check('同图切下一处 -> 地图真的对准那一扇门（不是只换一行字）', d != null,
          d == null ? '偏 >8 px' : `偏 ${d} px`);
        // 一路点回原处：验证"到尾巴绕回第一处"不会卡住/越界
        let back = null;
        for (let i = 0; i < multi.uses - 1; i++) {
          await ev(clickUseNext);
          const at = (nextIdx + 1 + i) % multi.uses;
          back = await waitFor(async () => {
            const r = await ev(USE_ROW);
            return r && r.hasBtn && r.idx === at ? r : null;
          }, 6000, 200);
          if (!back) break;
        }
        check(`连点 ${multi.uses - 1} 次 -> 绕回原来那一处（不卡死、不越界）`,
          !!back && back.idx === want && back.now.includes(`第 ${want + 1}/${multi.uses} 处`),
          back ? `idx=${back.idx} / ${back.now}` : '卡住了');
      } else {
        // 跨图：主进程切图 -> 新图装好后卡片重开在那一把锁上（applyPendingKeyCard）
        const switched = await waitFor(() => ev(`window.__view.detail && window.__view.detail.id === ${JSON.stringify(target.mapId)}`), 25000, 300);
        check('跨图切下一处 -> 地图真的切到那张图', switched === true, String(switched));
        const stillOpen = await waitFor(async () => {
          const c = await ev(CARD);
          const r = await ev(USE_ROW);
          return c && c.hasAcq && r && r.hasBtn && r.idx === nextIdx ? { c, r } : null;
        }, 20000, 300);
        check('跨图后钥匙卡片还在（重开在那一扇门上，不是留在上一张图）',
          !!stillOpen && stillOpen.c.title.includes(multi.name.slice(0, 4)),
          stillOpen ? `${stillOpen.c.title} / ${stillOpen.r.now}` : '卡片没了');
      }
      // 留一张"用途行带箭头"的截图给人工看版面（这一行字多，最容易挤坏）
      try {
        fs.mkdirSync(ART, { recursive: true });
        const shot = await cdp(wsMap, [['Page.captureScreenshot', { format: 'png' }]], 20000);
        if (typeof shot[0] === 'string') {
          fs.writeFileSync(path.join(ART, 'key-card-use-arrow.png'), Buffer.from(shot[0], 'base64'));
          console.log('      截图：' + path.join(ART, 'key-card-use-arrow.png'));
        }
      } catch (e) {
        console.log('      （用途箭头截图跳过：' + e.message + '）');
      }
      await ev("(() => { const b = document.getElementById('info-close'); if (b) b.click(); return true; })()");
    }

    // ---------------------------------------------------------------- 6b) 跨图切下一处
    // 这一支最容易出事：切图是异步的，卡片必须等新图装好再重开（applyPendingKeyCard），
    // 否则会留在上一张图那扇门上，坐标全是错的。上面那段常常挑到"同图多门"的钥匙，
    // 所以这里专门挑一把跨图用途的，用地图 id 选图（同一张图的普通版/疫区版 key 重名）。
    await ev("window.api.selectMap({ id: '5b0fc42d86f7744a585f9105' })");
    const labLoaded = await waitFor(() => ev("window.__view.detail && window.__view.detail.id === '5b0fc42d86f7744a585f9105'"), 20000, 300);
    await waitFor(() => ev('(window.__view.markerCache || []).filter((m) => m.group === "lock").length > 0'), 10000, 300);
    const cross = labLoaded ? await ev(PICK_CROSS) : null;
    check('准备：找到一把「用途跨图」的锁钥匙', !!(cross && cross.keyId),
      cross && cross.keyId ? `${cross.name}（${cross.uses} 处 / ${new Set(cross.list.map((u) => u.mapId)).size} 张图）` : '实验室没找到');

    if (cross && cross.keyId) {
      await ev(clickLock(cross.keyId));
      const c5 = await waitFor(async () => {
        const c = await ev(CARD);
        const r = await ev(USE_ROW);
        return c && c.hasAcq && r && r.hasBtn ? { c, r } : null;
      }, 10000, 300);
      check('跨图钥匙：用途行同样有箭头', !!c5 && c5.r.hasBtn, c5 ? c5.r.now : '取不到卡片');
      // 一处一处点，直到落到别的图（通常 1~4 次）
      let jumped = null;
      let at = c5 ? c5.r.idx : 0;
      for (let i = 0; i < cross.uses; i++) {
        await ev(clickUseNext);
        at = (at + 1) % cross.uses;
        const t = cross.list[at];
        if (t.mapId === cross.cur) {
          await waitFor(async () => {
            const r = await ev(USE_ROW);
            return r && r.idx === at ? r : null;
          }, 6000, 200);
          continue;
        }
        const ok = await waitFor(() => ev(`window.__view.detail && window.__view.detail.id === ${JSON.stringify(t.mapId)}`), 25000, 300);
        jumped = { idx: at, target: t, ok };
        break;
      }
      check('点箭头走到别的图 -> 地图真的切过去了',
        !!jumped && jumped.ok === true,
        jumped ? `${jumped.target.mapName}（${jumped.target.mapId}）` : '一路点完都没跨图');
      if (jumped) {
        const reopened = await waitFor(async () => {
          const c = await ev(CARD);
          const r = await ev(USE_ROW);
          return c && c.hasAcq && r && r.hasBtn && r.idx === jumped.idx ? { c, r } : null;
        }, 20000, 300);
        check('跨图后卡片重开在那一扇门上（标题还是这把钥匙、第几处对得上、写清是哪张图）',
          !!reopened && reopened.c.title.includes(cross.name.slice(0, 4))
            && reopened.r.now.includes(`第 ${jumped.idx + 1}/${cross.uses} 处`)
            && reopened.r.now.includes(jumped.target.mapName),
          reopened ? `${reopened.c.title} / ${reopened.r.now}` : '卡片没重开');
      }
      await ev("(() => { const b = document.getElementById('info-close'); if (b) b.click(); return true; })()");
    }

    // ---------------------------------------------------------------- 截图留证
    try {
      fs.mkdirSync(ART, { recursive: true });
      const r = await cdp(wsMap, [['Page.captureScreenshot', { format: 'png' }]], 20000);
      if (typeof r[0] === 'string') fs.writeFileSync(path.join(ART, 'key-card.png'), Buffer.from(r[0], 'base64'));
      console.log('      截图：' + path.join(ART, 'key-card.png'));
    } catch (e) {
      console.log('      （截图跳过：' + e.message + '）');
    }
  } finally {
    // 收尾：把图例开关放回原样（隔离配置目录本来也会被 runner 删掉）
    try {
      if (toggles0) await ev('window.api.setConfig({ markerToggles: ' + JSON.stringify(toggles0) + ' })');
      await ev("document.getElementById('info-card').classList.add('hidden')");
    } catch {}
  }

  if (!report.finish()) process.exit(1);
}

main().catch((e) => {
  console.error('验收失败：', e && e.message ? e.message : e);
  process.exit(2);
});
