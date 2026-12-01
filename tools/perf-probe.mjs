/**
 * 性能探针：连 CDP，量滚动/缩放的每帧耗时。
 * 用法：node tools/perf-probe.mjs
 * 前提：应用带 --remote-debugging-port=9222 启动。
 */
const list = await (await fetch('http://localhost:9222/json/list')).json();
const page = list.find((t) => t.type === 'page' && /map\.html/.test(t.url)) || list.find((t) => t.type === 'page');
if (!page) throw new Error('找不到页面 target');

const ws = new WebSocket(page.webSocketDebuggerUrl);
let seq = 0;
const waiters = new Map();
const call = (method, params = {}) => new Promise((res) => {
  const id = ++seq;
  waiters.set(id, res);
  ws.send(JSON.stringify({ id, method, params }));
});
ws.addEventListener('message', (ev) => {
  const m = JSON.parse(ev.data);
  if (m.id && waiters.has(m.id)) { waiters.get(m.id)(m.result); waiters.delete(m.id); }
});
await new Promise((r) => ws.addEventListener('open', r));
const ev = async (expr) => {
  const r = await call('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
  if (r?.exceptionDetails) return { error: r.exceptionDetails.text + ' ' + (r.exceptionDetails.exception?.description || '') };
  return r?.result?.value;
};

await ev(`(() => { const b = document.querySelector('#questline-open'); if (b) b.click(); })()`);
await new Promise((r) => setTimeout(r, 1200));

const state = await ev(`(() => {
  const d = document.querySelector('#questline-dialog');
  const vp = document.querySelector('#qg-viewport');
  return {
    open: !!(d && d.open),
    nodes: document.querySelectorAll('.qg-node').length,
    edges: document.querySelectorAll('.qg-edge').length,
    vp: vp ? vp.clientWidth + 'x' + vp.clientHeight : 'none',
    scroll: vp ? vp.scrollHeight + 'px' : 0,
  };
})()`);
console.log('状态:', JSON.stringify(state));

const roll = await ev(`(async () => {
  const vp = document.querySelector('#qg-viewport');
  if (!vp) return 'no-vp';
  const out = [];
  for (let i = 0; i < 6; i++) {
    const t0 = performance.now();
    vp.scrollTop += 300;
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    out.push(Math.round(performance.now() - t0));
  }
  return out;
})()`);
console.log('滚动 6 次(ms):', JSON.stringify(roll));

const zoom = await ev(`(async () => {
  const vp = document.querySelector('#qg-viewport');
  if (!vp) return 'no-vp';
  const out = [];
  for (let i = 0; i < 4; i++) {
    const t0 = performance.now();
    vp.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, clientX: 400, clientY: 300, bubbles: true, cancelable: true }));
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    out.push(Math.round(performance.now() - t0));
  }
  return out;
})()`);
console.log('缩放 4 次(ms):', JSON.stringify(zoom));

const metrics = await call('Performance.enable').then(() => call('Performance.getMetrics'));
const pick = ['LayoutDuration', 'RecalcStyleDuration', 'ScriptDuration', 'TaskDuration'];
const m = Object.fromEntries((metrics?.metrics || []).map((x) => [x.name, x.value]));
console.log('累计:', pick.map((k) => `${k}=${(m[k] || 0).toFixed(2)}s`).join(' '));
ws.close();
