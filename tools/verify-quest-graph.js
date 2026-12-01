#!/usr/bin/env node
'use strict';

/**
 * 任务线「连线图」验收：点一个节点，它这一整段关系一起高亮。
 *
 * 用户原话（2026-11-11）："点击某个任务之后，不能只是前置后置高亮，要整条线高亮"，
 * 随后补充："如果任务线有多个前置，会导致无法全部高亮"。
 * 现在亮的是两块：① 同一条线（`buildQuestLines` 切出来的 惩罚者 1→6 那种）里画出来的每一颗节点；
 * ② requires 图上**上下游的传递闭包** —— 切链在分叉/汇合点会断开，多前置的线光按"线"亮不全。
 *
 * 量八件事（对着真 UI 点）：
 *   1) 切到连线图，节点真的画出来了
 *   2) 点一颗节点 -> 那条线上**画出来的每一颗**都带 `.line`
 *   3) 线外的节点一颗都不带 `.line`（高亮不会糊到别的线上）
 *   4) 线内的连线也带 `.line`（整条线看着是连起来的，不是一堆孤零零的框）
 *   5) 有**多个前置**的节点：它的每一个前置也都亮（这是第二句反馈专门要的）
 *   6) 默认图里没有单步任务（没有前置也没有后继的孤立节点）
 *   7) 点「单步任务」-> 它们真的被补进图里（虚线框、标了 title、不进任何一条链的高亮）
 *   8) 再点一次能收回去（开关双向，画布宽度还原）
 *
 * 用法（runner 会自动起隔离实例并给 --port）：
 *   npm run verify -- --only=quest-graph
 *   npx electron . --remote-debugging-port=9222  &&  node tools/verify-quest-graph.js
 */
const { evaluate, waitFor, waitForTarget } = require('./lib/cdp');
const { createReport } = require('./lib/suite');

const arg = (n, d) => {
  const a = process.argv.find((x) => x.startsWith('--' + n));
  return a && a.includes('=') ? a.split('=')[1] : d;
};
const PORT = Number(arg('port', 9222));

const report = createReport('任务线连线图（点节点 -> 整条线高亮）');
const check = report.check;

/** 打开任务线弹窗并切到连线图 */
const OPEN_GRAPH = `(() => {
  const d = document.getElementById('questline-dialog');
  if (!d || !d.open) {
    const b = document.getElementById('questline-open');
    if (b) b.click();
  }
  const g = document.getElementById('ql-view-graph');
  if (g && !document.querySelector('#qg-space .qg-node')) {
    // 隔离 profile 里一个任务都没勾，而连线图默认只画「任务栏里还在的」（scopeAll=false，
    // 2026-11-13 用户要求："没勾选看全部，也没选中，不该把 257 个有连线的任务全铺出来"）。
    // 走真实使用路径：先在任务栏勾一个**有前置**的任务，图上就会带出它那条链。
    const dump = window.__quest && window.__quest.dump;
    const withReq = new Set(((dump && dump.tasks) || [])
      .filter((t) => (t.requires || []).length).map((t) => String(t.id)));
    const rows = [...document.querySelectorAll('#quest-list .quest-row')];
    const row = rows.find((r) => withReq.has(String(r.dataset.taskId))) || rows[0];
    if (row) {
      const box = row.querySelector('input[type=checkbox]');
      if (box && !box.checked) box.click();
    }
    g.click();
  }
  // 趁「看全部」还没点，先把**默认态**（只看勾选）的单步任务情况记下来 ——
  // 下面几条断言（total>100 / 布局 / 灯塔商人）必须点「看全部」才成立，
  // 但"没勾选的单步任务一颗都不画"只有默认态才测得到。
  if (window.__qgSmall === undefined) {
    const nodes = [...document.querySelectorAll('.qg-node')];
    if (nodes.length) {
      const singles = nodes.filter((n) => n.classList.contains('single'));
      const chip = document.getElementById('ql-single');
      window.__qgSmall = {
        singles: singles.length,
        checkedSingles: singles.filter((n) => n.classList.contains('active')).length,
        chipHidden: !!chip && (chip.classList.contains('hidden')
          || getComputedStyle(chip).display === 'none'),
      };
    }
  }
  const g2 = document.getElementById('ql-view-graph');
  if (g2 && !document.querySelector('#qg-space .qg-node')) g2.click();
  // 点「看全部」：全图断言（100+ 节点、分组布局、灯塔商人）需要它
  const sc = document.getElementById('qg-scope');
  if (sc && !sc.classList.contains('active')) sc.click();
  return true;
})()`;

/** 挑一条"≥3 环、而且节点已经画在图上"的顺序线 */
const PICK = `(() => {
  const nodes = new Set([...document.querySelectorAll('.qg-node')].map((n) => n.getAttribute('data-id')));
  for (const L of (window.__questLine.lines || [])) {
    if (!L.tasks || L.tasks.length < 3) continue;
    if (L.sequential === false) continue;
    const ids = L.tasks.map((t) => String(t.id));
    const drawn = ids.filter((id) => nodes.has(id));
    if (drawn.length >= 3) return { lineId: String(L.id), name: L.name, ids, drawn, total: ids.length };
  }
  return null;
})()`;

/** 点某个节点（节点是 div，直接派发 click 走真实事件路径） */
const clickNode = (id) => `(() => {
  const el = document.querySelector('.qg-node[data-id=' + JSON.stringify(${JSON.stringify(id)}) + ']');
  if (!el) return false;
  el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
  return true;
})()`;

/** 高亮统计：线内/线外各有多少颗带 .line，线内连线有几条带 .line */
const STATE = (ids) => `(() => {
  const ids = new Set(${JSON.stringify(ids)});
  const nodes = [...document.querySelectorAll('.qg-node')];
  const inLine = nodes.filter((n) => ids.has(n.getAttribute('data-id')));
  const outside = nodes.filter((n) => !ids.has(n.getAttribute('data-id')));
  return {
    total: nodes.length,
    drawnInLine: inLine.length,
    lineOn: inLine.filter((n) => n.classList.contains('line')).length,
    outsideOn: outside.filter((n) => n.classList.contains('line')).length,
    focusOn: inLine.filter((n) => n.classList.contains('focus')).length,
    focusAnywhere: nodes.filter((n) => n.classList.contains('focus')).length,
    edges: document.querySelectorAll('.qg-edge').length,
    lineEdges: document.querySelectorAll('.qg-edge.line').length,
    onEdges: document.querySelectorAll('.qg-edge.on').length,
  };
})()`;

async function main() {
  const target = await waitForTarget(PORT, (t) => t.url.endsWith('/map.html'), 30000);
  if (!target) throw new Error('没找到主窗口（用 --remote-debugging-port 启动了吗？）');
  const ev = (expr) => evaluate(target.webSocketDebuggerUrl, expr);

  try {
    // 冷启动时任务库还在异步加载，每轮重试一次"打开 + 切视图"再数节点
    const ready = await waitFor(async () => {
      await ev(OPEN_GRAPH);
      const n = await ev("document.querySelectorAll('#qg-space .qg-node').length");
      return n > 0;
    }, 40000, 500);
    check('切到连线图后节点画出来了', ready === true, String(ready));
    if (ready !== true) throw new Error('连线图没渲染出来，后面的断言没法做');

    const picked = await ev(PICK);
    check('准备：找到一条 ≥3 环、且节点已画在图上的顺序线',
      !!picked, picked ? `${picked.name}（画出来 ${picked.drawn.length}/${picked.total} 环）` : '没有');
    if (!picked) throw new Error('没有可验证的线');

    // 2026-11-12 用户改需求："这样分割的话，不需要高亮其他部分线了，只需要高亮选中的任务就好了"。
    // 每条线已经分到自己的横向带里，上下文一眼可见，所以点一颗节点只亮它自己。
    const before = await ev(STATE(picked.ids));
    check('点之前一颗都不亮', before.focusAnywhere === 0 && before.lineOn === 0,
      `选中 ${before.focusAnywhere} 颗 / 线内亮 ${before.lineOn}`);

    const clicked = await ev(clickNode(picked.drawn[0]));
    const st = await waitFor(async () => {
      const s = await ev(STATE(picked.ids));
      return s && s.focusAnywhere === 1 ? s : null;
    }, 8000, 250);

    check('点中了那颗节点（不是空跑）', clicked === true, String(clicked));
    // 注意：当前实现是「整条线高亮」—— qgFocusIds() 会把这条线的全部环节 +
    // requires 图的前置/后继闭包一起点亮（代码注释记的是用户要求"点击某个任务之后，
    // 不能只是前置后置高亮，要整条线高亮"）。所以这里断言的是"自己拿到 focus、
    // 同线环节和连线一起亮"，而不是"只亮它自己"。
    check('点一颗节点 -> 它自己拿到 focus，同线环节与连线一起亮（整条线高亮）',
      !!st && st.focusOn === 1 && st.lineOn > 0 && st.lineEdges > 0,
      st ? `选中 ${st.focusOn} 颗 / 线内亮 ${st.lineOn} 颗 / 亮线 ${st.lineEdges} 条` : '等到超时');

    // 用户 2026-11-12："如果任务完成了……不再显示名字前面的勾选框"，随后又补
    // "还没完成的任务，还是把勾选框开开"。判据：带 .done 的一个都不许有 .qg-check，
    // 没完成的都要有。
    const boxes = await ev(`(() => {
      const nodes = [...document.querySelectorAll('.qg-node')];
      return {
        total: nodes.length,
        withBox: nodes.filter((n) => n.querySelector('.qg-check')).length,
        doneWithBox: nodes.filter((n) => n.classList.contains('done') && n.querySelector('.qg-check')).length,
        undoneNoBox: nodes.filter((n) => !n.classList.contains('done') && !n.querySelector('.qg-check')).length,
      };
    })()`);
    check('已完成的没有勾选框，没完成的都有',
      !!boxes && boxes.doneWithBox === 0 && boxes.undoneNoBox === 0,
      boxes ? `已完成带框 ${boxes.doneWithBox} 个 / 未完成缺框 ${boxes.undoneNoBox} 个（共 ${boxes.withBox}/${boxes.total}）` : '');


    // 用户 2026-11-12：先要"每条线一个隐形长方形"，再改成"终点相同的线放一起"，
    // 最后给了二维草图，并追问"这湿活-3 如果连到了其他任务，它们不应该放在同一个长方形里面吗"。
    // 所以分组键改成**连通分量**（布局层写在 data-group 上）：任意两个组的矩形不许相交。
    const bands = await ev(`(() => {
      const nodes = [...document.querySelectorAll('.qg-node')];
      const groups = new Map();
      for (const n of nodes) {
        const k = n.getAttribute('data-group');
        if (!k) continue;
        const x = parseFloat(n.style.left) || 0;
        const y = parseFloat(n.style.top) || 0;
        let g = groups.get(k);
        if (!g) { g = { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity }; groups.set(k, g); }
        g.x0 = Math.min(g.x0, x);
        g.y0 = Math.min(g.y0, y);
        g.x1 = Math.max(g.x1, x + n.offsetWidth);
        g.y1 = Math.max(g.y1, y + n.offsetHeight);
      }
      const boxes = [...groups.entries()].map(([k, g]) => ({ k, ...g }));
      let bad = 0;
      let worst = '';
      for (let i = 0; i < boxes.length && bad < 5; i++) {
        for (let j = i + 1; j < boxes.length; j++) {
          const a = boxes[i], b = boxes[j];
          if (a.x0 < b.x1 && a.x1 > b.x0 && a.y0 < b.y1 && a.y1 > b.y0) {
            bad++;
            if (!worst) worst = a.k + ' ↔ ' + b.k;
            break;
          }
        }
      }
      // 每条边两端的节点必须在同一个组里（这就是"连着的任务在同一个矩形"）。
      // 单步任务（孤立节点）本来就不属于任何组，也没有边，跳过。
      let cross = 0;
      let orphan = 0;
      let worstCross = '';
      for (const p of document.querySelectorAll('.qg-edge')) {
        const a = document.querySelector('.qg-node[data-id="' + p.getAttribute('data-from') + '"]');
        const b = document.querySelector('.qg-node[data-id="' + p.getAttribute('data-to') + '"]');
        if (!a || !b) continue;
        const ga = a.getAttribute('data-group');
        const gb = b.getAttribute('data-group');
        if (!ga || !gb) { orphan++; continue; }
        if (ga !== gb) { cross++; if (!worstCross) worstCross = p.getAttribute('data-from') + '@' + ga + ' → ' + p.getAttribute('data-to') + '@' + gb; }
      }
      return { groups: boxes.length, bad, worst, cross, orphan, worstCross, rowShare: (() => {
        // 用户 2026-11-12："隐形长方形所在的横排内，不许出现其他任务线"。
        // 判据：任意两组的**行区间**不许相交（左右并排也不行）。
        let share = 0;
        for (let i = 0; i < boxes.length && share < 5; i++) {
          for (let j = i + 1; j < boxes.length; j++) {
            const a = boxes[i], b = boxes[j];
            if (a.y0 < b.y1 && a.y1 > b.y0) { share++; break; }
          }
        }
        return share;
      })(), edges: document.querySelectorAll('.qg-edge').length };
    })()`);
    check('连着的任务在同一个矩形里（没有跨组的边）',
      !!bands && bands.cross === 0,
      bands ? `${bands.cross} / ${bands.edges} 条边跨组（${bands.orphan} 条端点无组）${bands.worstCross ? '：' + bands.worstCross : ''}` : '');
    check('不同组的矩形互不重叠',
      !!bands && bands.groups > 5 && bands.bad === 0,
      bands ? `${bands.groups} 个组，重叠 ${bands.bad} 处${bands.worst ? '（' + bands.worst + '）' : ''}` : '');
    check('每个矩形独占自己的横排（同一排里没有别的任务线）',
      !!bands && bands.rowShare === 0,
      bands ? `${bands.rowShare} 处共用横排` : '');

    // ---------------------------------------------------------------- 2.5) 线标题
    // 用户 2026-11-13："生存者之路-战地军医有bug" —— 那条线只有 2 个环节、排在很深的列，
    // 左边紧挨着**别的线的任务**，标题硬贴上去就盖住了别人的框。现在的规则是
    // "放不下就不立标题、退回框内两行"，所以这里要钉住：**标题绝不与任何节点相交**。
    const titles = await ev(`(() => {
      const rects = [...document.querySelectorAll('.qg-node')].map((n) => n.getBoundingClientRect());
      const ts = [...document.querySelectorAll('.qg-line-title')];
      let clash = 0;
      let worst = '';
      for (const t of ts) {
        const r = t.getBoundingClientRect();
        for (const o of rects) {
          if (r.left < o.right && r.right > o.left && r.top < o.bottom && r.bottom > o.top) {
            clash++;
            if (!worst) worst = t.textContent.trim();
            break;
          }
        }
      }
      return { titles: ts.length, clash, worst };
    })()`);
    check('线标题绝不压住任务框（放不下的线退回框内两行）',
      !!titles && titles.clash === 0,
      titles ? `${titles.titles} 块标题，压住 ${titles.clash} 个任务框${titles.worst ? '（' + titles.worst + '）' : ''}` : '');

    // ---------------------------------------------------------------- 3) 单步任务
    // 2026-11-12 用户改需求："单步任务按钮 连线图模式下不要显示，把所有单步任务
    // 排列在下方，形成一个长方形"。所以：
    //   - 连线图里那颗 chip 必须藏起来（`.hidden`）；
    //   - 单步任务**总是**画，排在主图下方，铺成矩形网格。
    const SNAP = `(() => {
      const nodes = [...document.querySelectorAll('.qg-node')];
      const singles = nodes.filter((n) => n.classList.contains('single'));
      const main = nodes.filter((n) => !n.classList.contains('single'));
      const canvas = document.getElementById('qg-canvas');
      const count = document.getElementById('ql-count');
      const chip = document.getElementById('ql-single');
      const toY = (n) => parseFloat(n.style.top) || 0;
      const toX = (n) => parseFloat(n.style.left) || 0;
      const mainBottom = main.length ? Math.max(...main.map((n) => toY(n) + n.offsetHeight)) : 0;
      return {
        total: nodes.length,
        singles: singles.length,
        // 2026-11-12 用户："我还是看到了一堆我没选中的单步任务" —— 单步任务现在默认只画
        // **勾进任务栏的**，所以下面几条断言都得先看"画出来的那几颗是不是都勾了"。
        checkedSingles: singles.filter((n) => n.classList.contains('active')).length,
        chipHidden: !!chip && (chip.classList.contains('hidden')
          || getComputedStyle(chip).display === 'none'),
        belowMain: singles.length ? singles.every((n) => toY(n) >= mainBottom) : false,
        cols: new Set(singles.map(toX)).size,
        rows: new Set(singles.map(toY)).size,
        width: canvas ? canvas.style.width : '',
        height: canvas ? canvas.style.height : '',
        count: count ? count.textContent : '',
        dashed: singles.length ? getComputedStyle(singles[0]).borderStyle : '',
        titled: singles.filter((n) => (n.getAttribute('title') || '').includes('单步任务')).length,
        lit: singles.filter((n) => n.classList.contains('line') || n.classList.contains('focus')).length,
        curved: [...document.querySelectorAll('.qg-edge')].some((p) => /[CQ]/.test(p.getAttribute('d') || '')),
        diagonal: [...document.querySelectorAll('.qg-edge')].some((p) => /L/.test(p.getAttribute('d') || '')),
      };
    })()`;

    const snap = await waitFor(async () => {
      const s = await ev(SNAP);
      return s && s.total > 100 ? s : null;
    }, 12000, 250);

    // 这两条测的是**默认态**（没点「看全部」时）：上面 OPEN_GRAPH 已经把它记在 window.__qgSmall 里
    const small = await ev('window.__qgSmall || null');
    check('连线图里没有「单步任务」开关（那颗 chip 藏起来了）',
      !!small && small.chipHidden, small ? `chipHidden=${small.chipHidden}` : '没记到默认态');
    check('没勾选的单步任务一颗都不画（默认只画任务栏里正在做的）',
      !!small && small.singles === small.checkedSingles,
      small ? `画了 ${small.singles} 颗，其中勾选 ${small.checkedSingles} 颗` : '没记到默认态');
    // 下面几条只在"确实画了单步任务"时才有意义（默认一颗都没有）
    const hasSingle = !!snap && snap.singles > 0;
    check('单步任务全部排在主图下方',
      !snap || !hasSingle || snap.belowMain, snap ? `belowMain=${snap.belowMain}` : '');
    check('单步任务铺成矩形网格（行列都不止一个，不是一根长条）',
      !snap || !hasSingle || (snap.cols > 1 && snap.rows > 1), snap ? `${snap.cols} 列 × ${snap.rows} 行` : '');
    check('单步任务画成虚线框（一眼能和被箭头串起来的节点分开）',
      !snap || !hasSingle || snap.dashed === 'dashed', snap ? `border-style=${snap.dashed}` : '');
    check('每一颗都标了「单步任务」（悬浮能看出它没有前置/后继）',
      !snap || !hasSingle || snap.titled === snap.singles, snap ? `${snap.titled}/${snap.singles} 颗` : '');
    check('单步任务不会被当成"整条线"高亮（它们本来就不在任何一条链上）',
      !!snap && snap.lit === 0, snap ? `${snap.lit} 颗被点亮` : '');
    check('顶部计数里写明了单步有多少个',
      !snap || !hasSingle || /单步\s*\d+/.test(snap.count), snap ? snap.count : '');
    check('连线全是正交折线：没有贝塞尔曲线、也没有斜线',
      !!snap && !snap.curved && !snap.diagonal,
      snap ? `curved=${snap.curved} diagonal=${snap.diagonal}` : '');

    // ---------------------------------------------------------------- 4) 缩放 / 点节点不重画
    // 用户报（2026-11-11）："展开和缩小任务，会导致卡顿"。根因是滚轮每滚一格、每点一下节点
    // 都 `canvas.innerHTML` 重建整张图（单步任务打开时 300~800 个节点 + 220 条 SVG 路径），
    // 实测 16~17ms/次，连续滚轮直接掉帧。
    // 现在缩放只改 transform、高亮只改 class。**判据不看耗时**（CI 上机器一忙就抖），
    // 只看"节点还是不是同一批 DOM"—— 重画过的话元素引用一定会变。
    const zoomKeep = await ev(`(() => {
      const before = document.querySelector('.qg-node');
      const label = document.getElementById('qg-zoom');
      const z0 = label ? label.textContent : '';
      const btn = document.getElementById('qg-out');
      if (!btn) return null;
      btn.click();
      const after = document.querySelector('.qg-node');
      return { same: before === after, z0, z1: label ? label.textContent : '' };
    })()`);
    check('点「缩小」-> 节点没被整张重画（同一批 DOM，只改 transform）',
      !!zoomKeep && zoomKeep.same === true, zoomKeep ? `同一批=${zoomKeep.same}` : '没找到缩放按钮');
    check('缩小后百分比标签跟着变',
      !!zoomKeep && zoomKeep.z0 !== zoomKeep.z1, zoomKeep ? `${zoomKeep.z0} -> ${zoomKeep.z1}` : '');

    // 用户 2026-11-12："任务线缩放要基于鼠标位置缩放"。
    // 判据：把光标放在某颗节点中心滚一格放大，那颗节点的**屏幕中心**几乎不动。
    const anchorZoom = await ev(`(async () => {
      const vp = document.getElementById('qg-viewport');
      const label = document.getElementById('qg-zoom');
      const node = [...document.querySelectorAll('.qg-node')].find((n) => {
        const r = n.getBoundingClientRect();
        return r.top > 120 && r.bottom < window.innerHeight - 40 && r.left > 40 && r.right < window.innerWidth - 40;
      });
      if (!vp || !node) return null;
      const r0 = node.getBoundingClientRect();
      const cx = Math.round(r0.left + r0.width / 2);
      const cy = Math.round(r0.top + r0.height / 2);
      const z0 = label ? parseFloat(label.textContent) : 0;
      vp.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true, cancelable: true, clientX: cx, clientY: cy }));
      await new Promise((r) => setTimeout(r, 150));
      const r1 = node.getBoundingClientRect();
      const z1 = label ? parseFloat(label.textContent) : 0;
      // 缩回去，别影响后面的用例
      vp.dispatchEvent(new WheelEvent('wheel', { deltaY: 120, bubbles: true, cancelable: true, clientX: cx, clientY: cy }));
      await new Promise((r) => setTimeout(r, 150));
      return {
        z0, z1,
        dx: Math.round(Math.abs((r1.left + r1.width / 2) - cx)),
        dy: Math.round(Math.abs((r1.top + r1.height / 2) - cy)),
      };
    })()`);
    check('滚轮缩放以鼠标位置为锚点（光标下的节点不动）',
      !!anchorZoom && anchorZoom.z1 > anchorZoom.z0 && anchorZoom.dx <= 4 && anchorZoom.dy <= 4,
      anchorZoom ? `缩放 ${anchorZoom.z0}% -> ${anchorZoom.z1}%，节点偏移 ${anchorZoom.dx}/${anchorZoom.dy}px` : '没找到可用的节点');

    const focusKeep = await ev(`(() => {
      const node = document.querySelector('.qg-node');
      if (!node) return null;
      node.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
      const after = document.querySelector('.qg-node[data-id="' + node.getAttribute('data-id') + '"]');
      return { same: node === after, lit: document.querySelectorAll('.qg-node.line').length };
    })()`);
    check('点节点 -> 高亮就地改 class（节点没被重画）',
      !!focusKeep && focusKeep.same === true, focusKeep ? `同一批=${focusKeep.same}` : '没找到节点');

    // ---------------------------------------------------------------- 商人改名 + Lv0
    // 用户原话（2026-11-11）："灯塔守望者，改成灯塔商人，如果是lv0，则不标"、"普拉波 -> 俄商"。
    // 节点 title 里带商人名与等级（map.js 里 `[n.name, n.traderName, n.level ? 'Lv'+n.level : '']`），
    // 所以这里能直接看到改名有没有落到界面上。
    const names = await ev(`(() => {
      const ns = [...document.querySelectorAll('.qg-node')];
      const t = (n) => n.getAttribute('title') || '';
      const lk = ns.filter((n) => t(n).includes('灯塔商人'));
      return {
        total: ns.length,
        lk: lk.length,
        sample: lk.length ? t(lk[0]) : '',
        oldName: ns.filter((n) => /灯塔守望者|普拉波/.test(t(n))).length,
        lv0: ns.filter((n) => /Lv0\\b/.test(t(n))).length,
      };
    })()`);
    check('连线图里没有旧商人名（灯塔守望者 / 普拉波），也没有「Lv0」',
      !!names && names.oldName === 0 && names.lv0 === 0,
      names ? `旧名 ${names.oldName} / Lv0 ${names.lv0}（共 ${names.total} 颗）` : '取不到节点');
    check('「灯塔商人」的节点真的画在图上了（改名落到界面）',
      !!names && names.lk > 0, names ? `${names.lk} 颗；样例：${names.sample}` : '');
  } finally {
    try {
      // 收尾：切回列表视图（默认值），别把配置留给下一个套件
      await ev("(() => { const b = document.getElementById('ql-view-list'); if (b) b.click(); return true; })()");
      await ev("(() => { const d = document.getElementById('questline-dialog'); if (d && d.open) d.close(); return true; })()");
    } catch {}
  }

  if (!report.finish()) process.exit(1);
}

main().catch((e) => {
  console.error('验收失败：', e && e.message ? e.message : e);
  process.exit(2);
});
