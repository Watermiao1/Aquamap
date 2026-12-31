#!/usr/bin/env node
/**
 * 抓剧情分支：原站用 `preview_choices` 让服务端按选择重新渲染整页，
 * 本地 storylines.json 只有默认页。这个脚本把每条剧情的选择组合各抓一遍，
 * 把「选择 -> 步骤列表」存进 `storylines[].variants`（`steps` 仍是默认页，测试不动）。
 *
 * 用法：node tools/fetch-storyline-branches.js [--refresh]
 * 产物：data/storylines-branches.json（独立文件，不覆盖上游抓的 storylines.json）
 */
const fs = require('fs');
const path = require('path');
const { parseSteps, makeImageResolver } = require('./fetch-storylines.js');

const REPO = path.join(__dirname, '..');
const DATA = path.join(REPO, 'data', 'storylines.json');
const OUT = path.join(REPO, 'data', 'storylines-branches.json');
const BASE = 'https://www.eftarkov.com';
const UA = 'AquaMap/2.5 (+https://github.com/Watermiao1/Aquamap)';
const REFRESH = process.argv.includes('--refresh');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchText(url, tries = 3) {
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url, { headers: { 'user-agent': UA, accept: 'text/html' } });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return await r.text();
    } catch (e) {
      last = e;
      await sleep(600 * (i + 1));
    }
  }
  throw new Error(`抓取失败 ${url}: ${last && last.message}`);
}

function cartesian(keys) {
  let out = [{}];
  for (const k of keys) {
    const next = [];
    for (const base of out) for (const v of k.values) next.push({ ...base, [k.key]: v });
    out = next;
  }
  return out;
}

function pageUrl(id, choices) {
  const q = Object.keys(choices).length ? `?preview_choices=${encodeURIComponent(JSON.stringify(choices))}` : '';
  return `${BASE}/storyline/${id}${q}`;
}

function choiceKeysOf(steps) {
  return [...new Set((steps || []).filter((s) => s.kind === 'choice')
    .map((s) => String(s.objId || '').replace(/^choice:/, '')))];
}

function preludeOf(html) {
  const m = /data-source-storyline-id="([0-9a-f]{24})"[\s\S]{0,400}?data-source-choice-key="([^"]+)"/.exec(html);
  return m ? { storyId: m[1], choiceKey: m[2] } : null;
}

async function main() {
  const dump = JSON.parse(fs.readFileSync(DATA, 'utf8'));
  const resolver = makeImageResolver();
  const outVariants = {};
  let changed = 0;

  for (const sl of dump.storylines || []) {
    const baseHtml = await fetchText(pageUrl(sl.id, {}));
    const baseSteps = parseSteps(baseHtml, { resolveImage: resolver.resolve });
    const own = choiceKeysOf(baseSteps);
    const pre = preludeOf(baseHtml);
    const keys = own.map((k) => ({ key: k, values: (baseSteps.find((s) => s.objId === `choice:${k}`)?.options || []).map((o) => o.value) }));
    if (pre) {
      // 前置剧情的选择键属于另一条剧情，只影响当前页的后续分支。
      const preHtml = await fetchText(pageUrl(pre.storyId, {}));
      const preSteps = parseSteps(preHtml, { resolveImage: resolver.resolve });
      const preStep = preSteps.find((s) => s.objId === `choice:${pre.choiceKey}`);
      if (preStep && preStep.options) keys.push({ key: `${pre.storyId}:choice:${pre.choiceKey}`, values: preStep.options.map((o) => o.value) });
    }
    if (!keys.length) continue;

    const variants = [{ when: {}, steps: baseSteps }];
    // 先抓“只选本剧情、不选前置”的组合：用户可能只在门票里选结局，
    // 原站这时也会按结局重排（前置没选就按默认/未选处理），不能逼他先去别的剧情点。
    const ownKeys = keys.filter((k) => !k.key.includes(':choice:'));
    const combos = cartesian(keys);
    if (pre && ownKeys.length) combos.push(...cartesian(ownKeys));
    for (const combo of combos) {
      // 组合里的键可能是 `case_choice` 或 `68cb...:choice:case_choice`；
      // 传给原站的 preview_choices 只要 choice key（跨剧情的前置键用原名）。
      const q = {};
      const when = {};
      for (const [k, v] of Object.entries(combo)) {
        if (k.includes(':choice:')) {
          when[k] = v;
          q[k.split(':choice:')[1]] = v;
        } else {
          when[`${sl.id}:choice:${k}`] = v;
          q[k] = v;
        }
      }
      const html = await fetchText(pageUrl(sl.id, q));
      const steps = parseSteps(html, { resolveImage: resolver.resolve });
      if (!steps.length) continue;
      const sig = JSON.stringify(when);
      if (variants.some((v) => JSON.stringify(v.when) === sig)) continue;
      variants.push({ when, steps });
      await sleep(80);
    }
    // 只有真的出现分支才写，避免把没有选择的剧情也塞一份 variants。
    if (variants.length > 1) {
      outVariants[sl.id] = variants;
      changed++;
      console.log(`[branch] ${sl.name}: ${variants.length} 个变体（${variants.map((v) => Object.keys(v.when).length).join('/')} 条件）`);
    }
  }

  if (!changed) {
    console.log('没有可写的分支');
    return;
  }
  // 分支页面里的图片不一定出现在默认剧情页，必须把 resolver 收集到的
  // 新图片一起落盘，否则分支数据会引用不存在的 storyline-images 文件。
  const shotDir = path.join(REPO, 'data', 'storyline-images');
  fs.mkdirSync(shotDir, { recursive: true });
  let shotOk = 0, shotFail = 0;
  for (const rec of resolver.seen.values()) {
    const dst = path.join(shotDir, rec.local);
    if (fs.existsSync(dst) && fs.statSync(dst).size > 0) { shotOk++; continue; }
    try {
      const r = await fetch(`${BASE}${rec.remote}`, { headers: { 'user-agent': UA } });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      fs.writeFileSync(dst, Buffer.from(await r.arrayBuffer()));
      shotOk++;
    } catch (e) { shotFail++; console.warn(`[branch-image] ${rec.local} 失败: ${e.message}`); }
  }
  console.log(`[branch-image] 本地 ${shotOk}，失败 ${shotFail}`);
  const payload = {
    fetchedAt: new Date().toISOString(),
    source: 'www.eftarkov.com/storyline（preview_choices 分支）',
    variants: outVariants,
  };
  fs.writeFileSync(OUT, JSON.stringify(payload));
  console.log(`[out] ${OUT} 已写入 ${changed} 条剧情的 variants`);
}

main().catch((e) => { console.error('[fail]', e && e.message ? e.message : e); process.exit(1); });
