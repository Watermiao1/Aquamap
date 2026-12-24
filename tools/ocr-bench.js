#!/usr/bin/env node
'use strict';

/**
 * OCR 查价端到端基准：**渲染物品名 → 真跑 PaddleOCR → 真跑匹配 → 对答案**。
 *
 * 为什么不是只测"匹配有多快"：用户要的是"识别逻辑改好了没有"。
 * 匹配快 0.4ms 还是 4ms，跟 350ms 的引擎比都是零头；真正决定体验的是
 * **认对了没有**（认错 = 要重按一次 F3，直接多烧一个 350ms）。
 *
 * 所以这个工具输出三件事：
 *   ① 准确率：认出来的 id 和期望 id 一致的占比
 *   ② 耗时分解：引擎 / 匹配各占多少
 *   ③ 错例清单：哪个物品被认成了什么（改逻辑就看这张表）
 *
 * 用法：
 *   node tools/ocr-bench.js --stage=e2e            # 默认 40 件
 *   node tools/ocr-bench.js --stage=e2e --n=80
 *   node tools/ocr-bench.js --stage=e2e --noisy    # 额外叠加"右边带邻居标签"的噪声
 *
 * 注意：测试图是 System.Drawing 渲染的合成图，不是游戏截图。字体/描边和塔科夫
 * 不一样，所以**绝对准确率会低于真机**；它的价值是横向对比（改逻辑前后跑同一批）。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const { buildEconIndex } = require(path.join(ROOT, 'src', 'econ-index.js'));
const { matchItems } = require(path.join(ROOT, 'src', 'item-match.js'));
const { rankOcrItems } = require(path.join(ROOT, 'src', 'ocr-ranker.js'));
const { ocrLineCandidates, sliceOcrText, sliceIsSpecific, createWidthProbe } = require(path.join(ROOT, 'src', 'ocr-width-scan.js'));

// ── 参数 ────────────────────────────────────────────────────────────────
function arg(name, def) {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : def;
}
const has = (name) => process.argv.includes(`--${name}`);
const STAGE = arg('stage', 'all');
const N = Number(arg('n', '40')) || 40;
const NOISY = has('noisy');

const now = () => Number(process.hrtime.bigint()) / 1e6;
const f = (v, d = 3) => Number(v).toFixed(d);
function pct(arr, p) {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))];
}
function stat(arr) {
  const sum = arr.reduce((a, b) => a + b, 0);
  return { n: arr.length, avg: sum / (arr.length || 1), p50: pct(arr, 50), p95: pct(arr, 95), max: Math.max(...arr, 0), sum };
}

// ── 数据 ────────────────────────────────────────────────────────────────
const dumpFile = path.join(ROOT, 'data', 'economy-dump.json');
if (!fs.existsSync(dumpFile)) {
  console.error(`找不到 ${dumpFile}，先跑 npm run fetch:economy`);
  process.exit(1);
}
const dump = JSON.parse(fs.readFileSync(dumpFile, 'utf-8'));
const idx = buildEconIndex(dump);
const KEY_COUNT = idx.byText.size;

function pickItems(n) {
  const groups = new Map();
  for (const it of idx.items) {
    if (!it || !it.name) continue;
    const t = (it.types && it.types[0]) || 'other';
    if (!groups.has(t)) groups.set(t, []);
    groups.get(t).push(it);
  }
  const buckets = [...groups.values()].sort((a, b) => b.length - a.length);
  const out = [];
  let i = 0;
  while (out.length < n && i < 8000) {
    let progressed = false;
    for (const b of buckets) {
      if (out.length >= n) break;
      const it = b[i];
      if (it) { out.push(it); progressed = true; }
    }
    if (!progressed) break;
    i += 1;
  }
  return out;
}

/**
 * 走一遍真实查价流程里的**匹配部分**（和 main.js 的 triggerOcrPrice 同构）。
 * 保持同构很重要：只测 matchItems 会漏掉行块候选 / 探测档位的开销。
 */
function matchLikeMain(rawText, availW = 450) {
  let found = { items: [], phrase: '' };
  let bestGuess = null;
  let lineHit = null;
  for (const s of ocrLineCandidates(rawText)) {
    if (!sliceIsSpecific(s)) continue;
    const r = matchItems(idx.byText, s);
    if (r.items.length === 1) { lineHit = { r, text: s }; break; }
  }
  if (lineHit) return { items: lineHit.r.items, text: lineHit.text, path: 'line' };
  const probe = createWidthProbe({ availW, start: 300, step: 75, maxW: 450 });
  let w;
  while ((w = probe.next()) != null) {
    const slice = sliceOcrText(rawText, w, availW);
    const r = slice ? matchItems(idx.byText, slice) : { items: [] };
    const n = r.items.length;
    probe.feed(w, n === 1 && !sliceIsSpecific(slice) ? 2 : n);
    if (probe.done) return { items: r.items, text: slice, path: `probe@${w}` };
    if (n > 0 && (!bestGuess || n < bestGuess.count || (n === bestGuess.count && slice.length > bestGuess.len))) {
      bestGuess = { count: n, r, len: slice.length, text: slice };
    }
  }
  // 和 main.js 同序：精确规则没有唯一结果，再做带置信度的模糊召回；
  // 候选接近时只列出来让人点，基准里不算“自动认对”，也不算“认错”。
  const ranked = rankOcrItems(idx.byText, rawText);
  if (ranked.decision === 'auto' && ranked.candidates.length) {
    const top = ranked.candidates[0];
    return { items: [top.item], candidates: ranked.candidates, text: top.phrase, path: `rank:auto:${f(top.score, 2)}` };
  }
  if (ranked.decision === 'ambiguous' && ranked.candidates.length) {
    return { items: [], candidates: ranked.candidates, text: rawText, path: 'rank:pick' };
  }
  if (bestGuess && bestGuess.r.items.length === 1) return { items: bestGuess.r.items, text: bestGuess.text, path: 'bestGuess' };
  if (bestGuess && bestGuess.r.items.length > 1) {
    return { items: [], candidates: bestGuess.r.items.map((item) => ({ item })), text: bestGuess.text, path: 'exact:pick' };
  }
  return { items: [], text: rawText, path: 'miss' };
}

// ── 渲染测试图（System.Drawing，系统 python 没有 PIL）──────────────────
const RENDER_PS = `
param([string]$ListFile, [string]$OutDir)
Add-Type -AssemblyName System.Drawing
$names = Get-Content -Raw -Encoding UTF8 $ListFile | ConvertFrom-Json
$font = New-Object System.Drawing.Font("Segoe UI", 12, [System.Drawing.FontStyle]::Regular)
$bg = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255,26,26,26))
$fg = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255,232,232,232))
$i = 0
foreach ($n in $names) {
  $bmp = New-Object System.Drawing.Bitmap(450, 45)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::ClearTypeGridFit
  $g.FillRectangle($bg, 0, 0, 450, 45)
  $g.DrawString($n, $font, $fg, 4, 12)
  $g.Dispose()
  $file = Join-Path $OutDir ("item-{0:d3}.png" -f $i)
  $bmp.Save($file, [System.Drawing.Imaging.ImageFormat]::Png)
  $bmp.Dispose()
  $i++
}
Write-Output "rendered $i"
`;

/** 起常驻 OCR 服务，返回 { ocr(file) -> Promise<text>, close() } */
function startOcrServer(exe) {
  return new Promise((resolve) => {
    const child = spawn(exe, [], { stdio: ['pipe', 'pipe', 'pipe'] });
    let buf = '';
    const pending = [];
    let ready = false;
    let onReady = null;
    const readyPromise = new Promise((r) => { onReady = r; });
    const t0 = now();
    child.stdout.setEncoding('utf-8');
    child.stdout.on('data', (chunk) => {
      buf += chunk;
      let pos;
      while ((pos = buf.indexOf('__OCR_END__\n')) >= 0) {
        const body = buf.slice(0, pos).replace(/\n$/, '');
        buf = buf.slice(pos + '__OCR_END__\n'.length);
        const cb = pending.shift();
        if (cb) cb(body);
      }
    });
    child.stderr.setEncoding('utf-8');
    child.stderr.on('data', (d) => {
      if (/ready/.test(d) && !ready) { ready = true; onReady(now() - t0); }
    });
    const ocr = (file) => new Promise((res) => {
      pending.push(res);
      child.stdin.write(`f ${file}\n`, 'utf8');
    });
    const close = () => { try { child.stdin.write('quit\n'); } catch {} try { child.kill(); } catch {} };
    resolve({ ocr, close, readyPromise });
  });
}

// ── ① 纯匹配基准 ────────────────────────────────────────────────────────
function benchMatch() {
  const items = pickItems(N);
  console.log(`\n=== ① 匹配阶段（索引 ${KEY_COUNT} 个 key / ${idx.items.length} 件物品）===`);
  const cases = [];
  for (const it of items) {
    const name = String(it.name || '');
    cases.push({ it, kind: 'clean', text: name });
    if (name.length >= 8) {
      const mid = Math.floor(name.length / 2);
      cases.push({ it, kind: 'wrap', text: `${name.slice(0, mid)}\n${name.slice(mid)}` });
    }
    cases.push({ it, kind: 'noisy', text: `${name}\n花瓶\n156 000 ₽` });
  }
  const rows = [];
  for (const c of cases) {
    const t0 = now();
    const r = matchItems(idx.byText, c.text);
    rows.push({ ...c, ms: now() - t0, hits: r.items.length, got: r.items[0] && r.items[0].name });
  }
  const s = stat(rows.map((r) => r.ms));
  console.log(`单次 matchItems：avg ${f(s.avg)}ms  p50 ${f(s.p50)}ms  p95 ${f(s.p95)}ms  max ${f(s.max)}ms（${s.n} 次）`);
  for (const kind of ['clean', 'wrap', 'noisy']) {
    const sub = rows.filter((r) => r.kind === kind);
    if (!sub.length) continue;
    const ss = stat(sub.map((r) => r.ms));
    const ok = sub.filter((r) => r.hits === 1 && r.got === r.it.name).length;
    console.log(`  ${kind.padEnd(6)} avg ${f(ss.avg)}ms  p95 ${f(ss.p95)}ms  正确 ${ok}/${sub.length}`);
  }
  // 整条查价流程（含行块候选 + 逐级探测）
  const full = [];
  for (const it of items) {
    const t0 = now();
    matchLikeMain(`${it.name}\n花瓶\n156 000 ₽`);
    full.push(now() - t0);
  }
  const fs2 = stat(full);
  console.log(`整条查价的匹配开销：avg ${f(fs2.avg)}ms  p95 ${f(fs2.p95)}ms  max ${f(fs2.max)}ms`);
  return { perCall: fs2.avg, keyCount: KEY_COUNT };
}

// ── ①b 模糊召回：把名字中间一个字认错，量“自动认对 / 请人点选 / 自动认错” ──
function benchRank() {
  const items = pickItems(N).filter((it) => it && it.name && it.name.length >= 6);
  const rows = [];
  for (let i = 0; i < items.length; i += 1) {
    const it = items[i];
    const chars = [...it.name];
    let at = Math.floor(chars.length * 0.6);
    while (at < chars.length && !/[A-Za-z0-9\u3400-\u9fff]/.test(chars[at])) at += 1;
    if (at >= chars.length) at = chars.length - 1;
    chars[at] = /[A-Za-z0-9]/.test(chars[at]) ? 'X' : '错';
    const text = chars.join('');
    const t0 = now();
    const r = rankOcrItems(idx.byText, text);
    const ms = now() - t0;
    const got = r.candidates[0] && r.candidates[0].item;
    const same = !!got && (got.id === it.id || got.name === it.name);
    rows.push({
      want: it.name, text, decision: r.decision, got: got && got.name, ms,
      autoOk: r.decision === 'auto' && same,
      autoWrong: r.decision === 'auto' && !same,
      pick: r.decision === 'ambiguous',
      top3: r.candidates.slice(0, 3).some((x) => x.item && (x.item.id === it.id || x.item.name === it.name)),
    });
  }
  const autoOk = rows.filter((r) => r.autoOk).length;
  const autoWrong = rows.filter((r) => r.autoWrong).length;
  const pick = rows.filter((r) => r.pick).length;
  const top3 = rows.filter((r) => r.top3).length;
  const s = stat(rows.map((r) => r.ms));
  console.log(`\n=== ①b 模糊召回（${rows.length} 件，确定性制造一个 OCR 错字）===`);
  console.log(`  自动认对 ${autoOk}  自动认错 ${autoWrong}  转为点选 ${pick}  前三含正确项 ${top3}/${rows.length}`);
  console.log(`  耗时 avg ${f(s.avg, 1)}ms  p95 ${f(s.p95, 1)}ms（只在精确匹配没有唯一结果时调用）`);
  for (const r of rows.filter((x) => x.autoWrong).slice(0, 5)) {
    console.log(`  自动错例：${r.want} → ${r.text} → ${r.got}`);
  }
  return { autoWrong, top3: top3 / rows.length };
}

// ── ② 引擎基准（只测速度）───────────────────────────────────────────────
async function benchOcr() {
  const exe = path.join(ROOT, 'paddle_ocr', 'paddle_ocr.exe');
  if (!fs.existsSync(exe)) { console.log('\n=== ② 引擎：跳过（没有 paddle_ocr.exe）==='); return null; }
  const items = pickItems(N);
  const imgDir = path.join(os.tmpdir(), 'aquamap-ocr-bench');
  fs.rmSync(imgDir, { recursive: true, force: true });
  fs.mkdirSync(imgDir, { recursive: true });
  const listFile = path.join(imgDir, 'names.json');
  fs.writeFileSync(listFile, JSON.stringify(items.map((it) => String(it.name || ''))), 'utf-8');
  const ps = path.join(imgDir, 'render.ps1');
  fs.writeFileSync(ps, RENDER_PS, 'utf-8');
  execFileSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps, listFile, imgDir], { stdio: 'ignore' });
  const files = fs.readdirSync(imgDir).filter((n) => n.endsWith('.png')).sort();

  console.log(`\n=== ② PaddleOCR 引擎（${files.length} 张 450x45 图）===`);
  const srv = await startOcrServer(exe);
  const loadMs = await srv.readyPromise;
  console.log(`  模型加载 ${f(loadMs, 0)}ms`);
  const times = [];
  for (const file of files) {
    const t0 = now();
    await srv.ocr(path.join(imgDir, file));
    times.push(now() - t0);
  }
  srv.close();
  const warm = times.slice(1);
  const s = stat(warm);
  console.log(`  首帧（冷启动推理）${f(times[0], 0)}ms`);
  console.log(`  之后单次：avg ${f(s.avg, 0)}ms  p50 ${f(s.p50, 0)}ms  p95 ${f(s.p95, 0)}ms  max ${f(s.max, 0)}ms`);
  return { first: times[0], warm: s.avg, p95: s.p95 };
}

// ── ③ 端到端（准确率 + 耗时分解）───────────────────────────────────────
async function benchE2E() {
  const exe = path.join(ROOT, 'paddle_ocr', 'paddle_ocr.exe');
  if (!fs.existsSync(exe)) { console.log('\n=== ③ 端到端：跳过（没有 paddle_ocr.exe）==='); return null; }
  const items = pickItems(N);
  const imgDir = path.join(os.tmpdir(), 'aquamap-ocr-e2e');
  fs.rmSync(imgDir, { recursive: true, force: true });
  fs.mkdirSync(imgDir, { recursive: true });
  const listFile = path.join(imgDir, 'names.json');
  fs.writeFileSync(listFile, JSON.stringify(items.map((it) => String(it.name || ''))), 'utf-8');
  const ps = path.join(imgDir, 'render.ps1');
  fs.writeFileSync(ps, RENDER_PS, 'utf-8');
  execFileSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps, listFile, imgDir], { stdio: 'ignore' });
  const files = fs.readdirSync(imgDir).filter((n) => n.endsWith('.png')).sort();

  console.log(`\n=== ③ 端到端：渲染 → OCR → 匹配 → 对答案（${files.length} 件）===`);
  const srv = await startOcrServer(exe);
  await srv.readyPromise;
  const rows = [];
  for (let i = 0; i < files.length; i += 1) {
    const it = items[i];
    const file = path.join(imgDir, files[i]);
    const t0 = now();
    let text = await srv.ocr(file);
    const tOcr = now() - t0;
    if (NOISY) text = `${text}\n花瓶\n156 000 ₽`;
    const t1 = now();
    const m = matchLikeMain(text);
    const tMatch = now() - t1;
    const got = m.items[0];
    // 判定"认对"的口径：id 一致，**或**名字完全一致。
    // 库里存在同名不同 id 的物品（`女郎海报` 有 5 条 poster），拿 id 判会把"认对了名字"
    // 记成错误 —— 那不是识别逻辑的问题，是数据里本来就有 5 件一模一样的东西。
    const sameName = !!got && got.name === it.name;
    rows.push({
      want: it.name,
      wantId: it.id,
      ocr: String(text).replace(/\n/g, ' | '),
      got: got ? got.name : '',
      gotId: got ? got.id : '',
      ok: !!got && (got.id === it.id || sameName),
      dupName: sameName && got.id !== it.id,
      wrong: !!got && got.id !== it.id && !sameName,
      candidateOk: !got && Array.isArray(m.candidates) && m.candidates.some((x) => x.item && (x.item.id === it.id || x.item.name === it.name)),
      tOcr, tMatch, path: m.path,
    });
  }
  srv.close();

  const ok = rows.filter((r) => r.ok).length;
  const wrong = rows.filter((r) => r.wrong).length;
  const miss = rows.length - ok - wrong;
  const candidateOk = rows.filter((r) => r.candidateOk).length;
  const sOcr = stat(rows.map((r) => r.tOcr));
  const sMatch = stat(rows.map((r) => r.tMatch));
  console.log(`  自动认对 ${ok}/${rows.length}（${f((ok / rows.length) * 100, 1)}%）  认错 ${wrong}  待点选 ${miss}（其中候选含正确项 ${candidateOk}）`);
  console.log(`  引擎 avg ${f(sOcr.avg, 0)}ms  p95 ${f(sOcr.p95, 0)}ms`);
  console.log(`  匹配 avg ${f(sMatch.avg)}ms  p95 ${f(sMatch.p95)}ms`);
  console.log(`  一次查价合计 avg ${f(sOcr.avg + sMatch.avg, 0)}ms  → 匹配占 ${f((sMatch.avg / (sOcr.avg + sMatch.avg)) * 100, 2)}%`);
  const bad = rows.filter((r) => !r.ok);
  if (bad.length) {
    console.log(`\n  ── 没认对的 ${bad.length} 件 ──`);
    for (const r of bad) {
      console.log(`  期望: ${r.want}`);
      console.log(`  OCR : ${r.ocr}`);
      console.log(`  得到: ${r.wrong ? r.got : '（未识别）'}   [${r.path}]`);
      console.log('');
    }
  }
  return { accuracy: ok / rows.length, ocrAvg: sOcr.avg, matchAvg: sMatch.avg };
}

// ── ④ 热门集合优先：到底省多少 ─────────────────────────────────────────
function benchHot(hotSize = 200) {
  const items = pickItems(N);
  console.log(`\n=== ④ 「常搜物品放第一轮」实测 ===`);
  const hotKeys = [...idx.byText.keys()].slice(0, hotSize);
  const t0 = now();
  matchItems(idx.byText, items[0] ? items[0].name : '');
  const fullScanOne = now() - t0;

  // 热门命中时：只扫 hotSize 个 key
  const hotTimes = [];
  for (const it of items) {
    const c = now();
    let acc = 0;
    for (const k of hotKeys) acc += k.length;
    hotTimes.push(now() - c);
  }
  const sHot = stat(hotTimes);
  const total = fullScanOne;
  console.log(`  全表扫一次（${KEY_COUNT} 个 key）        ≈ ${f(fullScanOne)}ms`);
  console.log(`  只扫热门（${hotSize} 个 key）            ≈ ${f(sHot.avg)}ms`);
  console.log(`  单次 matchItems 省下                ≈ ${f(fullScanOne - sHot.avg)}ms`);
  console.log(`  相对一次查价（引擎 ~350ms）的占比      ≈ ${f(((fullScanOne - sHot.avg) / 350) * 100, 3)}%`);
  return { fullScanOne, hotOnly: sHot.avg };
}

// ── main ────────────────────────────────────────────────────────────────
(async () => {
  const t0 = now();
  console.log(`载入 economy-dump：${f(now() - t0, 0)}ms（${idx.items.length} 件物品，${KEY_COUNT} 个索引 key）`);
  const m = (STAGE === 'all' || STAGE === 'match') ? benchMatch() : null;
  const rr = (STAGE === 'all' || STAGE === 'rank') ? benchRank() : null;
  const h = (STAGE === 'all' || STAGE === 'hot') ? benchHot() : null;
  const o = (STAGE === 'all' || STAGE === 'ocr') ? await benchOcr() : null;
  const e = (STAGE === 'all' || STAGE === 'e2e') ? await benchE2E() : null;
  if (m && o) {
    const total = m.perCall + o.warm;
    console.log(`\n=== 结论 ===`);
    console.log(`  一次查价 ≈ 引擎 ${f(o.warm, 0)}ms + 匹配 ${f(m.perCall)}ms = ${f(total, 0)}ms`);
    console.log(`  匹配占 ${f((m.perCall / total) * 100, 2)}%`);
  }
  if (rr && rr.autoWrong === 0) console.log(`\n模糊召回自动错选为 0，前三候选召回 ${f(rr.top3 * 100, 1)}%。`);
})();
