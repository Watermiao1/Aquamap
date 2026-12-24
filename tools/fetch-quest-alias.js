#!/usr/bin/env node
/**
 * 任务 id 别名表脚本（构建期跑一次，之后应用完全离线）
 *
 * ## 干什么
 *
 * 塔科夫把一部分任务按游戏模式拆成了两套**独立**任务：PVP 一套、PVE 一套。
 * 名字和目标完全一样，但 BSG 给了两个不同的 24 位 id。而 `tools/fetch-quests.js`
 * 只抓 `/regular`（= PVP 那套），所以任务库里只有 PVP 的 id。
 *
 * 玩家在 PVE 里做同名任务时，日志里的 id 在库里查不到 → 界面不勾选、不完成，
 * 而且不报任何错。用户 2026-12-09 报的「结尾带着 (PVP) 的任务不会日志自动识别」
 * 就是这么来的：那 23 个 id 分叉的任务，恰好全被 tarkov.dev 标了（PVP）后缀。
 *
 * 这个脚本把分叉的 id 抓出来，生成一张 `PVE id -> regular id` 的单向映射表，
 * 让主进程在任务事件入库前折回任务库已有的那条。详见 `src/quest-alias.js`。
 *
 * ## 配对方式
 *
 * 按 `wikiLink` 配对，**不按名字**：名字有中英双语 + 后缀差异，不可靠；
 * wikiLink 是 Fandom 的页面地址，同一页 = 同一个任务，实测 494/494 全部配上。
 *
 * ## 数据源
 *   https://json.tarkov.dev/regular/tasks
 *   https://json.tarkov.dev/pve/tasks
 *
 * ## 输出
 *   data/quest-id-alias.json
 *
 * ## 用法
 *   node tools/fetch-quest-alias.js
 *   需要代理时: HTTPS_PROXY=http://127.0.0.1:7892 node tools/fetch-quest-alias.js
 *   不联网调试: node tools/fetch-quest-alias.js --from-dir=<dir>   （读 <dir>/regular-tasks.json 与 <dir>/pve-tasks.json）
 */
const fs = require('fs');
const path = require('path');

const REPO = path.join(__dirname, '..');
const OUT = path.join(REPO, 'data', 'quest-id-alias.json');
const DUMP = path.join(REPO, 'data', 'quests-dump.json');

const arg = (name, dflt) => {
  const a = process.argv.find((x) => x.startsWith(`--${name}`));
  return a && a.includes('=') ? a.split('=')[1] : dflt;
};
const FROM_DIR = arg('fromDir', null);

/** 同上一个脚本：node 的 fetch 不认 HTTPS_PROXY，失败时退回 curl 走代理 */
async function get(mode) {
  if (FROM_DIR) {
    const f = path.join(FROM_DIR, `${mode}-tasks.json`);
    console.log(`[local] ${mode} <- ${f}`);
    return JSON.parse(fs.readFileSync(f, 'utf8')).data;
  }
  const url = `https://json.tarkov.dev/${mode}/tasks`;
  try {
    const rsp = await fetch(url);
    if (!rsp.ok) throw new Error(`HTTP ${rsp.status}`);
    const json = await rsp.json();
    console.log(`[fetch] ${mode} ok`);
    return json.data;
  } catch (e) {
    const proxy = process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy;
    if (!proxy) throw new Error(`${mode}: ${e.message}`);
    console.log(`[fetch] ${mode} 直连失败(${e.message})，改用 curl 走代理 ${proxy}`);
    const { execFileSync } = require('child_process');
    const buf = execFileSync('curl', ['-sS', '--max-time', '180', '-x', proxy, url], { maxBuffer: 128 * 1024 * 1024 });
    return JSON.parse(buf.toString('utf8')).data;
  }
}

/** `data.tasks` 是 id -> task 的对象；兼容上游哪天改成数组 */
function taskList(data) {
  const t = data && data.tasks;
  if (!t) return [];
  return Array.isArray(t) ? t : Object.values(t);
}

/** wikiLink -> id（没有 wikiLink 的没法配对，直接跳过） */
function wikiIndex(list) {
  const map = new Map();
  for (const t of list) {
    const w = String((t && t.wikiLink) || '').trim();
    if (!w || !t.id) continue;
    map.set(w, String(t.id).toLowerCase());
  }
  return map;
}

(async () => {
  const [regData, pveData] = await Promise.all([get('regular'), get('pve')]);
  const reg = taskList(regData);
  const pve = taskList(pveData);
  console.log(`regular ${reg.length} 条 / pve ${pve.length} 条`);

  const regWiki = wikiIndex(reg);
  const pveWiki = wikiIndex(pve);

  // 任务库里已有的 id：别名只指向"库里真有的那条"，否则折过去照样查不到，白折腾
  let known = null;
  try {
    const dump = JSON.parse(fs.readFileSync(DUMP, 'utf8'));
    known = new Set((dump.tasks || []).map((t) => String(t.id).toLowerCase()));
  } catch {
    console.log('[warn] 读不到 quests-dump.json，跳过"目标 id 必须在库里"这层校验');
  }

  const alias = {};
  let same = 0;
  let split = 0;
  let skippedNoTarget = 0;
  const missing = [];
  for (const [wiki, pveId] of pveWiki) {
    const regId = regWiki.get(wiki);
    if (!regId) { missing.push(wiki); continue; }
    if (regId === pveId) { same++; continue; }
    if (known && !known.has(regId)) { skippedNoTarget++; continue; }
    alias[pveId] = regId;
    split++;
  }

  const doc = {
    fetchedAt: new Date().toISOString(),
    source: 'https://json.tarkov.dev/{regular,pve}/tasks',
    note: 'PVE 任务 id -> regular(PVP) 任务 id。同一个任务按模式拆成两套 id 时，'
      + '把日志里的 PVE id 折回任务库已有的那条。由 tools/fetch-quest-alias.js 生成，别手改。',
    stats: {
      regular: reg.length,
      pve: pve.length,
      sameId: same,          // 两边 id 相同，不需要别名
      splitId: split,        // id 分叉，已写进 alias
      skippedNoTarget,       // regular id 不在 quests-dump.json 里，跳过
      pveOnly: missing.length, // pve 有、regular 没有的任务（只在 PVE 存在的，别名无处可指）
    },
    alias,
  };
  fs.writeFileSync(OUT, JSON.stringify(doc, null, 1) + '\n', 'utf8');
  console.log(`[out] ${OUT}`);
  console.log(`  同 id ${same} / 分叉 ${split} / 跳过(库里没有) ${skippedNoTarget} / 仅 PVE ${missing.length}`);
  if (missing.length) console.log(`  仅 PVE 的任务（无 regular 对应，暂不处理）: ${missing.length} 条`);
})();
