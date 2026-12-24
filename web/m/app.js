/* 淼图 · 手机端地图
 *
 * 这个页面不是"桌面端的缩小版"，它是一个**独立的房间客户端**：
 * 连电脑内嵌的 8787 服务端，走和桌面端完全相同的协议（hello / map / pos / anno），
 * 只是渲染换成了浏览器 + SVG。
 *
 * 三件事必须和桌面端保持一致，否则点会画歪：
 *   1. 投影公式（makeProjection）—— 和 src/projection.js 一模一样
 *   2. SVG 落位（svgPlacementBox）—— 和 renderer/common/map-view.js 一模一样
 *   3. 朝向换算（screenAngle）—— 和 headingScreenAngle 一模一样
 * 改其中任何一个，都要两边一起改。
 */
(() => {
  'use strict';

  const $ = (s) => document.querySelector(s);
  const stage = $('#stage');
  const world = $('#world');
  const mapSel = $('#map-sel');
  const floorSel = $('#floor-sel');
  const stat = $('#stat');
  const tipEl = $('#tip');

  const NS = 'http://www.w3.org/2000/svg';
  const P = new URLSearchParams(location.search);
  const ROOM_KEY = (P.get('k') || '').trim();
  const NICK = (P.get('n') || '手机').slice(0, 16);

  // ---------------------------------------------------------------- 投影
  function makeProjection(d) {
    const t = Array.isArray(d.transform) ? d.transform : [1, 0, 1, 0];
    const n = Number(t[0]), r = Number(t[1]), i = Number(t[2]), a = Number(t[3]);
    const rotation = ((Number(d.rot) || 0) * Math.PI) / 180;
    const cos = Math.cos(rotation), sin = Math.sin(rotation);
    return {
      project(x, z) {
        const rx = x * cos - z * sin;
        const rz = x * sin + z * cos;
        return { x: rx * n + r, y: rz * -i + a };
      },
      // 反向：长按标点要把"手指点的屏幕位置"换回游戏坐标，只能靠这个
      unproject(px, py) {
        const x0 = (px - r) / n, z0 = (py - a) / -i;
        return { x: x0 * cos + z0 * sin, z: -x0 * sin + z0 * cos };
      },
    };
  }

  function pixelBounds(bounds, proj) {
    const b = Array.isArray(bounds) && bounds.length >= 2 ? bounds : [[0, 0], [1, 1]];
    const pts = [
      proj.project(b[0][0], b[0][1]),
      proj.project(b[0][0], b[1][1]),
      proj.project(b[1][0], b[0][1]),
      proj.project(b[1][0], b[1][1]),
    ];
    const xs = pts.map((q) => q.x), ys = pts.map((q) => q.y);
    const minX = Math.min(...xs), minY = Math.min(...ys);
    return { minX, minY, width: Math.max(...xs) - minX, height: Math.max(...ys) - minY };
  }

  /** SVG 该铺到哪块像素矩形。svgBounds 优先（储备站这种两套范围不一样的图靠它对齐）。 */
  function placementOf(d, proj) {
    const box = Array.isArray(d.svgBounds) && d.svgBounds.length >= 2 ? d.svgBounds : d.bounds;
    return pixelBounds(box, proj);
  }

  /** 朝向角（度）-> 屏幕角度。必须拿"单位向量投影后的方向"算，不能直接套角度：
   *  地图有 coordinateRotation 和 y 轴翻转，工厂/立交桥这种图直接套会转错。 */
  function screenAngle(proj, hdg) {
    const rad = (Number(hdg) * Math.PI) / 180;
    const a = proj.project(0, 0);
    const b = proj.project(Math.sin(rad), Math.cos(rad));
    return (Math.atan2(b.y - a.y, b.x - a.x) * 180) / Math.PI;
  }

  // ---------------------------------------------------------------- 状态
  let maps = [];
  let cur = null;          // 当前地图（清单里的一项）
  let proj = null;
  let box = null;
  let svgEl = null;        // 内联的底图 SVG（切层要用）
  let overlay = null;      // 箭头层

  let scale = 1, tx = 0, ty = 0, fit = 1;
  let wheelRedrawTimer = 0;
  let rotDeg = 0;          // 手动旋转角（度，顺时针）。和桌面端的滑块是同一件事
  let follow = true;       // 视图是否跟随队友
  let manualMap = false;   // 用户手动选过图之后，不再被队友的换图带走

  const peers = new Map(); // id -> { id, nick, map, pos }
  let meId = null;
  // 桌面端推过来的任务点 / 右键标点（走 /m/api/marks 轮询）
  let marksData = { map: '', items: [], pin: null };
  // 手机上自己长按标的点（服务端不回给发送者，所以本地先画）
  let localPin = null;
  // 队友的标点：peerId -> {map,x,z}（welcome 里带一次，之后变化再推）
  const peerPins = new Map();

  // 和 renderer/common/room.js 完全一致的配色：同一个 peer id 在任何客户端都是同一个颜色
  const PEER_PALETTE = ['#f472b6', '#a3e635', '#fbbf24', '#c084fc', '#fb7185',
    '#4ade80', '#f97316', '#e879f9', '#facc15', '#86efac'];
  function peerColor(id) {
    const s = String(id == null ? '' : id);
    let h = 0x811c9dc5;
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return PEER_PALETTE[(h >>> 0) % PEER_PALETTE.length];
  }
  let ws = null;
  let reconnectAt = 0;

  // ---------------------------------------------------------------- 视图
  // 屏幕点 = T + s · R(θ) · 世界点。transform 写 translate scale rotate 的顺序，
  // CSS 是从右往左应用，正好等于这个式子。改顺序会让旋转中心跑到左上角。
  function applyView() {
    world.style.transform =
      `translate(${tx}px,${ty}px) scale(${scale}) rotate(${rotDeg}deg)`;
  }

  function rotRad() { return (rotDeg * Math.PI) / 180; }

  /** 屏幕坐标 -> 世界（像素空间）坐标，旋转和平移都要反解 */
  function screenToWorld(sx, sy) {
    const dx = (sx - tx) / scale;
    const dy = (sy - ty) / scale;
    const c = Math.cos(rotRad()), s = Math.sin(rotRad());
    return { x: c * dx + s * dy, y: -s * dx + c * dy };
  }

  /** 世界（像素空间）坐标 -> 屏幕坐标 */
  function worldToScreen(wx, wy) {
    const c = Math.cos(rotRad()), s = Math.sin(rotRad());
    return { x: tx + scale * (c * wx - s * wy), y: ty + scale * (s * wx + c * wy) };
  }

  /** 旋转后的世界包围盒：fitView 必须按它算，否则转到 45° 时图会被裁掉两个角 */
  function worldAABB() {
    if (!box) return null;
    const c = Math.cos(rotRad()), s = Math.sin(rotRad());
    const corners = [
      [box.minX, box.minY],
      [box.minX + box.width, box.minY],
      [box.minX, box.minY + box.height],
      [box.minX + box.width, box.minY + box.height],
    ];
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const [x, y] of corners) {
      const rx = c * x - s * y, ry = s * x + c * y;
      minX = Math.min(minX, rx); maxX = Math.max(maxX, rx);
      minY = Math.min(minY, ry); maxY = Math.max(maxY, ry);
    }
    return { minX, minY, width: maxX - minX, height: maxY - minY };
  }

  function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }

  function fitView() {
    const bb = worldAABB();
    if (!bb || !bb.width || !bb.height) return;
    const r = stage.getBoundingClientRect();
    fit = Math.min(r.width / bb.width, r.height / bb.height) * 0.9;
    scale = fit;
    tx = (r.width - bb.width * fit) / 2 - bb.minX * fit;
    ty = (r.height - bb.height * fit) / 2 - bb.minY * fit;
    applyView();
    redrawAll();
  }

  /**
   * 设置旋转角，保持屏幕中心对应的地图位置不动。
   * 不这么做的话，滑块一拖图就会甩出去 —— 因为 rotate 是绕 world 原点（左上角）转的。
   */
  function setRotation(deg) {
    const next = ((Number(deg) % 360) + 360) % 360;
    if (next === rotDeg) return;
    const r = stage.getBoundingClientRect();
    const cx = r.width / 2, cy = r.height / 2;
    // 旋转前中心点对应的世界坐标
    const w = screenToWorld(cx, cy);
    rotDeg = next;
    const c = Math.cos(rotRad()), s = Math.sin(rotRad());
    tx = cx - scale * (c * w.x - s * w.y);
    ty = cy - scale * (s * w.x + c * w.y);
    applyView();
    redrawAll();
    syncRotUI();
    saveRotation();
  }

  function syncRotUI() {
    const el = $('#rot');
    const lab = $('#rot-val');
    const d = Math.round(rotDeg) % 360;
    if (el) el.value = String(d);
    if (lab) lab.textContent = d + '°';
  }

  // 每张图单独记角度（跟桌面端一致）：换图回来还是你上次转到的方向
  function saveRotation() {
    if (!cur) return;
    try {
      const raw = localStorage.getItem('aq.m.rot');
      const all = raw ? JSON.parse(raw) : {};
      all[cur.id] = Math.round(rotDeg * 10) / 10;
      localStorage.setItem('aq.m.rot', JSON.stringify(all));
    } catch {}
  }

  function loadRotation(mapId) {
    try {
      const raw = localStorage.getItem('aq.m.rot');
      const all = raw ? JSON.parse(raw) : {};
      const v = Number(all[mapId]);
      return Number.isFinite(v) ? ((v % 360) + 360) % 360 : 0;
    } catch { return 0; }
  }

  /** 主角 = 房间里第一个有位置的队友（单人使用时就是电脑） */
  function lead() {
    let best = null;
    for (const p of peers.values()) {
      if (!p.pos || p.pos.map !== (cur && cur.id)) continue;
      if (!best || (p.pos.ts || 0) > (best.pos.ts || 0)) best = p;
    }
    return best;
  }

  function centerOn(p) {
    if (!p || !p.pos || !proj) return;
    const r = stage.getBoundingClientRect();
    const q = proj.project(p.pos.x, p.pos.z);
    const c = Math.cos(rotRad()), s = Math.sin(rotRad());
    tx = r.width / 2 - scale * (c * q.x - s * q.y);
    ty = r.height * 0.55 - scale * (s * q.x + c * q.y);
    applyView();
  }

  // ---------------------------------------------------------------- 绘制
  // 分两层：任务/标点一层，人一层。位置每秒刷好几次，而任务点只在勾任务时变 ——
  // 混在一起的话每刷一次位置就要重建几百个多边形，手机顶不住。
  let marksG = null;
  let peerG = null;
  let marksDirty = true;   // 只有 marks 变了 / 缩放变了才重建那层

  /** 准星标点：光晕圈 + 十字刻线 + 中心点，手机/电脑所有 pin 共用一套样式 */
  function drawCrosshair(x, y, color, k) {
    const g = document.createElementNS(NS, 'g');
    g.setAttribute('transform', `translate(${x} ${y})`);
    const halo = document.createElementNS(NS, 'circle');
    halo.setAttribute('r', String(14 * k));
    halo.setAttribute('fill', color);
    halo.setAttribute('fill-opacity', '0.14');
    halo.setAttribute('stroke', color);
    halo.setAttribute('stroke-width', String(1.5 * k));
    g.appendChild(halo);
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const tick = document.createElementNS(NS, 'line');
      tick.setAttribute('x1', String(dx * 8 * k)); tick.setAttribute('y1', String(dy * 8 * k));
      tick.setAttribute('x2', String(dx * 13 * k)); tick.setAttribute('y2', String(dy * 13 * k));
      tick.setAttribute('stroke', color);
      tick.setAttribute('stroke-width', String(1.8 * k));
      tick.setAttribute('stroke-linecap', 'round');
      g.appendChild(tick);
    }
    const dot = document.createElementNS(NS, 'circle');
    dot.setAttribute('r', String(3 * k));
    dot.setAttribute('fill', color);
    dot.setAttribute('stroke', '#0b0e13');
    dot.setAttribute('stroke-width', String(1.2 * k));
    g.appendChild(dot);
    marksG.appendChild(g);
  }

  /** 地图旋转了，但文字要始终正向：给文字加反向旋转抵消 world 的 rotate(rotDeg) */
  function keepUpright(el, x, y) {
    if (rotDeg) el.setAttribute('transform', `rotate(${-rotDeg} ${x.toFixed(1)} ${y.toFixed(1)})`);
    return el;
  }

  function drawMarks() {
    if (!marksG || !proj || !cur) return;
    marksG.replaceChildren();
    const k = 1 / Math.max(0.25, scale);

    if (marksData.map === cur.id) {
      for (const it of marksData.items || []) {
        const color = it.color || '#fb923c';
        for (const ring of it.zones || []) {
          if (!Array.isArray(ring) || ring.length < 3) continue;
          let d = '';
          for (let i = 0; i < ring.length; i++) {
            const q = proj.project(ring[i][0], ring[i][1]);
            d += (i ? 'L' : 'M') + q.x.toFixed(1) + ' ' + q.y.toFixed(1);
          }
          const path = document.createElementNS(NS, 'path');
          path.setAttribute('d', d + 'Z');
          path.setAttribute('fill', color);
          path.setAttribute('fill-opacity', '0.16');
          path.setAttribute('stroke', color);
          path.setAttribute('stroke-width', String(2 * k));
          path.setAttribute('stroke-opacity', '0.9');
          marksG.appendChild(path);
        }
        for (const sp of it.spots || []) {
          if (!Array.isArray(sp)) continue;
          const q = proj.project(sp[0], sp[1]);
          const c = document.createElementNS(NS, 'circle');
          c.setAttribute('cx', String(q.x));
          c.setAttribute('cy', String(q.y));
          c.setAttribute('r', String(5 * k));
          c.setAttribute('fill', color);
          c.setAttribute('stroke', 'rgba(0,0,0,0.6)');
          c.setAttribute('stroke-width', String(1.2 * k));
          marksG.appendChild(c);
          // 任务名（用户 2026-12-15）：以前只画点不画字，手机上根本不知道这是哪个任务。
          // 名称里带「· 商人」那段砍掉，手机上空间小，只留任务名本身。
          if (it.label) {
            const label = document.createElementNS(NS, 'text');
            label.textContent = String(it.label).split('·')[0].trim().slice(0, 14);
            label.setAttribute('x', String(q.x));
            label.setAttribute('y', String(q.y - 10 * k));
            label.setAttribute('text-anchor', 'middle');
            label.setAttribute('font-size', String(10 * k));
            label.setAttribute('fill', color);
            label.setAttribute('stroke', 'rgba(0,0,0,0.85)');
            label.setAttribute('stroke-width', String(3 * k));
            label.setAttribute('paint-order', 'stroke');
            keepUpright(label, q.x, q.y - 10 * k);
            marksG.appendChild(label);
          }
        }
      }
      } // end if marksData.map

    // 标点：自己的用亮色，队友的按 peer id 上色（和电脑端右键标点 / 队友箭头同一套配色）
    const pins = [];
    if (localPin && localPin.map === cur.id) pins.push({ id: meId || 'me', pin: localPin, mine: true });
    for (const [pid, pin] of peerPins) {
      if (pin && !pin.clear && pin.map === cur.id) pins.push({ id: pid, pin, mine: false });
    }
    for (const item of pins) {
      const q = proj.project(item.pin.x, item.pin.z);
      const color = item.mine ? '#fbbf24' : peerColor(item.id);
      const peer = item.mine ? null : peers.get(item.id);
      const path = Array.isArray(item.pin.path) ? item.pin.path : null;
      // 电脑右键标点带 path（连续多点）：折线 + 每点准星，样式和单点完全一致
      if (path && path.length > 1) {
        const pts = path.map((pp) => proj.project(pp.x, pp.z));
        const d = pts.map((pt, i) => (i ? 'L' : 'M') + pt.x.toFixed(1) + ' ' + pt.y.toFixed(1)).join(' ');
        const poly = document.createElementNS(NS, 'path');
        poly.setAttribute('d', d);
        poly.setAttribute('fill', 'none');
        poly.setAttribute('stroke', color);
        poly.setAttribute('stroke-width', String(1.8 * k));
        poly.setAttribute('stroke-dasharray', `${7 * k} ${5 * k}`);
        poly.setAttribute('opacity', '0.8');
        marksG.appendChild(poly);
        for (const pt of pts) drawCrosshair(pt.x, pt.y, color, k);
      }
      // 队友有位置时画"人 → 点"虚线（和电脑端右键标点同款）
      if (peer && peer.pos && peer.pos.map === cur.id) {
        const pq = proj.project(peer.pos.x, peer.pos.z);
        const line = document.createElementNS(NS, 'line');
        line.setAttribute('x1', String(pq.x));
        line.setAttribute('y1', String(pq.y));
        line.setAttribute('x2', String(q.x));
        line.setAttribute('y2', String(q.y));
        line.setAttribute('stroke', color);
        line.setAttribute('stroke-width', String(1.6 * k));
        line.setAttribute('stroke-dasharray', `${7 * k} ${5 * k}`);
        line.setAttribute('opacity', '0.75');
        marksG.appendChild(line);
      }
      // 手机自己的点改回普通圆点（用户 2026-12-15「改回去」）；队友/电脑的点仍用准星
      if (item.mine) {
        const c = document.createElementNS(NS, 'circle');
        c.setAttribute('cx', String(q.x)); c.setAttribute('cy', String(q.y));
        c.setAttribute('r', String(6 * k));
        c.setAttribute('fill', color);
        c.setAttribute('stroke', 'rgba(0,0,0,0.7)');
        c.setAttribute('stroke-width', String(1.5 * k));
        marksG.appendChild(c);
      } else if (!path || path.length <= 1) {
        drawCrosshair(q.x, q.y, color, k);
      }
      const label = document.createElementNS(NS, 'text');
      label.textContent = item.mine ? '我' : (item.pin.from === 'phone' ? '手机' : '电脑');
      label.setAttribute('x', String(q.x));
      label.setAttribute('y', String(q.y - 12 * k));
      label.setAttribute('text-anchor', 'middle');
      label.setAttribute('font-size', String(11 * k));
      label.setAttribute('fill', color);
      label.setAttribute('stroke', 'rgba(0,0,0,0.8)');
      label.setAttribute('stroke-width', String(3 * k));
      label.setAttribute('paint-order', 'stroke');
      keepUpright(label, q.x, q.y - 12 * k);
      marksG.appendChild(label);
    }
  }

  function drawPeers() {
    if (!peerG || !proj || !cur) return;
    peerG.replaceChildren();
    // 箭头大小不随缩放变：world 已经被 scale 放过了，这里反向缩回去
    const k = 1 / Math.max(0.25, scale);

    for (const p of peers.values()) {
      if (!p.pos || p.pos.map !== cur.id) continue;
      const q = proj.project(p.pos.x, p.pos.z);
      const isLead = p === lead();
      const color = isLead ? '#22d3ee' : '#f472b6';

      const g = document.createElementNS(NS, 'g');
      g.setAttribute('transform', `translate(${q.x} ${q.y})`);

      if (p.pos.hdg != null) {
        const ang = screenAngle(proj, p.pos.hdg);
        const arrow = document.createElementNS(NS, 'path');
        arrow.setAttribute('d', 'M0,-13 L8.5,9 L0,4.5 L-8.5,9 Z');
        arrow.setAttribute('fill', color);
        arrow.setAttribute('stroke', 'rgba(0,0,0,0.55)');
        arrow.setAttribute('stroke-width', String(1.5 * k));
        arrow.setAttribute('transform', `rotate(${ang + 90}) scale(${k})`);
        g.appendChild(arrow);
      } else {
        const dot = document.createElementNS(NS, 'circle');
        dot.setAttribute('r', String(6 * k));
        dot.setAttribute('fill', color);
        dot.setAttribute('stroke', 'rgba(0,0,0,0.55)');
        dot.setAttribute('stroke-width', String(1.5 * k));
        g.appendChild(dot);
      }

      // 名字：跟箭头一起反缩放，字号恒定
      const label = document.createElementNS(NS, 'text');
      label.textContent = p.nick || '';
      label.setAttribute('x', '0');
      label.setAttribute('y', String(-20 * k));
      label.setAttribute('text-anchor', 'middle');
      label.setAttribute('font-size', String(12 * k));
      label.setAttribute('fill', color);
      label.setAttribute('stroke', 'rgba(0,0,0,0.75)');
      label.setAttribute('stroke-width', String(3 * k));
      label.setAttribute('paint-order', 'stroke');
      if (rotDeg) label.setAttribute('transform', `rotate(${-rotDeg})`);  // 名字始终正向
      g.appendChild(label);

      peerG.appendChild(g);
    }
  }

  function draw() {
    if (marksDirty) { drawMarks(); marksDirty = false; }
    drawPeers();
  }

  /** 缩放/旋转变了：两层都要重画（元素大小是按 1/scale 算的） */
  function redrawAll() {
    marksDirty = true;
    draw();
  }

  // ---------------------------------------------------------------- 地图
  function layerNames() {
    if (!cur) return { base: null, extra: [] };
    const extra = (cur.layers || []).map((l) => l.svgLayer || l.name).filter(Boolean);
    return { base: cur.svgLayer || null, extra };
  }

  /** 切层：基础层永远显示，目标层叠上去，其余隐藏；装饰组（不在名单里）一直画。 */
  function applyFloor(target) {
    if (!svgEl) return;
    const { base, extra } = layerNames();
    const known = new Set([base, ...extra].filter(Boolean));
    if (!known.size) return;
    for (const g of svgEl.children) {
      if (String(g.tagName).toLowerCase() !== 'g') continue;
      const name = g.getAttribute('data-layer') || g.id;
      if (!name || !known.has(name)) continue;
      const show = name === base || name === target;
      g.style.display = show ? '' : 'none';
    }
  }

  function buildFloorSel() {
    const { base, extra } = layerNames();
    const list = [base, ...extra].filter(Boolean);
    if (list.length <= 1) { floorSel.classList.add('hide'); floorSel.innerHTML = ''; return; }
    floorSel.classList.remove('hide');
    floorSel.innerHTML = '';
    for (const name of list) {
      const o = document.createElement('option');
      o.value = name;
      o.textContent = name === base ? `${name}（底层）` : name;
      floorSel.appendChild(o);
    }
    floorSel.value = base;
  }

  async function loadMap(m) {
    cur = m;
    proj = makeProjection(m);
    box = placementOf(m, proj);
    svgEl = null;
    rotDeg = loadRotation(m.id);   // 每张图单独记的角度（跟桌面端一致）
    syncRotUI();
    while (world.firstChild) world.removeChild(world.firstChild);

    const host = document.createElement('div');
    host.className = 'layer';
    host.style.cssText =
      `left:${box.minX}px;top:${box.minY}px;width:${box.width}px;height:${box.height}px;`;
    world.appendChild(host);

    const ov = document.createElementNS(NS, 'svg');
    ov.setAttribute('class', 'overlay');
    marksG = document.createElementNS(NS, 'g');
    peerG = document.createElementNS(NS, 'g');
    ov.appendChild(marksG);
    ov.appendChild(peerG);
    world.appendChild(ov);
    overlay = ov;
    marksDirty = true;

    buildFloorSel();

    if (!m.hasSvg) {
      showTip('这张图只有瓦片底图，手机上暂时看不了，先用电脑看');
      fitView();
      return;
    }

    try {
      const res = await fetch(`map/${encodeURIComponent(m.svg)}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const text = await res.text();
      const doc = new DOMParser().parseFromString(text, 'image/svg+xml');
      if (doc.querySelector('parsererror')) throw new Error('SVG 解析失败');
      const svg = doc.documentElement;
      svg.setAttribute('width', String(box.width));
      svg.setAttribute('height', String(box.height));
      svg.removeAttribute('style');
      host.appendChild(svg);
      svgEl = svg;
      applyFloor(floorSel.value || layerNames().base);
      hideTip();
    } catch (e) {
      showTip(`底图加载失败：${(e && e.message) || e}`);
    }
    fitView();
  }

  function selectMap(id, opts) {
    const m = maps.find((x) => x.id === id);
    if (!m || (cur && cur.id === id)) return;
    if (!opts || !opts.auto) manualMap = true;
    mapSel.value = id;
    try { localStorage.setItem('aq.m.map', id); } catch {}
    loadMap(m);
  }

  function buildMapSel() {
    mapSel.innerHTML = '';
    for (const m of maps) {
      const o = document.createElement('option');
      o.value = m.id;
      o.textContent = m.name + (m.hasSvg ? '' : '（无矢量图）');
      mapSel.appendChild(o);
    }
  }

  // ---------------------------------------------------------------- 提示
  let tipTimer = 0;
  function showTip(msg, ms) {
    tipEl.textContent = msg;
    tipEl.classList.remove('hide');
    clearTimeout(tipTimer);
    if (ms !== 0) tipTimer = setTimeout(hideTip, ms || 4000);
  }
  function hideTip() {
    clearTimeout(tipTimer);
    tipEl.classList.add('hide');
  }

  // ---------------------------------------------------------------- 手势
  const pointers = new Map();
  let lastDist = 0, lastMid = null;

  // 长按标点：按住 650ms 且没怎么移动 -> 在这个位置标一个点并发给电脑。
  // 阈值 10px 是手指自然抖动和"我真的在拖图"之间的分界，再小就拖不动图了。
  let pressTimer = 0;
  let pressAt = null;
  let pressMoved = false;

  function doLongPress(sx, sy) {
    if (!cur || !proj) return;
    const w = screenToWorld(sx, sy);
    const g = proj.unproject(w.x, w.y);
    if (!Number.isFinite(g.x) || !Number.isFinite(g.z)) return;

    localPin = { map: cur.id, x: +g.x.toFixed(2), z: +g.z.toFixed(2) };
    marksDirty = true;
    syncPinBtn();
    draw();
    // 走房间协议的新 pin 消息（不再是 anno 假装的"小圆圈"）。
    // 电脑端会画成和右键标点一样的样式，其他队友也按各自客户端的配色看到同一个点。
    send({ t: 'pin', map: localPin.map, x: localPin.x, z: localPin.z, from: 'phone' });
    showTip('已标点，队友也能看到', 1600);
  }

  function distOf() {
    const a = [...pointers.values()];
    if (a.length < 2) return 0;
    return Math.hypot(a[0].x - a[1].x, a[0].y - a[1].y);
  }
  function midOf() {
    const a = [...pointers.values()];
    if (a.length < 2) return null;
    return { x: (a[0].x + a[1].x) / 2, y: (a[0].y + a[1].y) / 2 };
  }

  stage.addEventListener('pointerdown', (e) => {
    if (e.target.closest('select')) return;
    stage.setPointerCapture(e.pointerId);
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.size === 1) {
      follow = false;
      // 长按标点：按住不动 650ms 就标一个点（移动超过 10px 视为拖图，取消）
      pressAt = { x: e.clientX, y: e.clientY };
      pressMoved = false;
      clearTimeout(pressTimer);
      pressTimer = setTimeout(() => {
        // 一次按下只标一个点（用户 2026-12-15）：标完清标记，抬手才能再标下一个
        if (!pressMoved && pressAt) { doLongPress(pressAt.x, pressAt.y); pressAt = null; }
      }, 650);
    } else {
      clearTimeout(pressTimer);
      pressAt = null;
    }
    lastDist = distOf();
    lastMid = midOf();
    stage.classList.add('dragging');
  });

  stage.addEventListener('pointermove', (e) => {
    const prev = pointers.get(e.pointerId);
    if (!prev) return;
    const p = { x: e.clientX, y: e.clientY };
    pointers.set(e.pointerId, p);

    if (pointers.size === 1) {
      if (pressAt && Math.hypot(p.x - pressAt.x, p.y - pressAt.y) > 10) {
        pressMoved = true;
        clearTimeout(pressTimer);
      }
      tx += p.x - prev.x;
      ty += p.y - prev.y;
      applyView();
      return;
    }

    clearTimeout(pressTimer);
    pressAt = null;
    const d = distOf();
    const mid = midOf();
    if (!mid) return;
    if (lastDist > 0 && d > 0) {
      const next = clamp(scale * (d / lastDist), fit * 0.4, fit * 14);
      const kk = next / scale;
      tx = mid.x - (mid.x - tx) * kk;
      ty = mid.y - (mid.y - ty) * kk;
      scale = next;
    }
    if (lastMid) {
      tx += mid.x - lastMid.x;
      ty += mid.y - lastMid.y;
    }
    lastDist = d;
    lastMid = mid;
    applyView();
    // 缩放/平移只动 CSS transform（合成器干的，丝滑）。标记大小是按 1/scale 反算的，
    // 每帧重建全部 DOM 会卡 —— 改为松手后重建一次（放大途中元素跟着一起放大，松手校正）。
  });

  function endPointer(e) {
    clearTimeout(pressTimer);
    pressAt = null;
    pointers.delete(e.pointerId);
    lastDist = distOf();
    lastMid = midOf();
    if (!pointers.size) {
      stage.classList.remove('dragging');
      redrawAll();   // 松手后按最终 scale 重建标记，修正放大途中的尺寸偏差
    }
  }
  stage.addEventListener('pointerup', endPointer);
  stage.addEventListener('pointercancel', endPointer);

  // 桌面浏览器调试用（手机上用不到，但少了它我没法在电脑上先验一遍）
  stage.addEventListener('wheel', (e) => {
    e.preventDefault();
    follow = false;
    const next = clamp(scale * (e.deltaY < 0 ? 1.12 : 1 / 1.12), fit * 0.4, fit * 14);
    const kk = next / scale;
    tx = e.clientX - (e.clientX - tx) * kk;
    ty = e.clientY - (e.clientY - ty) * kk;
    scale = next;
    applyView();
    clearTimeout(wheelRedrawTimer);
    wheelRedrawTimer = setTimeout(redrawAll, 120);  // 滚轮连续滚动时等停了再重建
  }, { passive: false });

  /** 取消按钮只在自己标过点之后出现 —— 空按钮摆在那儿没人会懂 */
  function syncPinBtn() {
    const b = $('#clear-pin');
    if (b) b.classList.toggle('hidden', !localPin);
  }

  // 横竖屏切换：默认横屏（用户 2026-12-15）。portrait 类由 CSS 决定整套控件布局。
  function applyOrient(portrait) {
    document.body.classList.toggle('portrait', !!portrait);
    const btn = $('#orient');
    if (btn) btn.textContent = portrait ? '▭' : '▯';
    try { localStorage.setItem('aq.m.portrait', portrait ? '1' : '0'); } catch {}
  }
  let portrait0 = false;
  try { portrait0 = localStorage.getItem('aq.m.portrait') === '1'; } catch {}
  applyOrient(portrait0);
  $('#orient')?.addEventListener('click', () => {
    applyOrient(!document.body.classList.contains('portrait'));
    redrawAll();
  });

  $('#clear-pin')?.addEventListener('click', () => {
    if (!localPin) return;
    localPin = null;
    marksDirty = true;
    syncPinBtn();
    draw();
    send({ t: 'pin', clear: true });
    showTip('已取消标点', 1200);
  });

  $('#recenter').addEventListener('click', () => {
    follow = true;
    const p = lead();
    if (p) { centerOn(p); draw(); }
    else { fitView(); }
  });

  // 旋转条：拖到哪转到哪。角度按图存在 localStorage（见 saveRotation），
  // 跟桌面端"每张地图单独记角度"是同一个约定。
  const rotEl = $('#rot');
  if (rotEl) rotEl.addEventListener('input', () => setRotation(Number(rotEl.value)));

  // ---------------------------------------------------------------- 桌面端标记
  // 任务点 / 右键标点走 HTTP 轮询（低频，1.5 秒一次够），位置走 WS（高频）。
  // 两类数据两条路，别把几百个多边形塞进每秒几帧的位置消息里。
  let marksTimer = 0;
  let marksSig = '';

  async function pollMarks() {
    try {
      const res = await fetch('api/marks', { cache: 'no-store' });
      const data = await res.json();
      if (!data || !data.ok) return;
      const sig = `${data.at}|${data.map}|${(data.items || []).length}|${data.pin && data.pin.path ? data.pin.path.length : 0}`;
      if (sig === marksSig) return;
      marksSig = sig;
      marksData = { map: data.map || '', items: data.items || [], pin: data.pin || null };
      marksDirty = true;
      draw();
    } catch {}
  }

  function startMarksPoll() {
    clearInterval(marksTimer);
    pollMarks();
    marksTimer = setInterval(pollMarks, 1500);
  }

  // 手机切到后台就别轮询了（省电；回来立刻补一次）
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) clearInterval(marksTimer);
    else startMarksPoll();
  });

  mapSel.addEventListener('change', () => selectMap(mapSel.value));
  floorSel.addEventListener('change', () => applyFloor(floorSel.value));

  // ---------------------------------------------------------------- 连接
  function setStat(text, cls) {
    stat.textContent = text;
    stat.className = 'stat' + (cls ? ' ' + cls : '');
  }

  function send(obj) {
    if (!ws || ws.readyState !== 1) return false;
    try { ws.send(JSON.stringify(obj)); return true; } catch { return false; }
  }

  function myPid() {
    let id = '';
    try { id = localStorage.getItem('aq.m.pid') || ''; } catch {}
    if (!/^[A-Za-z0-9_-]{4,40}$/.test(id)) {
      id = 'm' + Math.random().toString(36).slice(2, 10);
      try { localStorage.setItem('aq.m.pid', id); } catch {}
    }
    return id;
  }

  function upsertPeer(p) {
    if (!p || !p.id) return;
    const old = peers.get(p.id) || {};
    peers.set(p.id, { ...old, ...p, pos: p.pos || old.pos || null });
  }

  function onMessage(ev) {
    let m;
    try { m = JSON.parse(ev.data); } catch { return; }

    switch (m.t) {
      case 'welcome': {
        meId = m.self && m.self.id;
        peers.clear();
        for (const p of m.peers || []) upsertPeer(p);
        // 队友已经标好的点：进房那一刻就要看到，不等他再标第二次
        peerPins.clear();
        for (const p of m.peers || []) if (p && p.id && p.pin) peerPins.set(p.id, p.pin);
        setStat(`已连接 · ${peers.size + 1} 人`, 'on');
        // 优先跟随房间里已在某张图的队友（单人使用时就是电脑）
        const leadMap = [...peers.values()].find((p) => p.map);
        if (leadMap && !manualMap) selectMap(leadMap.map, { auto: true });
        else if (!cur) {
          let saved = '';
          try { saved = localStorage.getItem('aq.m.map') || ''; } catch {}
          selectMap(saved || (maps.find((x) => x.hasSvg) || maps[0] || {}).id, { auto: true });
        }
        draw();
        break;
      }
      case 'peer-join':
        upsertPeer(m.peer);
        if (m.peer && m.peer.id && m.peer.pin) peerPins.set(m.peer.id, m.peer.pin);
        setStat(`已连接 · ${peers.size + 1} 人`, 'on');
        if (m.peer && m.peer.map && !manualMap && (!cur || cur.id !== m.peer.map)) {
          selectMap(m.peer.map, { auto: true });
        }
        draw();
        break;
      case 'peer-left':
        if (m.id) { peers.delete(m.id); peerPins.delete(m.id); }
        setStat(`已连接 · ${peers.size + 1} 人`, 'on');
        draw();
        break;
      case 'peer-map': {
        const p = peers.get(m.id);
        if (p) { p.map = m.map; p.pos = null; }
        if (!manualMap && m.map && (!cur || cur.id !== m.map)) selectMap(m.map, { auto: true });
        draw();
        break;
      }
      case 'peer-pos': {
        const p = peers.get(m.id);
        if (!p) break;
        p.pos = { map: m.map, x: m.x, z: m.z, hdg: m.hdg, ts: m.ts };
        p.map = m.map;
        if (!cur || cur.id !== m.map) {
          if (!manualMap) selectMap(m.map, { auto: true });
          break;
        }
        draw();
        if (follow) { centerOn(p); }
        break;
      }
      case 'peer-reset': {
        const p = peers.get(m.id);
        if (p) p.pos = null;
        draw();
        break;
      }
      case 'peer-pin': {
        // 队友右键/长按标的点：按 id 存，颜色由 peerColor(id) 算（和电脑端一致）
        if (!m.id) break;
        if (m.clear === true) peerPins.delete(m.id);
        else peerPins.set(m.id, { map: m.map, x: m.x, z: m.z, ts: m.ts, from: m.from });
        marksDirty = true;
        draw();
        break;
      }
      case 'err':
        showTip(m.msg || '服务端拒绝连接', 6000);
        setStat('连接被拒', 'off');
        break;
      default:
        break;
    }
  }

  function connect() {
    if (!ROOM_KEY) {
      setStat('缺少房间参数', 'off');
      showTip('这个地址不完整（没有房间号）。请在电脑上重新扫码。', 0);
      return;
    }
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    setStat('连接中');
    try {
      ws = new WebSocket(`${proto}://${location.host}/ws`);
    } catch (e) {
      setStat('连不上', 'off');
      return;
    }

    ws.onopen = () => {
      send({ t: 'hello', v: 2, room: ROOM_KEY, nick: NICK, pid: myPid() });
    };
    ws.onmessage = onMessage;
    ws.onerror = () => setStat('连接出错', 'off');
    ws.onclose = () => {
      setStat('已断开，重连中', 'off');
      peers.clear();
      draw();
      const now = Date.now();
      if (now - reconnectAt > 1200) {
        reconnectAt = now;
        setTimeout(connect, 1500);
      }
    };
  }

  // ---------------------------------------------------------------- 启动
  async function boot() {
    try {
      const res = await fetch('api/maps', { cache: 'no-store' });
      const data = await res.json();
      maps = Array.isArray(data.maps) ? data.maps : [];
    } catch (e) {
      showTip('地图清单加载失败，检查是否还连着电脑', 0);
      maps = [];
    }
    if (!maps.length) {
      setStat('没有可用地图', 'off');
      return;
    }
    buildMapSel();
    // 先渲染一张，避免白屏等 WS
    let saved = '';
    try { saved = localStorage.getItem('aq.m.map') || ''; } catch {}
    const first = maps.find((x) => x.id === saved && x.hasSvg) || maps.find((x) => x.hasSvg) || maps[0];
    await loadMap(first);
    mapSel.value = first.id;
    connect();
    startMarksPoll();
  }

  window.addEventListener('resize', () => {
    // 横竖屏切换后 fit 值变了，重新算一次（但别把用户当前的缩放重置掉）。
    // 用旋转后的包围盒：转到 45° 时按原尺寸算会偏大，图会被裁角。
    const bb = worldAABB();
    if (!bb) return;
    const r = stage.getBoundingClientRect();
    fit = Math.min(r.width / bb.width, r.height / bb.height) * 0.9;
    applyView();
    redrawAll();
  });

  boot();
})();
