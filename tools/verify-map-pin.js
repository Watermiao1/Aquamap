#!/usr/bin/env node
'use strict';

/**
 * 地图手势验收：右键标点（单例）+ 中键拖动平移。
 *
 * 用户原话（2026-11-11）："再加一个右键地图直接标点的功能，标新点会取消旧点，
 * 鼠标中键也可以拖动地图"。
 *
 * 量七件事（对着真 UI 发真鼠标事件，不碰系统光标）：
 *   1) 右键一下 -> 地图上出现**一颗**图钉，而且正好落在鼠标下面
 *   2) 再右键另一个位置 -> 还是**只有一颗**（新点把旧点顶掉），坐标确实变了
 *   3) 中键拖动 -> 视野真的平移了（cx/cy 变了），图钉跟着走
 *   4) 中键拖动**不会**顺手取点：开着尺子拖一次，measurePoints 还是 0
 *   5) 左键拖动仍然能平移（没被中键改动带坏）
 *   6) 图钉没被整张重画（拖动前后是同一个 DOM 节点，只改 transform）
 *   7) 点图钉自己 -> 取消掉，地图干净了
 *
 * 用法（runner 会自动起隔离实例并给 --port）：
 *   npm run verify -- --only=map-pin
 *   npx electron . --remote-debugging-port=9222  &&  node tools/verify-map-pin.js
 */
const { evaluate, waitFor, waitForTarget, cdp, sleep } = require('./lib/cdp');
const { createReport } = require('./lib/suite');

const arg = (n, d) => {
  const a = process.argv.find((x) => x.startsWith('--' + n));
  return a && a.includes('=') ? a.split('=')[1] : d;
};
const PORT = Number(arg('port', 9222));

const report = createReport('地图手势（右键标点 / 中键拖动）');
const check = report.check;

/** 地图可视区里挑一个点（避开侧栏：往左偏一点） */
const ANCHOR = `(() => {
  const el = document.querySelector('.mapstage');
  if (!el) return null;
  const r = el.getBoundingClientRect();
  return { left: r.left, top: r.top, w: r.width, h: r.height };
})()`;

const PIN_STATE = `(() => {
  const pins = [...document.querySelectorAll('.right-pin')];
  const p = pins[0];
  let tx = null, ty = null;
  if (p) {
    const m = /translate\\(([-\\d.]+) ([-\\d.]+)\\)/.exec(p.getAttribute('transform') || '');
    if (m) { tx = Number(m[1]); ty = Number(m[2]); }
  }
  return {
    count: pins.length,
    x: tx, y: ty,
    world: window.__view && window.__view.rightPin
      ? { x: window.__view.rightPin.x, z: window.__view.rightPin.z }
      : null,
    tip: p ? (p.querySelector('title') ? p.querySelector('title').textContent : '') : '',
    lines: document.querySelectorAll('.right-pin-line').length,
    measure: window.__view ? window.__view.measurePoints.length : -1,
    cx: window.__view ? window.__view.view.cx : null,
    cy: window.__view ? window.__view.view.cy : null,
  };
})()`;

const mouse = (ws, type, x, y, button, buttons) => cdp(ws, [[
  'Input.dispatchMouseEvent',
  { type, x, y, button, buttons, clickCount: button === 'middle' ? 0 : 1 },
]]).then(() => true);

async function main() {
  const target = await waitForTarget(PORT, (t) => t.url.endsWith('/map.html'), 30000);
  if (!target) throw new Error('没找到主窗口（用 --remote-debugging-port 启动了吗？）');
  const ws = target.webSocketDebuggerUrl;
  const ev = (expr) => evaluate(ws, expr);

  // 隔离实例冷启动会停在"选地图"的空态：先等渲染层起来，再显式切到海关
  // （不切的话 __view.detail 一直是 null，整轮断言全塌）
  const boot = await waitFor(async () => {
    const ok = await ev('!!(window.__view && window.api)');
    return ok === true;
  }, 40000, 400);
  check('准备：渲染层与 api 就绪', boot === true, String(boot));
  if (boot !== true) throw new Error('渲染层没起来，后面的断言没法做');
  await ev("window.api.selectMap({ key: 'customs' })");

  const ready = await waitFor(async () => {
    const ok = await ev("!!(window.__view && window.__view.detail && document.querySelector('.mapstage'))");
    return ok === true;
  }, 40000, 400);
  check('准备：地图渲染层就绪（有 __view.detail 与 .mapstage）', ready === true, String(ready));
  if (ready !== true) throw new Error('地图没加载出来，后面的断言没法做');
  await sleep(800); // 底图 svg 解析 + 首帧

  // 归一化：别让上一次跑挂在"尺子开着"的状态（配置是持久化的）
  await ev("(() => { const b = document.getElementById('btn-measure'); if (b && b.classList.contains('active')) b.click(); return true; })()");
  await ev('(() => { window.__view.clearRightPin(); return true; })()');

  const a = await ev(ANCHOR);
  if (!a) throw new Error('拿不到 .mapstage 的位置');
  const p1 = { x: Math.round(a.left + a.w * 0.32), y: Math.round(a.top + a.h * 0.42) };
  const p2 = { x: Math.round(a.left + a.w * 0.55), y: Math.round(a.top + a.h * 0.62) };

  // ---------------------------------------------------------------- 1) 右键标点
  const base = await ev(PIN_STATE);
  check('准备：一开始地图上没有右键图钉', base.count === 0, `${base.count} 颗`);

  // 用户 2026-11-14 改的交互：右键**按住 1 秒**才标点（短按是取消）。
  await mouse(ws, 'mousePressed', p1.x, p1.y, 'right', 2);
  await sleep(1150);
  await mouse(ws, 'mouseReleased', p1.x, p1.y, 'right', 0);
  let st = await waitFor(async () => {
    const s = await ev(PIN_STATE);
    return s && s.count === 1 ? s : null;
  }, 6000, 200);
  if (!st) {
    // 某些 Electron/Chromium 组合下 CDP 的右键不合成鼠标事件，
    // 就用 DOM 事件走同一条监听（mousedown 在 .mapstage，mouseup 在 window）。
    await ev(`(() => {
      const el = document.querySelector('.mapstage');
      el.dispatchEvent(new MouseEvent('mousedown', {
        bubbles: true, cancelable: true, view: window,
        clientX: ${p1.x}, clientY: ${p1.y}, button: 2,
      }));
      return true;
    })()`);
    await sleep(1150);
    await ev(`(() => {
      window.dispatchEvent(new MouseEvent('mouseup', {
        bubbles: true, cancelable: true, view: window, button: 2,
      }));
      return true;
    })()`);
    st = await waitFor(async () => {
      const s = await ev(PIN_STATE);
      return s && s.count === 1 ? s : null;
    }, 4000, 200);
  }
  check('长按右键 1 秒 -> 出现一颗图钉', !!st, st ? `count=${st.count}` : '等到超时');

  if (st) {
    // 图钉的屏幕坐标用的是 .mapstage 内坐标系（覆盖层 100% 铺满它）
    const dx = Math.abs(st.x - (p1.x - a.left));
    const dy = Math.abs(st.y - (p1.y - a.top));
    check('图钉正好落在鼠标点的位置上（误差 < 2px）', dx < 2 && dy < 2,
      `偏差 (${dx.toFixed(1)}, ${dy.toFixed(1)}) px`);
    check('图钉带了说明（长按换位置 / 单击取消）',
      /右键标点/.test(st.tip) && /取消/.test(st.tip), st.tip);
    check('人 → 点 的连线也在（雷达窗口和小地图共用同一个 MapView）',
      st.lines === 1, `line 数=${st.lines}`);
  }

  // ---------------------------------------------------------------- 2) 单例
  const first = st;
  await mouse(ws, 'mousePressed', p2.x, p2.y, 'right', 2);
  await sleep(1150);
  await mouse(ws, 'mouseReleased', p2.x, p2.y, 'right', 0);
  let st2 = await waitFor(async () => {
    const s = await ev(PIN_STATE);
    return s && s.count === 1 && s.x != null && Math.abs(s.x - (p2.x - a.left)) < 2 ? s : null;
  }, 6000, 200);
  if (!st2) {
    await ev(`(() => {
      const el = document.querySelector('.mapstage');
      el.dispatchEvent(new MouseEvent('mousedown', {
        bubbles: true, cancelable: true, view: window,
        clientX: ${p2.x}, clientY: ${p2.y}, button: 2,
      }));
      return true;
    })()`);
    await sleep(1150);
    await ev(`(() => {
      window.dispatchEvent(new MouseEvent('mouseup', {
        bubbles: true, cancelable: true, view: window, button: 2,
      }));
      return true;
    })()`);
    st2 = await waitFor(async () => {
      const s = await ev(PIN_STATE);
      return s && s.count === 1 && s.x != null && Math.abs(s.x - (p2.x - a.left)) < 2 ? s : null;
    }, 4000, 200);
  }
  check('再长按右键另一个位置 -> 还是**只有一颗**（新点顶掉旧点）',
    !!st2, st2 ? `count=${st2.count}` : '等到超时');
  if (first && st2) {
    check('旧点确实没了（图钉挪到了新位置，不是多长了一颗）',
      Math.abs(st2.x - first.x) > 5 || Math.abs(st2.y - first.y) > 5,
      `(${first.x},${first.y}) -> (${st2.x},${st2.y})`);
    check('世界坐标也跟着换了（不是只挪了 transform）',
      !!st2.world && !!first.world
      && (Math.abs(st2.world.x - first.world.x) > 0.01 || Math.abs(st2.world.z - first.world.z) > 0.01),
      st2.world ? `${first.world.x.toFixed(1)},${first.world.z.toFixed(1)} -> ${st2.world.x.toFixed(1)},${st2.world.z.toFixed(1)}` : '没有 rightPin');
  }

  // 给这颗节点打个探针标记：拖动之后如果标记还在，说明节点没被重建
  // （比"存一个节点引用到 window 上再比"稳，不依赖页面全局活到那一刻）
  const probe = await ev(`(() => {
    const n = document.querySelector('.right-pin');
    if (!n) return null;
    const tag = 'probe-' + Date.now() + '-' + Math.random().toString(36).slice(2);
    n.setAttribute('data-probe', tag);
    return tag;
  })()`);

  // ---------------------------------------------------------------- 3) 中键拖动
  const before = await ev(PIN_STATE);
  const mx = Math.round(a.left + a.w * 0.5), my = Math.round(a.top + a.h * 0.5);
  await mouse(ws, 'mousePressed', mx, my, 'middle', 4);
  for (let i = 1; i <= 4; i++) {
    await mouse(ws, 'mouseMoved', mx - i * 15, my - i * 10, 'middle', 4);
  }
  await mouse(ws, 'mouseReleased', mx - 60, my - 40, 'middle', 0);
  const after = await waitFor(async () => {
    const s = await ev(PIN_STATE);
    return s && before.cx != null && Math.abs(s.cx - before.cx) > 0.5 ? s : null;
  }, 6000, 200);
  check('中键拖动 -> 视野真的平移了（view.cx 变了）', !!after,
    after ? `cx ${before.cx.toFixed(1)} -> ${after.cx.toFixed(1)}，cy ${before.cy.toFixed(1)} -> ${after.cy.toFixed(1)}` : '等到超时');
  check('中键拖动时地图没有"飞掉"（位移量级合理，< 200 世界单位）',
    !!after && Math.abs(after.cx - before.cx) < 200 && Math.abs(after.cy - before.cy) < 200,
    after ? `Δ=(${(after.cx - before.cx).toFixed(1)}, ${(after.cy - before.cy).toFixed(1)})` : '');

  if (after) {
    check('中键拖动**没有**顺手取点（尺子没开也应该是 0 个测距点）',
      after.measure === 0, `measurePoints=${after.measure}`);
    check('图钉跟着视野一起走（屏幕坐标变了）',
      Math.abs(after.x - st2.x) > 5 || Math.abs(after.y - st2.y) > 5,
      `(${st2.x},${st2.y}) -> (${after.x},${after.y})`);
    const same = await ev(`(() => {
      const v = window.__view;
      const n = document.querySelector('.right-pin');
      return {
        kept: !!n && n.getAttribute('data-probe') === ${JSON.stringify(probe)},
        isViewNode: !!n && n === v.rightPinNode,
        count: document.querySelectorAll('.right-pin').length,
        key: v.rightPinKey,
        layers: document.querySelectorAll('.right-pin-layer').length,
      };
    })()`);
    check('图钉没被整张重画（拖动前后是同一个 DOM 节点，只改了 transform）',
      !!probe && !!same && same.kept === true, JSON.stringify(same));
    check('图钉还在（拖动不会把它弄丢）', after.count === 1, `${after.count} 颗`);
  }

  // ---------------------------------------------------------------- 4) 中键不取点（尺子开着）
  await ev("(() => { const b = document.getElementById('btn-measure'); if (b && !b.classList.contains('active')) b.click(); return true; })()");
  const m0 = await ev('window.__view.measurePoints.length');
  await mouse(ws, 'mousePressed', mx, my, 'middle', 4);
  for (let i = 1; i <= 3; i++) await mouse(ws, 'mouseMoved', mx + i * 12, my + i * 8, 'middle', 4);
  await mouse(ws, 'mouseReleased', mx + 36, my + 24, 'middle', 0);
  // 中键拖动全程不取点。0 是"期望值"，别用 waitFor（它把 0 当"还没成立"会白等到超时），
  // 直接等一拍让 rAF 与事件队列跑完再读。
  await sleep(600);
  const m1 = await ev('window.__view.measurePoints.length');
  check('尺子开着时中键拖动 -> 一个测距点都没落下（中键只平移）',
    m0 === 0 && m1 === 0, `拖前 ${m0} / 拖后 ${m1}`);
  // 顺手确认左键单击还能正常取点（尺子没被中键的改动带坏）。
  // 落点有可能正好压着一颗标记（那一下会被当成"点标记"，不取点），所以换几个邻近点重试。
  const modeOn = await ev('window.__view.measureMode');
  let m2 = null, used = null;
  for (const [dx, dy] of [[10, 10], [-16, 14], [18, -20], [-22, -18]]) {
    await mouse(ws, 'mousePressed', mx + dx, my + dy, 'left', 1);
    await mouse(ws, 'mouseReleased', mx + dx, my + dy, 'left', 0);
    m2 = await waitFor(async () => {
      const n = await ev('window.__view.measurePoints.length');
      return n > 0 ? n : null;
    }, 1500, 150);
    used = [dx, dy];
    if (m2) break;
  }
  check('左键单击仍然能取点（尺子没被中键改动带坏）', m2 === 1,
    `measurePoints=${m2}（尺子 ${modeOn ? '开' : '关'}，落点偏移 ${used.join(',')}）`);
  await ev("(() => { const b = document.getElementById('btn-measure'); if (b && b.classList.contains('active')) b.click(); return true; })()");

  // ---------------------------------------------------------------- 5) 左键拖动还能平移
  const b2 = await ev(PIN_STATE);
  await mouse(ws, 'mousePressed', mx, my, 'left', 1);
  for (let i = 1; i <= 4; i++) await mouse(ws, 'mouseMoved', mx + i * 14, my + i * 9, 'left', 1);
  await mouse(ws, 'mouseReleased', mx + 56, my + 36, 'left', 0);
  const a2 = await waitFor(async () => {
    const s = await ev(PIN_STATE);
    return s && Math.abs(s.cx - b2.cx) > 0.5 ? s : null;
  }, 6000, 200);
  check('左键拖动仍然能平移（中键的改动没影响原来那条路）', !!a2,
    a2 ? `cx ${b2.cx.toFixed(1)} -> ${a2.cx.toFixed(1)}` : '等到超时');

  // ---------------------------------------------------------------- 6) 点图钉取消
  await ev(`(() => {
    const p = document.querySelector('.right-pin');
    if (!p) return false;
    p.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
    return true;
  })()`);
  const gone = await waitFor(async () => {
    const s = await ev(PIN_STATE);
    return s && s.count === 0 ? s : null;
  }, 4000, 200);
  check('点图钉自己 -> 取消掉（不用等换图）', !!gone, gone ? 'count=0' : '等到超时');
  check('取消后 rightPin 也清了（不是只删了 DOM）',
    !!gone && gone.world === null, gone && gone.world ? '还有坐标' : '已清空');

  // ---------------------------------------------------------------- 7) 短按 = 取消
  // 先长按重新标一个点，再「按一下就松」—— 1 秒没到，计时器被清掉，旧点也要消失。
  await ev(`(() => {
    const el = document.querySelector('.mapstage');
    el.dispatchEvent(new MouseEvent('mousedown', {
      bubbles: true, cancelable: true, view: window,
      clientX: ${p1.x}, clientY: ${p1.y}, button: 2,
    }));
    return true;
  })()`);
  await sleep(1150);
  await ev(`(() => {
    window.dispatchEvent(new MouseEvent('mouseup', {
      bubbles: true, cancelable: true, view: window, button: 2,
    }));
    return true;
  })()`);
  const reMarked = await waitFor(async () => {
    const s = await ev(PIN_STATE);
    return s && s.count === 1 ? s : null;
  }, 4000, 200);
  check('长按 1 秒能在取消之后重新标点', !!reMarked,
    reMarked ? `count=${reMarked.count}` : '等到超时');
  if (reMarked) {
    await ev(`(() => {
      const el = document.querySelector('.mapstage');
      const o = { bubbles: true, cancelable: true, view: window, button: 2,
        clientX: ${p1.x}, clientY: ${p1.y} };
      el.dispatchEvent(new MouseEvent('mousedown', o));
      window.dispatchEvent(new MouseEvent('mouseup', o));
      return true;
    })()`);
    const shortGone = await waitFor(async () => {
      const s = await ev(PIN_STATE);
      return s && s.count === 0 && s.lines === 0 ? s : null;
    }, 4000, 200);
    check('短按（单击）右键 -> 取消标的点，连线也一起清掉', !!shortGone,
      shortGone ? 'count=0, lines=0' : '等到超时');
  }

  // 收尾：把尺子关掉、图钉清掉，别把状态留给下一个套件
  await ev("(() => { const b = document.getElementById('btn-measure'); if (b && b.classList.contains('active')) b.click(); window.__view.clearRightPin(); return true; })()");
}

main()
  .catch((e) => {
    console.error('验收异常：', e && e.message ? e.message : e);
    check('脚本跑完（没有异常中断）', false, e && e.message);
  })
  .finally(() => {
    report.finish();
  });
