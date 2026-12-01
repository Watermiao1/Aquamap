/**
 * 抓「冲突任务」关系（互斥分支），生成 data/quest-conflicts.json。
 *
 * 背景（用户 2026-11-13）："冲突的词条指「出于好奇」「收买人心」「大客户」三个完成一个
 * 另两个失败这种任务"。这类关系本地 quests-dump 里没有，只有 eftarkov 的任务详情页
 * 有「冲突任务」一栏。做图时如果不知道互斥，会把三条分支画成"都能做"，误导玩家。
 *
 * 用法：node tools/fetch-quest-conflicts.js [--limit=N] [--concurrency=4]
 * 输出：{ "任务id": ["冲突任务id", ...], ... }（只收录有冲突的）
 *
 * 注意：对端是第三方站点，默认并发 4、每请求间隔 120ms，别打太猛。
 */
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'data');
const OUT = path.join(DATA, 'quest-conflicts.json');

const argOf = (name, dflt) => {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? Number(hit.split('=')[1]) : dflt;
};
const LIMIT = argOf('limit', Infinity);
const CONC = Math.max(1, argOf('concurrency', 4));

const dump = JSON.parse(fs.readFileSync(path.join(DATA, 'quests-dump.json'), 'utf-8'));
const overlayFile = path.join(DATA, 'quests-overlay.json');
const overlay = fs.existsSync(overlayFile)
  ? JSON.parse(fs.readFileSync(overlayFile, 'utf-8'))
  : { tasks: [] };

const ids = [...new Set([
  ...(dump.tasks || []).map((t) => String(t.id)),
  ...(overlay.tasks || []).map((t) => String(t.id)),
])].slice(0, LIMIT);

/** 从详情页 HTML 里抠出「冲突任务」那一栏的所有 (id, 名字) */
function parseConflicts(html) {
  // 只在那张关系卡片里找，避免把正文里的 "冲突" 字样算进来
  const cardAt = html.indexOf('冲突任务');
  if (cardAt < 0) return [];
  const seg = html.slice(cardAt, cardAt + 4000);
  const out = [];
  const re = /<a href="\/task\/([0-9a-f]{24})"[^>]*>([\s\S]*?)<\/a>/g;
  let m;
  while ((m = re.exec(seg))) {
    const name = m[2].replace(/<[^>]+>/g, ' ').replace(/\(冲突\)/g, '').replace(/\s+/g, ' ').trim();
    out.push({ id: m[1], name });
  }
  return out;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const result = {};
let done = 0;
let withConflict = 0;

async function worker(queue) {
  while (queue.length) {
    const id = queue.shift();
    try {
      const res = await fetch(`https://www.eftarkov.com/task/${id}`, {
        headers: { 'user-agent': 'Mozilla/5.0 (tarkov-offline-map data sync)' },
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const list = parseConflicts(await res.text());
      if (list.length) {
        result[id] = list.map((x) => x.id);
        withConflict += 1;
      }
    } catch (e) {
      process.stderr.write(`  ${id} 失败: ${e.message}\n`);
    }
    done += 1;
    if (done % 25 === 0) process.stdout.write(`  ${done}/${ids.length}…\n`);
    await sleep(120);
  }
}

const queue = [...ids];
await Promise.all(Array.from({ length: CONC }, () => worker(queue)));

// 去重 + 自反（A 说 B 冲突，B 不一定列了 A；互相补齐，渲染层就不用两边都查）
for (const [a, list] of Object.entries(result)) {
  for (const b of list) {
    if (b === a) continue;
    if (!result[b]) result[b] = [];
    if (!result[b].includes(a)) result[b].push(a);
  }
}

const sorted = Object.fromEntries(Object.entries(result).sort(([a], [b]) => a.localeCompare(b)));
fs.writeFileSync(OUT, `${JSON.stringify(sorted, null, 2)}\n`, 'utf-8');
process.stdout.write(`完成：${ids.length} 个任务，${withConflict} 个有冲突，输出 ${Object.keys(sorted).length} 条 → ${path.relative(ROOT, OUT)}\n`);
