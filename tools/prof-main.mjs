/**
 * 主进程性能探针：连 Node inspector（--inspect=9229），抓一段 CPU profile 并打印热点。
 * 用法：node tools/prof-main.mjs [毫秒]
 */
const ms = Number(process.argv[2]) || 10000;
const list = await (await fetch('http://127.0.0.1:9229/json/list')).json();
const target = list[0];
if (!target) throw new Error('没有 inspector target');

const ws = new WebSocket(target.webSocketDebuggerUrl);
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

await call('Profiler.enable');
await call('Profiler.setSamplingInterval', { interval: 500 });
await call('Profiler.start');
await new Promise((r) => setTimeout(r, ms));
const { profile } = await call('Profiler.stop');

const nodes = new Map(profile.nodes.map((n) => [n.id, n]));
const parentOf = new Map();
for (const n of profile.nodes) for (const c of n.children || []) parentOf.set(c, n.id);

const total = profile.samples.length || 1;
const self = new Map();
for (const id of profile.samples) {
  const f = nodes.get(id)?.callFrame;
  if (!f) continue;
  const key = `${f.functionName || '(anon)'}  ${(f.url || '').split(/[\\/]/).pop()}:${f.lineNumber + 1}`;
  self.set(key, (self.get(key) || 0) + 1);
}
console.log(`采样 ${total} 个（${ms}ms）`);
for (const [k, v] of [...self.entries()].sort((a, b) => b[1] - a[1]).slice(0, 14)) {
  console.log(`  ${(v / total * 100).toFixed(1).padStart(5)}%  ${k}`);
}
ws.close();
