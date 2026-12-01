#!/usr/bin/env node
/**
 * 剧情（storyline）数据快照 —— 构建期跑一次，应用里完全离线
 *
 * 数据源: https://www.eftarkov.com/storyline        （列表，10 条）
 *         https://www.eftarkov.com/storyline/<id>   （详情，步骤）
 * 该站没有公开 API，只能解析服务端渲染的 HTML。原始页面缓存到
 * build/upstream/storylines/<id>.html（--refresh 强制重抓）。
 *
 * 输出: data/storylines.json
 *   { fetchedAt, source, attribution,
 *     storylines: [{ id, order, name, icon, total,
 *                    steps: [{ index, objId, title, kind, guide, guideHtml,
 *                              images[], items[], map, maps[] }] }] }
 *   kind: goal | item | key | choice
 *   guide     : 纯文本（搜索/兜底用）
 *   guideHtml : 白名单清洗过的富文本（p/br/strong/em/ul/li/img），img 的 src 已换成本地相对路径
 *   images    : 本步攻略里出现的截图（storyline-images/xxx.webp）
 *   maps      : [{ mapId, mapName, markerId, floor, layer, x, y, w, h }]
 *               x/y 是上游地图的像素坐标，w/h 是那张图的像素尺寸 ——
 *               **x/w、y/h 就是归一化坐标**，跟本项目的 project() 归一化空间一致
 *               （实测 36 个任务点平均误差 1.4% 图宽，见 test/storylines.test.js）
 *   map       : maps[0] 的别名（老代码/老测试还在用）
 *   图标: data/storyline-icons/<id>.webp   攻略截图: data/storyline-images/<name>.webp
 *
 * 用法:
 *   node tools/fetch-storylines.js [--refresh] [--cache=build/upstream] [--no-images]
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const REPO = path.join(__dirname, '..');
const OUT = path.join(REPO, 'data', 'storylines.json');
const ICONS = path.join(REPO, 'data', 'storyline-icons');
const SHOTS = path.join(REPO, 'data', 'storyline-images');
const BASE = 'https://www.eftarkov.com';
const LIST_URL = `${BASE}/storyline`;
const UA = 'tarkov-offline-map/2.5 (+https://github.com/neppure/tarkov-offline-map)';

const arg = (name, dflt) => {
  const a = process.argv.find((x) => x.startsWith(`--${name}`));
  return a && a.includes('=') ? a.split('=')[1] : dflt;
};
const CACHE = path.resolve(REPO, arg('cache', path.join('build', 'upstream', 'storylines')));
const RAW = path.resolve(REPO, 'build', 'upstream', 'story-images', 'raw');
const REFRESH = process.argv.includes('--refresh');
const NO_IMAGES = process.argv.includes('--no-images');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function retry(label, fn, tries = 3) {
  let lastErr;
  for (let i = 0; i < tries; i++) {
    try { return await fn(); } catch (e) { lastErr = e; await sleep(700 * (i + 1)); }
  }
  throw new Error(`${label} 失败：${lastErr && lastErr.message}`);
}

function decode(s) {
  return String(s)
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(Number(d)));
}
const strip = (s) => decode(String(s).replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();

async function getText(url, cacheFile) {
  if (!REFRESH && cacheFile && fs.existsSync(cacheFile) && fs.statSync(cacheFile).size > 1024) {
    return fs.readFileSync(cacheFile, 'utf8');
  }
  const text = await retry(url, async () => {
    const r = await fetch(url, { headers: { 'user-agent': UA, accept: 'text/html' } });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return r.text();
  });
  if (cacheFile) {
    fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
    fs.writeFileSync(cacheFile, text);
  }
  return text;
}

/** 列表页：<a data-storyline-card="<id>" data-storyline-order data-storyline-total ...> */
function parseList(html) {
  const out = [];
  const re = /<a href="\/storyline\/([0-9a-f]{24})"[^>]*data-storyline-card="([0-9a-f]{24})"[^>]*data-storyline-order="(\d+)"[^>]*data-storyline-total="(\d+)"/g;
  let m;
  while ((m = re.exec(html))) {
    const id = m[2];
    // 名字在后面的 storyline-list-icon title 里
    const tail = html.slice(m.index, m.index + 2000);
    const t = tail.match(/storyline-list-icon" title="([^"]*)"/);
    out.push({ id, order: Number(m[3]), total: Number(m[4]), name: t ? decode(t[1]).trim() : '' });
  }
  return out;
}

/** 从 startIdx 处的 <div ...> 取出它内部的 HTML（自己数嵌套，不能用非贪婪匹配） */
function divInner(html, startIdx) {
  const open = html.indexOf('>', startIdx);
  if (open < 0) return '';
  let depth = 1;
  const re = /<(\/?)div\b/gi;
  re.lastIndex = open + 1;
  let m;
  while ((m = re.exec(html))) {
    if (m[1] === '/') {
      depth--;
      if (depth === 0) return html.slice(open + 1, m.index);
    } else depth++;
  }
  return html.slice(open + 1);
}

/** 找 class 里带 needle 的所有 div，返回它们内部的 HTML */
function blocksByClass(html, needle) {
  const out = [];
  let from = 0;
  for (;;) {
    const i = html.indexOf(needle, from);
    if (i < 0) break;
    from = i + needle.length;
    const start = html.lastIndexOf('<div', i);
    if (start < 0) continue;
    out.push(divInner(html, start));
  }
  return out;
}

/** 允许留在攻略富文本里的标签（其余只去标签、留文字，避免上游塞脚本/样式进来） */
const ALLOWED_TAGS = new Set([
  'p', 'br', 'strong', 'b', 'em', 'i', 'u', 's', 'del', 'sub', 'sup',
  'ul', 'ol', 'li', 'blockquote', 'span', 'h3', 'h4', 'h5',
]);

/**
 * 攻略富文本清洗 + 图片地址本地化。
 *
 * 上游给的是编辑器导出的 HTML（带 class/style/data-*、`<a>` 外链、`<img>` 截图）。
 * 我们只要"能读的排版 + 截图"，所以：
 *  - 白名单外的标签一律**去掉标签保留文字**（不是整段删掉，不然攻略就没了）；
 *  - img 只保留 src/alt，src 换成 data/ 下的相对路径；指不到本地文件就整张丢掉；
 *  - 所有属性（on*、style、class、data-*）全部剥掉 —— 渲染层要 innerHTML 它，
 *    不清洗等于把上游的 HTML 直接塞进页面。
 *
 * @param {string} html 原始片段
 * @param {(src:string)=>string|null} resolve 远端图片路径 -> 本地相对路径
 */
function sanitizeGuide(html, resolve) {
  const src = String(html)
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, '');
  const out = src.replace(/<[^>]*>/g, (tag) => {
    if (/^<\s*img\b/i.test(tag)) {
      const m = tag.match(/\bsrc\s*=\s*["']([^"']+)["']/i);
      const local = m ? resolve(m[1]) : null;
      return local ? `<img src="${local}" alt="">` : '';
    }
    const m = tag.match(/^<\s*(\/?)\s*([a-zA-Z0-9]+)/);
    if (!m) return '';
    const name = m[2].toLowerCase();
    if (!ALLOWED_TAGS.has(name)) return '';
    if (name === 'br') return '<br>';
    return m[1] ? `</${name}>` : `<${name}>`;
  });
  return out
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/(?:<p>\s*<\/p>)+/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * 详情页：按块切，逐块抠字段。
 *
 * 有两种块：
 *  - 普通步骤（obj-block）：序号 + obj-title + 说明 + 物品 + 地图面板；
 *  - 分支选择（story-choice-card，渲染在独立的 #storyChoiceList 里，序号照样占一格）：
 *    「选择是否上交箱子」这种，带两个选项和各自的后果。
 * 两种块都带 data-story-step，所以一次遍历就能收全（漏了 choice 会少一步，
 * 实测 陨落星辰/神秘蓝焰/门票 三条各少 1 步，就是它）。
 *
 * @param {string} html 详情页
 * @param {{resolveImage?:(src:string)=>string|null}} [opts]
 */
function parseSteps(html, opts = {}) {
  const resolveImage = typeof opts.resolveImage === 'function' ? opts.resolveImage : (s) => s;
  // 按块切：普通步骤是 div.obj-block，分支选择是 div.story-choice-card。
  // 不能按 data-story-step 切 —— 那个属性在标签里排得比 data-choice-key 靠后，
  // 切完就把选择支的 key 甩到上一块去了。
  const parts = html.split(/(?=<div class="(?:obj-block|story-choice-card)\b)/).slice(1);
  const steps = [];
  for (const raw of parts) {
    const index = Number((raw.match(/obj-index[^>]*>\s*(\d+)\s*</) || [])[1] || 0);

    const choiceKey = /^<div class="story-choice-card\b/.test(raw)
      ? (raw.match(/data-choice-key="([^"]*)"/) || [])[1]
      : null;
    if (choiceKey) {
      const title = strip((raw.match(/<strong>([\s\S]*?)<\/strong>/) || [])[1] || '');
      if (!title || !index) continue;
      const desc = strip((raw.match(/story-choice-desc"[^>]*>([\s\S]*?)<\/div>/) || [])[1] || '');
      const options = [];
      const ore = /data-option-value="([^"]*)"[\s\S]*?story-choice-option-title">([\s\S]*?)<\/span>[\s\S]*?story-choice-option-desc">([\s\S]*?)<\/span>/g;
      let om;
      while ((om = ore.exec(raw))) {
        options.push({ value: om[1], title: strip(om[2]), desc: strip(om[3]) });
      }
      steps.push({
        index,
        objId: `choice:${choiceKey}`,
        title,
        kind: 'choice',
        guide: desc || null,
        guideHtml: desc ? `<p>${desc}</p>` : null,
        images: [],
        items: [],
        options,
        map: null,
        maps: [],
      });
      continue;
    }

    const objId = (raw.match(/data-obj-id="([0-9a-f]{24})"/) || [])[1];
    if (!objId) continue;
    const title = strip((raw.match(/obj-title[^>]*>([\s\S]*?)<\/h3>/) || [])[1] || '');
    if (!title) continue;

    // 攻略：一个步骤可能有多段（按目标分组各一段），全收。
    // 注意**不能**按"有没有文字"过滤：很多攻略块整段就是一张截图（`<p><img></p>`），
    // 文字为空但图是真的 —— 早期版本就是这么把截图全丢了的。
    const guideBlocks = blocksByClass(raw, 'story-objective-general-guide');
    const guideHtml = guideBlocks
      .map((b) => sanitizeGuide(b, resolveImage))
      .filter((s) => s && (strip(s) || /<img\s/i.test(s)))
      .join('\n');
    const guide = strip(guideHtml) || null;
    const images = [];
    const imgRe = /<img src="([^"]+)"/g;
    let im0;
    while ((im0 = imgRe.exec(guideHtml))) {
      if (!images.includes(im0[1])) images.push(im0[1]);
    }

    // 地图面板：一个步骤可能有多个（几个点位 / 几张图），每个面板 = 一个上游标记点
    const maps = [];
    const panelRe = /data-story-og-panel="/g;
    let pm;
    while ((pm = panelRe.exec(raw))) {
      const start = raw.lastIndexOf('<div', pm.index);
      if (start < 0) continue;
      const inner = divInner(raw, start);
      const markerId = (raw.slice(pm.index).match(/^data-story-og-panel="([0-9a-f]{24})"/) || [])[1];
      const img = inner.match(/src="\/assets\/maps\/([0-9a-f]{24})\/([^"]+)\.svg"[^>]*alt="([^"]*)"/);
      const x = Number((inner.match(/data-marker-x="([-\d.]+)"/) || [])[1]);
      const y = Number((inner.match(/data-marker-y="([-\d.]+)"/) || [])[1]);
      const w = Number((inner.match(/data-map-width="([-\d.]+)"/) || [])[1]);
      const h = Number((inner.match(/data-map-height="([-\d.]+)"/) || [])[1]);
      if (!img || !markerId || !Number.isFinite(x) || !Number.isFinite(y) || !(w > 0) || !(h > 0)) continue;
      const floorTxt = strip((inner.match(/story-og-floor"[^>]*>([\s\S]*?)<\/span>/) || [])[1] || '');
      maps.push({
        mapId: img[1],
        mapName: decode(img[3] || '').trim() || null,
        markerId,
        floor: floorTxt || null,
        layer: img[2] || null,   // 上游底图的图层号（1 / -1 …）
        x, y, w, h,
      });
    }

    // 需要的物品：<a href="/item/<id>">名字 X 数量</a>
    const items = [];
    const ire = /<a href="\/item\/([0-9a-f]{24})"[^>]*>([\s\S]*?)<\/a>/g;
    let im;
    while ((im = ire.exec(raw))) {
      const text = strip(im[2]);
      if (!text) continue;
      const cnt = text.match(/X\s*([\d,]+)/);
      const name = text.replace(/X\s*[\d,]+/, '').trim();
      if (!name) continue;
      if (items.some((x) => x.id === im[1] && x.name === name)) continue;
      items.push({ id: im[1], name, count: cnt ? Number(cnt[1].replace(/,/g, '')) : null });
    }

    const kind = /钥匙需求/.test(raw) ? 'key' : (items.length ? 'item' : 'goal');
    steps.push({
      index,
      objId,
      title,
      kind,
      guide,
      guideHtml: guideHtml || null,
      images,
      items,
      map: maps[0] || null,
      maps,
    });
  }
  // 按页面序号排序（上游给的 data-story-sort 是 20/40/... 的步长，序号更直观）
  steps.sort((a, b) => a.index - b.index);
  return steps;
}

/** 攻略里出现的所有图片：远端路径 -> 本地文件名（infoImg 与 base 分开处理，后者是物品图标） */
function makeImageResolver() {
  const seen = new Map();
  const resolve = (remote) => {
    const s = String(remote || '').trim();
    if (!s) return null;
    if (/^data:|^https?:\/\//i.test(s) && !s.startsWith(BASE)) return null; // 外站图不引（离线会裂）
    const m = s.match(/^\/uploads\/(infoImg|base)\/([A-Za-z0-9_.-]+\.(?:webp|png|jpg|jpeg))$/i);
    if (!m) return null;
    const local = m[2];
    if (!seen.has(local)) seen.set(local, { remote: s, kind: m[1], local });
    return `storyline-images/${local}`;
  };
  return { resolve, seen };
}

async function icon(id) {
  const file = path.join(ICONS, `${id}.webp`);
  if (fs.existsSync(file) && fs.statSync(file).size > 0) return 'skip';
  try {
    const buf = await retry(`图标 ${id}`, async () => {
      const r = await fetch(`${BASE}/uploads/storyline/${id}.webp`, { headers: { 'user-agent': UA } });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return Buffer.from(await r.arrayBuffer());
    }, 2);
    fs.mkdirSync(ICONS, { recursive: true });
    fs.writeFileSync(file, buf);
    return 'ok';
  } catch (e) {
    console.warn(`  [warn] 图标 ${id} 缺失：${e.message}`);
    return 'fail';
  }
}

/** 下载攻略截图并压缩（原图缓存到 build/upstream/story-images/raw，产物进 data/storyline-images） */
async function fetchShots(seen) {
  fs.mkdirSync(RAW, { recursive: true });
  fs.mkdirSync(SHOTS, { recursive: true });
  const manifest = [];
  let ok = 0, skip = 0, fail = 0;
  for (const it of seen.values()) {
    const dst = path.join(SHOTS, it.local);
    if (fs.existsSync(dst) && fs.statSync(dst).size > 0) { skip++; continue; }
    const raw = path.join(RAW, it.local);
    if (!fs.existsSync(raw) || fs.statSync(raw).size === 0) {
      try {
        const buf = await retry(`截图 ${it.local}`, async () => {
          const r = await fetch(BASE + it.remote, { headers: { 'user-agent': UA } });
          if (!r.ok) throw new Error('HTTP ' + r.status);
          return Buffer.from(await r.arrayBuffer());
        }, 2);
        fs.writeFileSync(raw, buf);
        ok++;
      } catch (e) {
        console.warn(`  [warn] 截图 ${it.local} 下载失败：${e.message}`);
        fail++;
        continue;
      }
      await sleep(60); // 别把人家站点打疼
    }
    // infoImg 是 2560×1440 的大截图（~600KB），缩到 900 宽只剩 ~45KB；
    // base 是物品小图标，原样留着
    manifest.push({
      src: raw,
      dst,
      maxw: it.kind === 'infoImg' ? 900 : 256,
      quality: it.kind === 'infoImg' ? 72 : 82,
    });
  }
  if (manifest.length) {
    const mf = path.join(REPO, 'build', 'upstream', 'story-images', 'manifest.json');
    fs.writeFileSync(mf, JSON.stringify(manifest));
    try {
      const out = execFileSync('python', [path.join(REPO, 'tools', 'story-images.py'), mf], { encoding: 'utf8' });
      const r = JSON.parse(out.trim().split('\n').pop());
      console.log(`[shots] 压缩 ${JSON.stringify(r.stats)}，${(r.in / 1048576).toFixed(1)}MB -> ${(r.out / 1048576).toFixed(1)}MB`);
    } catch (e) {
      console.warn(`  [warn] 图片压缩失败（python/Pillow 不可用？）：${e.message}`);
      console.warn('  [warn] 原图会以原始尺寸留在 build/upstream/story-images/raw，data 里没有产物');
    }
  }
  return { downloaded: ok, skip, fail, total: seen.size };
}

async function main() {
  const listHtml = await getText(LIST_URL, path.join(CACHE, '_list.html'));
  const list = parseList(listHtml);
  if (!list.length) throw new Error('列表页没解析出剧情（页面结构变了？）');
  console.log(`[list] ${list.length} 条剧情`);

  const imgs = makeImageResolver();
  const storylines = [];
  let iconOk = 0, iconSkip = 0, iconFail = 0;
  for (const it of list) {
    const html = await getText(`${BASE}/storyline/${it.id}`, path.join(CACHE, `${it.id}.html`));
    const steps = parseSteps(html, { resolveImage: imgs.resolve });
    const st = await icon(it.id);
    if (st === 'ok') iconOk++; else if (st === 'skip') iconSkip++; else iconFail++;
    if (steps.length !== it.total) {
      console.warn(`  [warn] ${it.name}: 解析出 ${steps.length} 步，页面标称 ${it.total} 步`);
    }
    const shots = steps.reduce((n, s) => n + (s.images || []).length, 0);
    const pins = steps.reduce((n, s) => n + (s.maps || []).length, 0);
    const withGuide = steps.filter((s) => s.guide).length;
    console.log(`[story] ${it.name} ${steps.length} 步（标称 ${it.total}）· 攻略 ${withGuide} 步 · 截图 ${shots} 张 · 点位 ${pins} 个`);
    storylines.push({
      id: it.id,
      order: it.order,
      name: it.name,
      icon: `storyline-icons/${it.id}.webp`,
      total: it.total,
      steps,
    });
    await sleep(120); // 别把人家站点打疼
  }

  let shotInfo = { total: 0, downloaded: 0, skip: 0, fail: 0 };
  if (!NO_IMAGES) shotInfo = await fetchShots(imgs.seen);
  else console.log('[shots] --no-images：跳过截图下载');

  storylines.sort((a, b) => a.order - b.order);
  const payload = {
    fetchedAt: new Date().toISOString(),
    source: 'www.eftarkov.com/storyline',
    attribution: '剧情数据与攻略截图来自 eftarkov 中文 Wiki；游戏素材版权归 Battlestate Games 所有。',
    storylines,
  };
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(payload));
  const size = fs.statSync(OUT).size;
  const steps = storylines.reduce((s, x) => s + x.steps.length, 0);
  const shots = storylines.reduce((s, x) => s + x.steps.reduce((n, y) => n + (y.images || []).length, 0), 0);
  console.log(`[out] ${OUT} ${(size / 1024).toFixed(1)} KB，${storylines.length} 条剧情 / ${steps} 步 / ${shots} 张截图引用`);
  console.log(`[out] 图标 ok ${iconOk} 跳过 ${iconSkip} 失败 ${iconFail} -> ${ICONS}`);
  console.log(`[out] 截图 ${shotInfo.total} 个唯一文件（新下载 ${shotInfo.downloaded} / 已存在 ${shotInfo.skip} / 失败 ${shotInfo.fail}）-> ${SHOTS}`);
}

// 解析函数导出给测试用（test/storylines.test.js 拿真实缓存页面跑一遍，
// 站点改版导致步数对不上时能第一时间红）
module.exports = { parseList, parseSteps, sanitizeGuide, divInner, makeImageResolver };

if (require.main === module) {
  main().catch((e) => {
    console.error('[fail]', e && e.message ? e.message : e);
    process.exit(1);
  });
}
