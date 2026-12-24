'use strict';

/**
 * F3 查价的后备召回与排序。
 *
 * item-match.js 的精确规则先跑：认全、只有一个物品时它比模糊匹配可靠。
 * 只有精确规则放弃（0 个或多个）时才来本模块。它解决的是 OCR 常见的一两字
 * 错误：型号数字还对、词序还在，但最后一个字被认错后，原索引一个 key 都搜不到。
 *
 * 这里不给“最像的一件”盲目定案：分数不够或第一、二名太接近时返回 ambiguous，
 * 由浮窗让玩家点选。认不出可以少一次结果，把红色信号弹认成绿色更糟。
 */

const { foldText } = require('./search-fold');
const { normalizeOcrConfusions } = require('./item-match');

const TOP_K = 4;
const AUTO_MIN_SCORE = 0.68;
const AUTO_MIN_MARGIN = 0.12;
const AMBIGUOUS_MIN_SCORE = 0.34;

function compactText(text) {
  return foldText(normalizeOcrConfusions(String(text == null ? '' : text)));
}

function tokenWeight(token) {
  if (token.startsWith('汉:')) return 1.8;
  if (/\d/.test(token)) return 2.2;
  if (token.length >= 4) return 1.5;
  if (token.length >= 3) return 1.0;
  return 0.65;
}

/** 英文、型号、口径数字。纯中文名没有 token，排序会自动只按字符相似度算。 */
function extractTokens(text) {
  const s = normalizeOcrConfusions(String(text == null ? '' : text)).normalize('NFKC').toLowerCase();
  const out = new Map();
  const hits = s.match(/[a-z0-9]+/g) || [];
  for (const token of hits) {
    if (token.length < 2 || out.has(token)) continue;
    out.set(token, tokenWeight(token));
  }
  // 中文没有空格，整个名字当一个 token 会让 OCR 错一个字就全不匹配。
  // 改用相邻汉字的二元组：错一字只丢附近两个组，剩下的仍能证明是同一件物品。
  // 同时它也能挡住“型号全对、但护木/枪托完全不同”这类只见前缀就误判。
  for (const run of s.match(/[\u3400-\u9fff]+/g) || []) {
    const chars = [...run];
    for (let i = 0; i + 1 < chars.length; i += 1) {
      const token = `汉:${chars[i]}${chars[i + 1]}`;
      if (!out.has(token)) out.set(token, tokenWeight(token));
    }
  }
  return out;
}

function gramsOf(text) {
  const chars = [...text];
  const out = new Set();
  if (chars.length < 2) {
    if (chars.length) out.add(chars[0]);
    return out;
  }
  for (let i = 0; i < chars.length - 1; i += 1) out.add(chars[i] + chars[i + 1]);
  return out;
}

function dice(a, b) {
  if (!a.size || !b.size) return 0;
  let common = 0;
  const [small, big] = a.size <= b.size ? [a, b] : [b, a];
  for (const x of small) if (big.has(x)) common += 1;
  return (2 * common) / (a.size + b.size);
}

function levenshtein(a, b) {
  const x = [...a];
  const y = [...b];
  if (!x.length) return y.length;
  if (!y.length) return x.length;
  let prev = new Array(y.length + 1);
  let cur = new Array(y.length + 1);
  for (let j = 0; j <= y.length; j += 1) prev[j] = j;
  for (let i = 1; i <= x.length; i += 1) {
    cur[0] = i;
    for (let j = 1; j <= y.length; j += 1) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (x[i - 1] === y[j - 1] ? 0 : 1));
    }
    [prev, cur] = [cur, prev];
  }
  return prev[y.length];
}

function tokenCoverage(queryTokens, targetTokens) {
  if (!queryTokens.size) return null;
  let total = 0;
  let hit = 0;
  for (const [token, weight] of queryTokens) {
    total += weight;
    if (targetTokens.has(token)) hit += weight;
  }
  return total ? hit / total : null;
}

function scoreName(query, key, queryTokens, itemTokens) {
  if (query.compact === key.compact) return 1;
  const d = dice(query.grams, key.grams);
  const maxLen = Math.max(query.compact.length, key.compact.length);
  const edit = maxLen ? 1 - levenshtein(query.compact, key.compact) / maxLen : 0;
  // 截到物品名的一段时，按“这段占全名多少”计覆盖；太短的同名片段不能靠它拿高分。
  const contain = query.compact.length >= 4 && key.compact.includes(query.compact)
    ? query.compact.length / key.compact.length : 0;
  const tok = tokenCoverage(queryTokens, itemTokens);
  const weights = [0.46, 0.28, 0.13];
  const parts = [d, edit, contain];
  if (tok != null) { weights.push(0.13); parts.push(tok); }
  let score = 0;
  for (let i = 0; i < parts.length; i += 1) score += parts[i] * weights[i];
  score /= weights.reduce((a, b) => a + b, 0);
  // 前缀/后缀被丢时字符 Dice 会被长名字稀释；完整子串仍是强证据，但要乘以覆盖率。
  if (contain) score = Math.max(score, 0.52 + 0.38 * contain);
  return Math.max(0, Math.min(1, score));
}

function makeKey(text) {
  const compact = compactText(text);
  return { compact, grams: gramsOf(compact) };
}

const indexCache = new WeakMap();

/** 从 econByText 建一次模糊索引；价格刷新换掉 Map 后由 WeakMap 自动回收。 */
function buildFuzzyIndex(index) {
  if (!index || typeof index.entries !== 'function') return { docs: [] };
  const cached = indexCache.get(index);
  if (cached) return cached;
  const byId = new Map();
  for (const [text, arr] of index) {
    for (const item of arr || []) {
      if (!item || !item.id) continue;
      let doc = byId.get(item.id);
      if (!doc) {
        doc = { item, names: [], nameSeen: new Set(), tokens: new Set() };
        byId.set(item.id, doc);
        for (const raw of [item.name, item.short, item.nameEn, item.shortEn]) {
          for (const token of extractTokens(raw || '').keys()) doc.tokens.add(token);
        }
      }
      const key = makeKey(text);
      if (key.compact && !doc.nameSeen.has(key.compact)) {
        doc.nameSeen.add(key.compact);
        doc.names.push(key);
      }
    }
  }
  const docs = [...byId.values()];
  const postings = new Map();
  docs.forEach((doc, di) => {
    const seen = new Set();
    for (const name of doc.names) for (const gram of name.grams) {
      if (seen.has(gram)) continue;
      seen.add(gram);
      let arr = postings.get(gram);
      if (!arr) postings.set(gram, arr = []);
      arr.push(di);
    }
  });
  const built = { docs, postings };
  indexCache.set(index, built);
  return built;
}

function isUsefulQuery(text) {
  const compact = compactText(text);
  if (!compact) return false;
  // 价格、百分比、数量不能拿来认物品；CJK 和拉丁字母才算有效文字。
  return /[\p{L}]/u.test(compact);
}

function sourceQueries(source) {
  if (!source) return [];
  let rows;
  if (typeof source === 'string') {
    rows = source.split(/\r?\n/).map((text) => ({ text: text.trim(), score: 1, box: null }));
  } else if (Array.isArray(source.lines)) {
    rows = source.lines.map((x) => ({
      text: String(x && x.text || '').trim(),
      score: x && Number.isFinite(x.score) ? x.score : null,
      box: x && Array.isArray(x.box) ? x.box : null,
    }));
    // 有框时按视觉位置排；Python 新协议已经排过，这里再保证旧缓存的顺序可靠。
    if (rows.some((r) => r.box)) rows.sort((a, b) => {
      const ax = a.box ? a.box[0] : Number.MAX_SAFE_INTEGER;
      const bx = b.box ? b.box[0] : Number.MAX_SAFE_INTEGER;
      const ay = a.box ? a.box[1] : 0;
      const by = b.box ? b.box[1] : 0;
      return ax - bx || ay - by;
    });
  } else return [];

  rows = rows.filter((r) => r.text && isUsefulQuery(r.text));
  const out = [];
  const seen = new Set();
  for (let span = 1; span <= 3; span += 1) {
    for (let i = 0; i + span <= rows.length; i += 1) {
      const part = rows.slice(i, i + span);
      const text = part.map((r) => r.text).join(' ');
      const compact = compactText(text);
      if (!compact || seen.has(compact)) continue;
      seen.add(compact);
      const scored = part.map((r) => r.score).filter((v) => v != null);
      const confidence = scored.length ? scored.reduce((a, b) => a + b, 0) / scored.length : 0.8;
      const rawLength = text.replace(/\s/g, '').length;
      const specific = part.length > 1 || text.split(/\s+/).length > 1 || rawLength >= 6;
      out.push({ text, compact, grams: gramsOf(compact), tokens: extractTokens(text), confidence, specific, span });
    }
  }
  return out;
}

/**
 * @param {Map<string, object[]>} index econByText
 * @param {string|{lines:Array}} source 结构化 OCR；传字符串时也能为旧助手工作
 * @returns {{decision:'auto'|'ambiguous'|'none', candidates:Array, margin:number}}
 */
function rankOcrItems(index, source, opts = {}) {
  const fuzzy = buildFuzzyIndex(index);
  const queries = sourceQueries(source);
  if (!fuzzy.docs.length || !queries.length) return { decision: 'none', candidates: [], margin: 0 };
  const bestByDoc = new Map();

  for (const q of queries) {
    const counts = new Map();
    for (const gram of q.grams) {
      for (const di of fuzzy.postings.get(gram) || []) counts.set(di, (counts.get(di) || 0) + 1);
    }
    const confWeight = 0.72 + 0.28 * Math.max(0, Math.min(1, q.confidence));
    // span 越长信息通常越全，但轻微降权，避免把无关的下一行拼进来压过真正标题。
    const priority = 1 - Math.min(0.04, (q.span - 1) * 0.015);
    for (const di of counts.keys()) {
      const doc = fuzzy.docs[di];
      let textScore = 0;
      for (const key of doc.names) textScore = Math.max(textScore, scoreName(q, key, q.tokens, doc.tokens));
      const score = textScore * confWeight * priority;
      const coverage = tokenCoverage(q.tokens, doc.tokens);
      const prev = bestByDoc.get(di);
      if (!prev || score > prev.score) {
        bestByDoc.set(di, {
          item: doc.item, score, textScore, confidence: q.confidence,
          phrase: q.text, specific: q.specific, tokenCoverage: coverage,
        });
      }
    }
  }

  const sorted = [...bestByDoc.values()].sort((a, b) => b.score - a.score
    || String(a.item.name || '').localeCompare(String(b.item.name || ''), 'zh'));
  // 数据里有同名不同 id 的物品（例如几张女郎海报）。浮窗只显示名字，
  // 给玩家两行一模一样的候选没有意义；保留分数最高的一条，避免无谓的“不确定”。
  const all = [];
  const shownNames = new Set();
  for (const row of sorted) {
    const name = String(row.item.name || row.item.id || '');
    if (shownNames.has(name)) continue;
    shownNames.add(name);
    all.push(row);
  }
  const top = all[0];
  if (!top || top.score < AMBIGUOUS_MIN_SCORE) return { decision: 'none', candidates: [], margin: 0 };
  const secondScore = all[1] ? all[1].score : 0;
  const margin = top.score - secondScore;
  const minScore = opts.minScore == null ? AUTO_MIN_SCORE : opts.minScore;
  const minMargin = opts.minMargin == null ? AUTO_MIN_MARGIN : opts.minMargin;
  // 长名字即使尾部一个词完全认错，前面的品牌/型号仍会把字符分托得很高。
  // token 覆盖是独立闸门：例如余下型号都对、但“枪托”与“护木”全不匹配，
  // 分数再高也只列候选让人点，不能自动认成另一种配件。
  const semanticEnough = top.tokenCoverage == null || top.tokenCoverage >= 0.78;
  const decision = top.specific && semanticEnough && top.score >= minScore && margin >= minMargin ? 'auto' : 'ambiguous';
  const topK = Math.max(1, Math.min(6, Number(opts.topK) || TOP_K));
  return { decision, candidates: all.slice(0, topK), margin };
}

module.exports = {
  rankOcrItems, buildFuzzyIndex, sourceQueries, compactText, extractTokens, scoreName,
  AUTO_MIN_SCORE, AUTO_MIN_MARGIN, AMBIGUOUS_MIN_SCORE,
};
