#!/usr/bin/env node
/**
 * 任务侧边栏验收（CDP 合成事件 + DOM 断言，全程不动系统鼠标/键盘）。
 *
 * 覆盖：
 *   1) 数据加载：任务库规模、中文商人下拉
 *   2) 列表：按"商人 -> 阶段"分组（阶段顺序必须递增），行数受筛选影响
 *   3) 搜索：任务名命中、目标文字命中（"医疗"这类只出现在目标描述里的词）
 *   4) 勾选 -> 地图图层真的画出来了（polygon/中心点/刷新点），取消勾选后清掉
 *   5) 勾选写进配置（长期保留），楼层切换不炸
 *   6) 结束前把配置原样写回，并截屏到 test-artifacts/
 *
 * 用法:
 *   npx electron . --remote-debugging-port=9222
 *   node tools/verify-quests.js [--port=9222]
 */
const fs = require('fs');
const path = require('path');

const arg = (n, d) => {
  const a = process.argv.find((x) => x.startsWith(`--${n}`));
  return a && a.includes('=') ? a.split('=')[1] : d;
};
const PORT = Number(arg('port', 9222));
const ART = path.join(__dirname, '..', 'test-artifacts');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function targets() {
  const r = await fetch(`http://127.0.0.1:${PORT}/json/list`);
  return r.json();
}

function cdp(wsUrl, calls) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let id = 0;
    const pending = new Map();
    const results = [];
    ws.onopen = async () => {
      for (const [method, params] of calls) {
        const myId = ++id;
        const p = new Promise((res) => pending.set(myId, res));
        ws.send(JSON.stringify({ id: myId, method, params }));
        results.push(await p);
      }
      ws.close();
      resolve(results.map((m) => {
        const r = m && m.result;
        if (r && r.exceptionDetails) {
          const d = r.exceptionDetails;
          return { __error: (d.exception && (d.exception.description || d.exception.value)) || d.text };
        }
        if (r && r.data) return r.data;
        return r && 'result' in r ? r.result.value : m;
      }));
    };
    ws.onerror = (e) => reject(new Error('ws error ' + (e.message || '')));
    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && pending.has(msg.id)) pending.get(msg.id)(msg);
    };
  });
}

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: !!ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
}

(async () => {
  const list = await targets();
  const mapTarget = list.find((t) => t.url.endsWith('/map.html'));
  if (!mapTarget) throw new Error('未找到主窗口（用 --remote-debugging-port 启动了吗？）');
  const wsUrl = mapTarget.webSocketDebuggerUrl;
  const ev = (expr) => cdp(wsUrl, [['Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }]]).then((r) => r[0]);
  const shot = async (file) => {
    const data = await cdp(wsUrl, [['Page.captureScreenshot', { format: 'png' }]]);
    if (typeof data[0] === 'string') {
      fs.mkdirSync(ART, { recursive: true });
      fs.writeFileSync(path.join(ART, file), Buffer.from(data[0], 'base64'));
      console.log(`      截图 -> test-artifacts/${file}`);
    }
  };

  const cfg0 = await ev('window.api.getConfig()');
  const questCfg0 = cfg0 && cfg0.quests ? cfg0.quests : null;
  const mode0 = await ev(`(window.__quest && window.__quest.progressMode) || 'regular'`);
  const checked0 = questCfg0 && questCfg0.byMode && questCfg0.byMode[mode0]
    ? (questCfg0.byMode[mode0].checked || []).length : 0;
  console.log(`原配置: ${mode0} 的 quests.byMode[${mode0}].checked=${checked0} 个`);

  let checkedId = null;
  let origMap = null;
  let toggles0 = null;
  try {
    // 先重载一次：保证跑的是磁盘上的当前代码（改完渲染层不用重启应用）
    await ev('location.reload()');
    await sleep(3500);
    const loaded = await ev(`(async () => {
      for (let i = 0; i < 60; i++) {
        if (window.__quest && window.__quest.dump && window.__view && window.__view.detail) return true;
        await new Promise((r) => setTimeout(r, 200));
      }
      return false;
    })()`);
    if (!loaded) console.log('      警告：重载后等待初始化超时，继续跑（可能会失败）');
    // 验收过程会切来切去，先记下当前地图，结束时还原
    origMap = await ev(`window.__view && window.__view.detail ? window.__view.detail.key : null`);

    // 抓运行时报错（我改动的代码一旦抛异常，这里能看到）
    await ev(`(() => { if (!window.__errs) { window.__errs = []; const oe = console.error;
      console.error = (...a) => { try { window.__errs.push(a.map((x) => (x && x.message) || String(x)).join(' ')); } catch {} oe(...a); }; } return true; })()`);

    // ---------- 0) 出厂筛选：一个都不选 ----------
    // 用户原话（2026-11-11）："软件默认任务过滤应该是一个不选"。
    // 以前 本图/有地点/已勾选 出厂全开，新装打开就是"还没有勾选任何任务"的空列表。
    const filters0 = await ev(`(() => {
      const chip = (id) => {
        const el = document.querySelector(id);
        return el ? el.classList.contains('active') : null;
      };
      const ui = window.__quest.ui;
      return {
        map: chip('#qc-map'), loc: chip('#qc-loc'), checked: chip('#qc-checked'),
        done: chip('#qc-done'), ignored: chip('#qc-ignored'), kill: chip('#qc-kill'),
        ui: { mapOnly: ui.mapOnly, locationOnly: ui.locationOnly, checkedOnly: ui.checkedOnly },
        rows: document.querySelectorAll('#quest-list .quest-row').length,
        stat: (document.getElementById('quest-stat') || {}).textContent || '',
      };
    })()`);
    check('出厂筛选一个都不选（本图 / 有地点 / 已勾选 都没亮）',
      !!filters0 && filters0.map === false && filters0.loc === false && filters0.checked === false
        && filters0.ui.mapOnly === false && filters0.ui.locationOnly === false && filters0.ui.checkedOnly === false,
      JSON.stringify(filters0 && filters0.ui));
    check('打开就是完整任务库（列表不是空的、也不是"还没有勾选任何任务"）',
      !!filters0 && filters0.rows > 0 && !/还没有勾选任何任务/.test(filters0.stat),
      filters0 ? `${filters0.rows} 行 / ${filters0.stat}` : '');

    // 先归零：验收自己从"干净状态"开始（否则上一次运行留下的勾选会让断言翻车）。
    // 「已勾」筛选按当前状态有条件地关掉 —— 出厂已经不开了，但老存档可能还开着，
    // 而"只看已勾"= 列表空着。以前写的是 `c.click(); c.click();`
    // —— 状态本来就开着时两次点击互相抵消、等于没点，于是后面所有依赖"列表里有行"的断言
    // 整片红（排查过一次：`filtered` 恒为 0，`#quest-stat` 显示"本图 0 个"）。
    await ev(`(() => {
      window.__quest.checked.clear();
      const c = document.querySelector('#qc-checked');
      if (c.classList.contains('active')) c.click();
      return window.__quest.checked.size;
    })()`);
    await sleep(700); // 等渲染层的防抖保存落盘

    // ---------- 1) 数据加载 ----------
    const ready = await ev(`(async () => {
      const q = window.__quest;
      for (let i = 0; i < 60 && !(q && q.dump); i++) await new Promise((r) => setTimeout(r, 200));
      return q && q.dump ? { tasks: q.dump.tasks.length, traders: q.dump.traders.length, maps: Object.keys(q.dump.maps).length } : null;
    })()`);
    check('任务库加载成功', ready && ready.tasks > 400, JSON.stringify(ready));

    const traderOpts = await ev(`document.querySelectorAll('#quest-trader option').length`);
    check('商人下拉有选项', traderOpts >= 10, `${traderOpts} 个`);

    // ---------- 2) 先切一张地图，让"本图"筛选有依据 ----------
    await ev(`window.api.selectMap({ key: 'customs' })`);
    await sleep(1500);
    const mapOk = await ev(`(() => { const v = window.__view; return v && v.detail ? { key: v.detail.key, id: v.detail.id } : null; })()`);
    check('已切到海关（手动选图）', mapOk && mapOk.key === 'customs', JSON.stringify(mapOk));

    // ---------- 3) 分组：按商人平铺（不再有「起始/前期/…」小节的第二层） ----------
    // 以前这里还验"每个商人大组都有阶段小节"、阶段顺序递增。用户后来要求去掉那层小节
    // （见 renderer/map.js 的 questTraderSection 注释），`.quest-stage-head` 已经不存在了，
    // 旧断言在列表非空时必红 —— 换成验"平铺 + 组内按等级从小到大"。
    const groups = await ev(`(() => {
      const q = window.__quest;
      return [...document.querySelectorAll('#quest-list .quest-trader-group')].map((sec) => ({
        trader: sec.querySelector('.quest-trader-name').textContent,
        en: sec.querySelector('.quest-trader-en').textContent,
        count: sec.querySelector('.quest-trader-count').textContent,
        stages: sec.querySelectorAll('.quest-stage-head').length,
        rows: sec.querySelectorAll('.quest-row').length,
        levels: [...sec.querySelectorAll('.quest-row')].map((r) => {
          // 优先读行上的 data-level（questRow 写的）。别回 dump 里 find(id)：
          // 补录层曾经让同一个 id 出现两条，find 永远返回第一条，
          // 于是"列表按等级排好了"也会被读成乱序（2026-11-12 踩过，误报）
          if (r.dataset.level != null && r.dataset.level !== '') return Number(r.dataset.level);
          const t = q.dump.tasks.find((x) => x.id === r.dataset.taskId);
          return t ? Number(t.level) || 0 : -1;
        }),
      }));
    })()`);
    check('列表按商人分组渲染', Array.isArray(groups) && groups.length >= 2, `${groups ? groups.length : 0} 个商人大组`);
    check('商人大组下面直接平铺任务行（不再有「起始/前期/…」小节）',
      groups && groups.length > 0 && groups.every((g) => g.rows >= 1 && g.stages === 0),
      groups ? groups.slice(0, 3).map((g) => `${g.trader}:${g.rows}行/${g.stages}小节`).join(' ') : '');
    const badOrder = (groups || []).filter((g) => g.levels.some((v, k) => k > 0 && v < g.levels[k - 1]));
    check('同一商人内按等级从小到大排（0 级 = 该商人没有等级，排最前）', badOrder.length === 0,
      badOrder.length ? badOrder.map((g) => `${g.trader}:${g.levels.join('/')}`).join(' ') : '');

    // ---------- 4) 搜索（任务名 / 目标文字） ----------
    const before = await ev(`document.querySelectorAll('#quest-list .quest-row').length`);
    await ev(`(() => { const el = document.querySelector('#quest-q'); el.value = '医疗'; el.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
    await sleep(500);
    const search = await ev(`(() => {
      const q = window.__quest;
      const ids = [...document.querySelectorAll('#quest-list .quest-row')].map((r) => r.dataset.taskId);
      const bad = ids.filter((id) => {
        const t = q.dump.tasks.find((x) => x.id === id);
        if (!t) return true;
        return !(String(t.name).includes('医疗') || (t.objectives || []).some((o) => String(o.text || '').includes('医疗')));
      });
      return { rows: ids.length, bad: bad.length, sample: ids.slice(0, 3) };
    })()`);
    check('搜索"医疗"命中的行确实都含关键词（含只出现在目标描述里的）',
      search && search.rows >= 1 && search.bad === 0, JSON.stringify(search));
    check('搜索收窄了列表', search && search.rows < before, `${before} -> ${search ? search.rows : '?'}`);

    await ev(`(() => { const el = document.querySelector('#quest-q'); el.value = ''; el.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
    await sleep(500);
    const cleared = await ev(`document.querySelectorAll('#quest-list .quest-row').length`);
    check('清空搜索后列表恢复', cleared === before, `${cleared} vs ${before}`);

    // ---------- 5) 勾选 -> 地图图层 ----------
    // 注意两个容器是**兄弟节点**、不嵌套：区域面在 `.quest-layer`（g.quest-layer），
    // 地点小框/刷新点圈在 `.quest-mark-layer`（g.quest-mark-layer，层序压在物资点之上）。
    // 以前这里查 `.quest-layer .quest-dot`，永远匹配不到 0 个，连带"点地图上的点弹详情卡"
    // 那几条一起红 —— 选择器要跟着图层拆分走。
    //
    // 先打开「本图」「有地点」：出厂筛选现在是一个都不选（见上面的第 0 节），
    // 列表第一条可能是"别的图上的任务"或"没有地点数据"的任务，勾上也不会画东西。
    // 这一节要验的是"勾选 -> 画到当前地图"，所以自己把条件摆好，别指望出厂值。
    await ev(`(() => {
      const on = (id) => { const c = document.querySelector(id); if (c && !c.classList.contains('active')) c.click(); };
      on('#qc-map'); on('#qc-loc');
      return true;
    })()`);
    await sleep(600);
    checkedId = await ev(`(() => {
      // 不能盲点第一行：任务栏改成按商人顺序排之后，第一行可能只有刷新点、没有区域，
      // 后面几条断言就全错。按内容挑一个**真的有 zone** 的任务。
      const rows = [...document.querySelectorAll('#quest-list .quest-row')];
      const byId = new Map(((window.__quest && window.__quest.dump && window.__quest.dump.tasks) || [])
        .map((t) => [String(t.id), t]));
      const hasZone = (t) => !!t && (t.objectives || []).some((o) => (o.zones || []).length);
      const row = rows.find((r) => hasZone(byId.get(String(r.dataset.taskId)))) || rows[0];
      if (!row) return null;
      row.querySelector('input[type=checkbox]').click();
      return row.dataset.taskId;
    })()`);
    await sleep(600);
    const layer1 = await ev(`(() => {
      const v = window.__view;
      const polys = document.querySelectorAll('.quest-layer polygon');
      const dots = document.querySelectorAll('.quest-mark-layer .quest-dot');
      const spots = document.querySelectorAll('.quest-mark-layer .quest-spot');
      const pts = polys.length ? polys[0].getAttribute('points') : '';
      const finite = pts ? pts.split(' ').every((p) => p.split(',').every((n) => Number.isFinite(Number(n)))) : false;
      const d = dots.length ? dots[0] : null;
      return { checked: window.__quest.checked.size, items: (v.questItems || []).length, polys: polys.length, dots: dots.length, spots: spots.length, finite,
        dotTag: d ? d.tagName : null, dotSize: d ? (d.getAttribute('r') || d.getAttribute('width')) : null };
    })()`);
    check('勾选被记录', layer1 && layer1.checked === 1, JSON.stringify(layer1));
    check('地图上画出了任务区域（多边形坐标有限且成对）', layer1 && layer1.polys >= 1 && layer1.finite, JSON.stringify(layer1));
    check('地点标记是可点的橘色小框（.quest-dot 是 rect 且有尺寸）',
      layer1 && layer1.dots >= 1 && Number(layer1.dotSize) > 0 && layer1.dotTag === 'rect',
      `dots=${layer1 ? layer1.dots : 0} tag=${layer1 ? layer1.dotTag : null} size=${layer1 ? layer1.dotSize : null}`);

    // 任务标记的样式必须和图例里的 swatch 一致：统一橘色半透明（曾经是"每个任务一个颜色 + 实心圆点"，
    // 地图上冒出绿/紫圆点，和图例的橘色框对不上 —— 用户直接截图反馈过）
    const questColors = await ev(`(() => {
      const els = [...document.querySelectorAll('.quest-layer polygon, .quest-mark-layer .quest-dot, .quest-mark-layer .quest-spot')];
      const colors = new Set();
      let translucent = 0;
      for (const e of els) {
        const c = String(e.getAttribute('stroke') || e.getAttribute('fill') || '').toLowerCase();
        if (c) colors.add(c);
        const fo = e.getAttribute('fill-opacity');
        if (fo != null && Number(fo) < 0.9) translucent++;
      }
      return { n: els.length, colors: [...colors], translucent };
    })()`);
    check('任务标记统一用图例的橘色 #f59e0b（不再每个任务一个颜色）',
      questColors && questColors.n > 0 && questColors.colors.length === 1 && questColors.colors[0] === '#f59e0b',
      JSON.stringify(questColors));
    check('任务标记都是半透明的（区域/小框/虚线圈，不是实心圆点）',
      questColors && questColors.translucent === questColors.n, JSON.stringify(questColors));
    await shot('quest-sidebar-checked.png');

    // 点地图上的区域中心点 -> 弹任务详情卡（点开后可再"在侧边栏展开"）
    const clickBack = await ev(`(() => {
      const dot = document.querySelector('.quest-mark-layer .quest-dot');
      if (!dot) return 'no-dot';
      dot.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      return 'ok';
    })()`);
    await sleep(400);
    const focused = await ev(`(() => {
      const c = document.querySelector('#info-card');
      return { cardVisible: !!c && !c.classList.contains('hidden'), title: c && c.querySelector('h4') ? c.querySelector('h4').textContent : null };
    })()`);
    check('点地图上的区域点会弹出任务详情卡', clickBack === 'ok' && focused.cardVisible && focused.title,
      JSON.stringify({ clickBack, focused }));
    await ev(`(() => { const b = document.querySelector('#info-close'); if (b) b.click(); return true; })()`);
    await sleep(200);

    // ---------- 6) 楼层切换 ----------
    await ev(`window.api.setFloor('Second_Floor')`);
    await sleep(600);
    await ev(`window.api.setFloor('auto')`);
    await sleep(400);
    const afterFloor = await ev(`document.querySelectorAll('.quest-layer polygon, .quest-mark-layer .quest-dot').length`);
    check('切换楼层后任务图层仍在（没被清掉）', afterFloor >= 1, `${afterFloor} 个元素`);

    // ---------- 7) 勾选持久化 ----------
    await sleep(700);
    // 勾选按模式分开存（quests.byMode[当前模式].checked，用户 2026-11-12 要求）：
    // 读当前生效模式那一份，别再去读已经不存在的顶层 quests.checked
    const saved = await ev(`window.api.getConfig().then((c) => {
      const mode = (window.__quest && window.__quest.progressMode) || 'regular';
      const by = (c.quests && c.quests.byMode) || {};
      return (by[mode] && by[mode].checked) || [];
    })`);
    check('勾选已写入配置（重启后仍在）', Array.isArray(saved) && saved.includes(checkedId), JSON.stringify(saved));

    // ---------- 8) 取消勾选 -> 图层清空 ----------
    await ev(`(() => { const row = document.querySelector('#quest-list .quest-row[data-task-id="${checkedId}"]'); if (row) row.querySelector('input[type=checkbox]').click(); return true; })()`);
    await sleep(600);
    const layer2 = await ev(`(() => ({ checked: window.__quest.checked.size, items: (window.__view.questItems || []).length, polys: document.querySelectorAll('.quest-layer polygon').length }))()`);
    check('取消勾选后地图上的标记清掉', layer2 && layer2.checked === 0 && layer2.items === 0 && layer2.polys === 0, JSON.stringify(layer2));

    // ---------- 9) 图例图标必须覆盖地图上实际用到的每个图标 ----------
    // 这一步要求"地图上有标记"才有意义：用户可能只开着任务图层（其余组全关），
    // 所以先全开（结束时会连 markerToggles 一起还原），别让验收依赖用户的开关状态。
    const toggles0cfg = cfg0 && cfg0.markerToggles ? cfg0.markerToggles : null;
    toggles0 = toggles0cfg;
    await ev(`(() => { const b = document.querySelector('#legend-all'); if (b) b.click(); return true; })()`);
    await sleep(900);
    const coverage = await ev(`(() => {
      const mapIcons = new Set([...document.querySelectorAll('.mapstage-overlay .map-marker image')].map((e) => (e.getAttribute('href') || '').split('/').pop()));
      const legendIcons = new Set([...document.querySelectorAll('#legend-body img.legend-icon')].map((e) => (e.getAttribute('src') || '').split('/').pop()));
      return { mapIcons: mapIcons.size, legendIcons: legendIcons.size, missing: [...mapIcons].filter((f) => !legendIcons.has(f)) };
    })()`);
    check('地图上用到的每个图标都能在图例里找到（含 Scav 出生点这类同组不同图）',
      coverage && coverage.missing.length === 0 && coverage.mapIcons > 3,
      `${coverage ? coverage.mapIcons : '?'} 种图标 / 图例 ${coverage ? coverage.legendIcons : '?'} 种 / 缺 ${coverage ? coverage.missing.join(',') || '无' : '?'}`);

    const legendRows = await ev(`(() => [...document.querySelectorAll('#legend-body .legend-item')].map((r) => ({
      id: r.querySelector('input').dataset.group,
      name: r.querySelector('.legend-name').textContent,
      icons: [...r.querySelectorAll('img.legend-icon')].map((e) => (e.getAttribute('src') || '').split('/').pop()).join(','),
      swatch: r.querySelector('svg.legend-swatch') ? true : false,
    })))()`);
    const spawnRow = (legendRows || []).find((r) => r.name.includes('出生点'));
    check('"出生点"图例同时给出 PMC 与 Scav 图标', spawnRow && spawnRow.icons.includes('spawn_pmc') && spawnRow.icons.includes('spawn_scav'),
      JSON.stringify(spawnRow || null));

    // "地图上画了什么，图例里就必须有什么"：任务区域/刷新点/玩家/轨迹也要有图例项
    const wantIds = ['quest:zone', 'quest:spot', 'player', 'trail'];
    const haveIds = new Set((legendRows || []).map((r) => r.id));
    check('任务区域/刷新点/玩家/轨迹 都在图例里', wantIds.every((id) => haveIds.has(id)),
      `缺: ${wantIds.filter((id) => !haveIds.has(id)).join(',') || '无'}`);
    const swatchOk = wantIds.every((id) => {
      const r = (legendRows || []).find((x) => x.id === id);
      return r && r.swatch;
    });
    check('这四类用的是内联小图（不是圆点）', swatchOk, JSON.stringify((legendRows || []).filter((r) => wantIds.includes(r.id)).map((r) => `${r.id}:${r.swatch ? 'swatch' : 'dot'}`)));

    // 图例开关必须真的能关掉任务图层（先重新勾一个，否则上一步已经清空了）
    await ev(`(() => {
      // 同上：按内容挑有 zone 的任务，别盲点第一行（按商人排序后第一行可能没有区域）
      const rows = [...document.querySelectorAll('#quest-list .quest-row')];
      const byId = new Map(((window.__quest && window.__quest.dump && window.__quest.dump.tasks) || [])
        .map((t) => [String(t.id), t]));
      const hasZone = (t) => !!t && (t.objectives || []).some((o) => (o.zones || []).length);
      const row = rows.find((r) => hasZone(byId.get(String(r.dataset.taskId)))) || rows[0];
      if (row) row.querySelector('input[type=checkbox]').click();
      return true;
    })()`);
    await sleep(700);
    const polygonsBefore = await ev(`document.querySelectorAll('.quest-layer polygon').length`);
    check('重新勾选后区域又画出来了', polygonsBefore >= 1, `polygons=${polygonsBefore}`);
    const zoneToggle = await ev(`(() => {
      const row = [...document.querySelectorAll('#legend-body .legend-item')].find((r) => r.querySelector('input').dataset.group === 'quest:zone');
      if (!row) return 'missing';
      const box = row.querySelector('input');
      box.click();
      return 'clicked';
    })()`);
    await sleep(500);
    const zoneHidden = await ev(`document.querySelectorAll('.quest-layer polygon').length`);
    check('图例里关掉"任务区域"能真的把区域隐藏', zoneToggle === 'clicked' && zoneHidden === 0, `polygons=${zoneHidden}`);
    await ev(`(() => {
      const row = [...document.querySelectorAll('#legend-body .legend-item')].find((r) => r.querySelector('input').dataset.group === 'quest:zone');
      if (row) row.querySelector('input').click();
      return true;
    })()`);
    await sleep(500);
    const zoneBack = await ev(`document.querySelectorAll('.quest-layer polygon').length`);
    check('再打开能恢复显示', zoneBack >= 1, `polygons=${zoneBack}`);

    // ---------- 10) 点地图上的任务点 -> 详情卡 ----------
    // 确定性挑一个"当前地图有区域"的任务勾上（不要随便点第一行——它可能已经勾着，会被点掉）
    const target = await ev(`(() => {
      const q = window.__quest; const mapId = window.__view.detail.id;
      const t = q.dump.tasks.find((x) => (x.objectives || []).some((o) => (o.zones || []).some((z) => z.map === mapId && z.outline)));
      if (!t) return null;
      q.checked.add(t.id);
      const c = document.querySelector('#qc-checked'); c.click(); c.click();
      return { id: t.id, name: t.name };
    })()`);
    await sleep(800);
    check('准备：已勾选一个"本图有区域"的任务', Boolean(target), JSON.stringify(target));
    const clicked = await ev(`(() => {
      const dot = document.querySelector('.quest-mark-layer .quest-dot');
      if (!dot) return false;
      dot.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      return true;
    })()`);
    await sleep(400);
    const cardState = await ev(`(() => {
      const c = document.querySelector('#info-card');
      if (!c) return null;
      return {
        visible: !c.classList.contains('hidden'),
        title: c.querySelector('h4') ? c.querySelector('h4').textContent : null,
        rows: [...c.querySelectorAll('.row')].map((r) => r.textContent.trim()),
        buttons: [...c.querySelectorAll('.info-actions button')].map((b) => b.textContent),
      };
    })()`);
    const rowText = cardState && cardState.rows ? cardState.rows.join(' | ') : '';
    check('点地图上的任务点会弹出详情卡', clicked && cardState && cardState.visible && cardState.title === (target && target.name),
      JSON.stringify(cardState).slice(0, 260));
    // 灯塔商人的任务 level = 0，卡片故意不写「Lv0」—— 所以这里两种都认
    check('详情卡里有商人/等级/阶段/坐标',
      (/Lv\d+/.test(rowText) || /灯塔商人/.test(rowText)) && /坐标:/.test(rowText), rowText.slice(0, 200));
    check('详情卡里不会出现「Lv0」（0 级 = 这个商人没有等级，不该写出来）',
      !/Lv0\b/.test(rowText), rowText.slice(0, 200));
    check('详情卡有可用的操作按钮', cardState && cardState.buttons.length >= 3, JSON.stringify(cardState && cardState.buttons));
    await shot('quest-card.png');

    // 侧边栏任务行的「详情」按钮：不用先在地图上找到这个任务的标记，也能弹出同一张卡
    const rowTask = await ev(`(() => {
      const btn = document.querySelector('.quest-row .quest-detail-btn');
      if (!btn) return null;
      const row = btn.closest('.quest-row');
      const name = row && row.querySelector('.quest-row-name') ? row.querySelector('.quest-row-name').textContent : '';
      btn.click();
      return name;
    })()`);
    await sleep(700);
    const rowCard = await ev(`(() => {
      const c = document.querySelector('#info-card');
      if (!c || c.classList.contains('hidden')) return null;
      return {
        title: c.querySelector('h4') ? c.querySelector('h4').textContent : null,
        buttons: [...c.querySelectorAll('.info-actions button')].map((b) => b.textContent),
        text: (c.innerText || ''),
      };
    })()`);
    check('侧边栏任务行有「详情」按钮，点它弹出的是同一张任务卡',
      Boolean(rowTask) && rowCard && rowCard.title === rowTask && rowCard.buttons.length >= 3 && /tarkov\.dev/.test(rowCard.text),
      JSON.stringify(rowCard ? { title: rowCard.title, buttons: rowCard.buttons } : null).slice(0, 200));
    check('点行内「详情」不会把这一行展开/收起（事件不冒泡）',
      await ev(`(() => {
        const row = document.querySelector('.quest-row');
        const before = row ? row.querySelectorAll('.quest-detail').length : -1;
        const btn = row ? row.querySelector('.quest-detail-btn') : null;
        if (!btn) return false;
        btn.click();
        return row.querySelectorAll('.quest-detail').length === before;
      })()`), '');
    await shot('quest-row-detail.png');
    // 行内「详情」把卡片换成了"没有坐标"的那张，后面的用例要点 #qc-goto，得先把地图点开的那张换回来
    await ev(`(() => {
      const dot = document.querySelector('.quest-mark-layer .quest-dot');
      if (dot) dot.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      return true;
    })()`);
    await sleep(500);

    // 详情卡的「定位到这里」已按用户要求删除（2026-11-15："失效了"），反向锁住它不再出现
    const gotoBtn = await ev(`!!document.querySelector('#qc-goto')`);
    check('详情卡不再有「定位到这里」按钮', gotoBtn === false, String(gotoBtn));

    // 详情卡上的「在侧边栏展开」已按用户要求删除（2026-11-11），这里反向锁住它不再出现
    const sideBtn = await ev(`!!document.querySelector('#qc-side')`);
    check('详情卡不再有「在侧边栏展开」按钮', sideBtn === false, String(sideBtn));

    // 收起详情卡，避免挡住后面的操作
    await ev(`(() => { const b = document.querySelector('#info-close'); if (b) b.click(); return true; })()`);
    await sleep(300);

    // ---------- 10b) 勾选的任务"位置在别的图"：行上必须有徽标 + 明细里能一键切图 ----------
    // 真实反馈（2026-09-19）：勾了「铁鸟坠落」（位置在森林），但地图停在灯塔/立交桥
    // -> 地图上空的，用户以为任务标记功能坏了。这条把"行上有提示 / 点了能切过去 / 过去了真有标记"锁住。
    // 用户后续要求（2026-11-11，原话）："把任务栏里面的『勾选的xx任务在这张图上没有位置  切到xxx
    // 另有xx个任务公开数据里没有坐标』去掉" —— 列表底部那条常驻横幅删了，
    // 所以这里同时验它**确实不存在**，切图入口改走展开明细里的按钮。
    const other = await ev(`(async () => {
      const q = window.__quest;
      const mapId = window.__view.detail.id;
      const mapsOf = (x) => (x.objectives || []).flatMap((o) => [...(o.zones || []), ...(o.spots || [])]).map((z) => z.map).filter(Boolean);
      const t = q.dump.tasks.find((x) => {
        const ms = mapsOf(x);
        return ms.length && !ms.includes(mapId) && x.objectives.some((o) => (o.zones || []).some((z) => z.outline));
      });
      if (!t) return null;
      q.checked.clear();
      q.checked.add(t.id);
      // 让这一行可见：关掉"本图 / 有地点"筛选，再按任务名搜索
      const chipOff = (id) => { const c = document.querySelector(id); if (c.classList.contains('active')) c.click(); };
      chipOff('#qc-map'); chipOff('#qc-loc');
      const box = document.querySelector('#quest-q');
      box.value = t.name;
      box.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 500));
      const row = document.querySelector('#quest-list .quest-row[data-task-id="' + t.id + '"]');
      return {
        id: t.id, name: t.name, maps: [...new Set(mapsOf(t))], startMap: mapId,
        rowFound: !!row,
        badge: row && row.querySelector('.qbadge.elsewhere') ? row.querySelector('.qbadge.elsewhere').textContent : null,
        nocord: !!(row && row.querySelector('.qbadge.nocord')),
        noLocClass: !!(row && row.classList.contains('no-loc')),
        items: (window.__view.questItems || []).length,
        hintGone: document.getElementById('quest-hint') === null,
        hintLeft: document.querySelectorAll('.quest-hint, .quest-hint-go').length,
      };
    })()`);
    check('准备：已勾选一个"本图没位置、别的图有"的任务', Boolean(other && other.rowFound), JSON.stringify(other && { id: other.id, name: other.name }));
    check('这类任务在本图不画任何标记（这是数据/地图不匹配，不是丢标记）', other && other.items === 0, `items=${other ? other.items : '?'}`);
    check('任务行上有「位置在 XX」徽标并且变淡', other && other.badge && other.noLocClass && !other.nocord,
      JSON.stringify(other && { badge: other.badge, noLoc: other.noLocClass }));
    check('任务栏底部不再有"本图没有位置"的常驻横幅（DOM 里查不到 #quest-hint）',
      other && other.hintGone === true && other.hintLeft === 0,
      JSON.stringify(other && { hintGone: other.hintGone, hintLeft: other.hintLeft }));
    await shot('quest-elsewhere-badge.png');

    // 展开明细也应该写明"位置在别的图"，并且带可点的「切到 XX」按钮
    const detail = await ev(`(async () => {
      const row = document.querySelector('#quest-list .quest-row.no-loc');
      if (!row) return null;
      row.querySelector('.quest-row-main').dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 300));
      const d = row.querySelector('.quest-detail');
      const go = d ? d.querySelector('.quest-obj-none .quest-obj-go') : null;
      return { text: d ? d.textContent.slice(0, 160) : null, goText: go ? go.textContent : null };
    })()`);
    check('展开明细写明"这张图没有该任务的位置"', Boolean(detail && /没有该任务的位置/.test(detail.text)),
      String(detail && detail.text).slice(0, 120));
    check('展开明细里有「切到 XX」按钮（横幅删掉后这是唯一的切图入口）', Boolean(detail && detail.goText),
      JSON.stringify(detail && detail.goText));

    // 点明细里的按钮：真的切到那张图，并且任务标记出现
    await ev(`(() => { const b = document.querySelector('#quest-list .quest-detail .quest-obj-none .quest-obj-go'); if (b) b.click(); return true; })()`);
    // 等地图真的换过去（切图要加载瓦片/详情，1800ms 死等在大图上会不够 —— 实测会停在旧图）
    for (let i = 0; i < 40; i += 1) {
      const id = await ev('window.__view.detail ? window.__view.detail.id : null');
      if (id && id !== other.startMap) break;
      await sleep(200);
    }
    const afterSwitch = await ev(`(() => ({
      mapId: window.__view.detail ? window.__view.detail.id : null,
      mapKey: window.__view.detail ? window.__view.detail.key : null,
      items: (window.__view.questItems || []).length,
      markers: document.querySelectorAll('.quest-mark-layer .quest-dot, .quest-mark-layer .quest-spot').length,
      hintGone: document.getElementById('quest-hint') === null,
      checked: window.__quest.checked.size,
      checkedIds: [...window.__quest.checked].slice(0, 3),
      questItemsRaw: (window.__view.questItems || []).length,
    }))()`);
    check('明细里的"切到 XX"按钮真的换了地图', other && afterSwitch && afterSwitch.mapId !== other.startMap,
      JSON.stringify({ after: afterSwitch, other: other && { name: other.name, maps: other.maps, goText: other.goText } }));
    check('切过去之后任务标记真的画出来了', afterSwitch && (afterSwitch.items >= 1 || afterSwitch.markers >= 1),
      `items=${afterSwitch ? afterSwitch.items : '?'} markers=${afterSwitch ? afterSwitch.markers : '?'}`);
    await shot('quest-elsewhere-switched.png');

    // 收尾：取消勾选 / 清空搜索 / 恢复筛选，别影响后面的步骤
    await ev(`(() => {
      window.__quest.checked.clear();
      const box = document.querySelector('#quest-q'); box.value = ''; box.dispatchEvent(new Event('input', { bubbles: true }));
      const chipOn = (id) => { const c = document.querySelector(id); if (!c.classList.contains('active')) c.click(); };
      chipOn('#qc-map'); chipOn('#qc-loc');
      return true;
    })()`);
    await sleep(600);

    // ---------- 11) 面板收起/展开 ----------
    const panel = await ev(`(() => {
      document.querySelector('#quest-close').click();
      const a = document.querySelector('#quest-panel').classList.contains('collapsed');
      document.querySelector('#btn-quests').click();
      const b = document.querySelector('#quest-panel').classList.contains('collapsed');
      return { afterClose: a, afterToggle: b };
    })()`);
    check('面板可收起 / 再点顶栏按钮展开', panel && panel.afterClose === true && panel.afterToggle === false, JSON.stringify(panel));
  } finally {
    // 配置原样写回（把验收期间的勾选/面板状态恢复）
    // 注意：渲染层的 saveQuestCfg 有 400ms 防抖，必须先等它落盘再写回，
    // 否则刚写回去的设置会被那个延迟保存覆盖掉（上一次就是这么漏出来的）。
    await sleep(800);
    if (questCfg0) {
      await ev(`window.api.setConfig({ quests: ${JSON.stringify(questCfg0)} })`).catch(() => {});
      await sleep(500);
    }
    // 地图也还原（10b 会切到别的图验证"切过去真有标记"）
    if (origMap) {
      await ev(`window.api.selectMap({ key: ${JSON.stringify(origMap)} })`).catch(() => {});
      await sleep(400);
    }
    // 图例开关还原（第 9 步为了验"图标全覆盖"点过全开）
    if (toggles0) {
      await ev(`window.api.setConfig({ markerToggles: ${JSON.stringify(toggles0)} })`).catch(() => {});
      await sleep(400);
    }
  }

  const errs = await ev('window.__errs || []');
  check('渲染层没有 console.error', Array.isArray(errs) && errs.length === 0, JSON.stringify(errs).slice(0, 300));

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} PASS`);
  if (failed.length) {
    console.log('失败项：' + failed.map((f) => f.name).join('；'));
    process.exit(1);
  }
})().catch((e) => {
  console.error('验收失败：', e.message);
  process.exit(2);
});
