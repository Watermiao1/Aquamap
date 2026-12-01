/**
 * 从 eftarkov 任务树页面抽取前置关系，补本地 quests-dump 缺失的部分。
 *
 * 背景（用户 2026-11-13）："补上缺失的任务前置后置"。
 * 本地 dump 里有些任务的 requires 是空的，图上就成了孤点。
 * 任务树页面内嵌 `window.TASK_TREE_EDGES`（369 条 prerequisite）。
 *
 * **方向问题**：页面只给 from/to 两个端点，不给方向语义 —— 拿本地已有的 requires 校验，
 * 83 条是 "from 是前置"、93 条是 "from 是后继"，两边几乎对半，直接按一个方向补会补反。
 * 所以这里只用**系列顺序**当裁判：两个任务在同一条线上时，靠前的那环就是靠后那环的前置。
 * 不在同一条线的边一律跳过（宁可少补，不能补错）。
 *
 * 用法：node tools/fetch-quest-tree-edges.js
 * 输出：data/quest-requires.json  { "任务id": ["前置id", ...] }（只收录本地缺的）
 */
import fs from 'node:fs';
import path from 'node:path';
import { buildQuestLines } from '../renderer/common/quest-lines.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'data');
const OUT = path.join(DATA, 'quest-requires.json');

const res = await fetch('https://www.eftarkov.com/task-tree', {
  headers: { 'user-agent': 'Mozilla/5.0 (tarkov-offline-map data sync)' },
});
if (!res.ok) throw new Error(`HTTP ${res.status}`);
const html = await res.text();

const at = html.indexOf('window.TASK_TREE_EDGES=');
if (at < 0) throw new Error('页面里没找到 TASK_TREE_EDGES');
const start = html.indexOf('[', at);
const end = html.indexOf('];', start);
const edges = JSON.parse(html.slice(start, end + 1));

const isTaskId = (s) => /^[0-9a-f]{24}$/.test(String(s || ''));
const dump = JSON.parse(fs.readFileSync(path.join(DATA, 'quests-dump.json'), 'utf-8'));
const overlayFile = path.join(DATA, 'quests-overlay.json');
const overlay = fs.existsSync(overlayFile)
  ? JSON.parse(fs.readFileSync(overlayFile, 'utf-8'))
  : { tasks: [] };
const tasks = [...(dump.tasks || []), ...(overlay.tasks || [])];
const have = new Set(tasks.map((t) => String(t.id)));
const existing = new Map(tasks.map((t) => [String(t.id), new Set((t.requires || []).map(String))]));
const nameOf = (id) => tasks.find((t) => String(t.id) === id)?.name || id;

// 系列顺序：同一条线里第 i 环排在前面 → 它可以当第 j 环（j>i）的前置
const lines = buildQuestLines(tasks, new Map((dump.traders || []).map((t) => [t.id, t])));
const order = new Map();   // 任务 id -> { line, idx }
for (const ln of lines) {
  (ln.tasks || []).forEach((step, idx) => {
    for (const id of (step.ids && step.ids.length ? step.ids : [step.id]).map(String)) {
      if (!order.has(id)) order.set(id, { line: ln, idx });
    }
  });
}
const earlier = (a, b) => {
  const A = order.get(a); const B = order.get(b);
  if (!A || !B || A.line !== B.line) return null;   // 不在同一条线：判不了
  if (A.idx === B.idx) return null;
  return A.idx < B.idx ? a : b;                     // 返回靠前的那个
};

const add = new Map();
let okEdge = 0;
let skipEdge = 0;
for (const e of edges) {
  if (e.relation_type !== 'prerequisite') continue;
  const from = String(e.from_task_id || '');
  const to = String(e.to_task_id || '');
  if (!isTaskId(from) || !isTaskId(to)) continue;
  if (!have.has(from) || !have.has(to)) continue;
  const pre = earlier(from, to);
  if (!pre) { skipEdge += 1; continue; }
  const post = pre === from ? to : from;
  okEdge += 1;
  if (existing.get(post)?.has(pre)) continue;
  if (!add.has(post)) add.set(post, new Set());
  add.get(post).add(pre);
}

const out = {};
for (const [k, v] of [...add.entries()].sort(([a], [b]) => a.localeCompare(b))) out[k] = [...v];
fs.writeFileSync(OUT, `${JSON.stringify(out, null, 2)}\n`, 'utf-8');

const total = Object.values(out).reduce((n, arr) => n + arr.length, 0);
console.log(`页面边: ${edges.length}（任务间 ${okEdge} 条可判方向，${skipEdge} 条跨线跳过）`);
console.log(`补上: ${total} 条前置，涉及 ${Object.keys(out).length} 个任务`);
for (const [post, pres] of Object.entries(out).slice(0, 10)) {
  console.log(`  ${nameOf(post)} ← ${pres.map(nameOf).join(' / ')}`);
}
console.log(`→ ${path.relative(ROOT, OUT)}`);
