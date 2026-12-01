'use strict';

/**
 * 「截图添加任务」的核心：把 OCR 出来的文字行，匹配成具体的任务。
 *
 * 用户的原话：「如果匹配到了对应的任务，则勾选，但是存在部分名称很相似的任务，
 * 比如惩罚者-2 惩罚者-3，需要仔细分辨」。
 *
 * 所以这里的原则是：**宁可少勾，也不勾错**。
 *   - 精确命中（折叠后整行相等）-> 勾
 *   - 整行里包含某个任务名，且"最长的那个"唯一 -> 勾（游戏 UI 一行里常带等级/目标数量）
 *   - 只有"名字+结尾数字"能对上、数字也一致 -> 勾（惩罚者-2 少个横杠这种 OCR 常见走形）
 *   - 其余相似度高的（惩罚者-2 vs 惩罚者-3 这种）-> **列为存疑**，交给用户自己看
 *
 * 折叠规则复用 src/search-fold.js（全角/半角、中英文括号引号、空格统一），
 * 因为 OCR 出来的中文常常是「惩 罚 者 - 3」这种一字一空格。
 */

const { foldText } = require('./search-fold');

/**
 * 相似度阈值：低于它的行直接当噪音丢掉（不列存疑，否则界面会被刷满）。
 * 0.66 是"3 个字的名字对上 5 个字的名字"这个量级 —— 比如 OCR 只认出「惩罚者」，
 * 剩下 6 个系列任务都会进存疑列表让用户自己挑，而不是默默丢掉。
 */
const FUZZY_MIN = 0.66;
/** 只有"包含"匹配时，太短的任务名容易误伤（比如 2 个字的"信号"），要求至少这么长 */
const MIN_CONTAINS_LEN = 3;

function bigrams(s) {
  const out = [];
  for (let i = 0; i < s.length - 1; i++) out.push(s.slice(i, i + 2));
  return out;
}

/** Dice 系数（基于二元组），0~1 */
function similarity(a, b) {
  if (!a || !b) return 0;
  if (a === b) return 1;
  if (a.length < 2 || b.length < 2) return 0;
  const A = bigrams(a);
  const B = bigrams(b);
  const map = new Map();
  for (const g of A) map.set(g, (map.get(g) || 0) + 1);
  let hit = 0;
  for (const g of B) {
    const n = map.get(g) || 0;
    if (n > 0) { hit++; map.set(g, n - 1); }
  }
  return (2 * hit) / (A.length + B.length);
}

/**
 * 拆出结尾的数字（"惩罚者-3" -> {stem:'惩罚者', num:'3'}）；没有数字则 num 为 null。
 * stem 会去掉结尾的横杠/点/空格之类的分隔符 —— 这样 OCR 把「惩罚者 - 3」读成「惩罚者3」
 * （少个横杠）时，两边还能落到同一个 stem 上，再靠数字区分是 -2 还是 -3。
 */
function splitTrailingNum(folded) {
  const m = /^(.*?)(\d+)$/.exec(folded);
  if (!m) return { stem: folded, num: null };
  const stem = m[1].replace(/[^\p{L}\p{N}]+$/u, '');
  return { stem: stem || m[1], num: m[2] };
}

/**
 * 建索引。
 * @param {Array<{id:string,name:string,trader?:string,level?:number}>} tasks
 */
function buildQuestIndex(tasks) {
  const byName = new Map();      // 折叠全名 -> [task]
  const byStem = new Map();      // 折叠"去掉结尾数字" -> [{task, num}]
  const list = [];               // [{task, folded}]
  for (const t of tasks || []) {
    if (!t || !t.name) continue;
    const folded = foldText(t.name);
    if (!folded) continue;
    list.push({ task: t, folded });
    const arr = byName.get(folded);
    if (arr) arr.push(t); else byName.set(folded, [t]);
    const { stem, num } = splitTrailingNum(folded);
    if (num != null) {
      if (!byStem.has(stem)) byStem.set(stem, []);
      byStem.get(stem).push({ task: t, num });
    }
  }
  return { byName, byStem, list };
}

/** 一行文字 -> 命中结果（内部用） */
function matchLine(line, index) {
  const f = foldText(line);
  if (!f || f.length < 2) return null;
  if (/^\d+$/.test(f)) return null; // 纯数字行（等级/数量）没意义

  /**
   * 候选是不是"同一个任务的两个条目"。
   *
   * 游戏数据里确实有**同名不同 id** 的任务（实测：「人靠衣装 - 1」两个 id、
   * 「塔科夫神射手 - 5」两个 id、「猎人之路 - 管理者」两个 id，多半是 PVE/PVP 两套或改版残留）。
   * 名字一样就认它，不该判"认不准"——用户 2026-11-15 的截图里，箭头两边写的是同一个名字，
   * 却被列进"已跳过，请自己核对"。
   */
  const sameTaskTwice = (cands) => {
    if (!cands || cands.length < 2) return false;
    const norm = (v) => String(v == null ? '' : v).replace(/\s+/g, '').toLowerCase();
    // 目标也要一样才算同一个任务：「人靠衣装 - 1」两条目标完全相同（重复条目），
    // 而「塔科夫神射手 - 5」两条目标不同（21:00-05:00 击杀 vs 栓动狙击）——后者必须存疑。
    const sig = (t) => (t.objectives || []).map((o) => norm(o && o.text)).join('|');
    const name = norm(cands[0] && cands[0].name);
    if (!name) return false;
    const first = sig(cands[0]);
    return cands.every((t) => norm(t && t.name) === name && sig(t) === first);
  };

  // 1) 整行精确命中
  const exact = index.byName.get(f);
  if (exact && exact.length) {
    if (exact.length === 1) return { kind: 'hit', tasks: exact, score: 1, line };
    // 同名不同 id（游戏里的重复条目）-> 认第一个，别判存疑
    if (sameTaskTwice(exact)) return { kind: 'hit', tasks: [exact[0]], score: 1, line };
    return { kind: 'ambiguous', candidates: exact, line }; // 名字确实不一样才存疑
  }

  // 2) 整行里包含任务名：取最长的那个；最长的不唯一就算存疑（绝不猜）
  const hits = [];
  for (const { task, folded } of index.list) {
    if (folded.length < MIN_CONTAINS_LEN) continue;
    if (f.includes(folded)) hits.push({ task, folded });
  }
  if (hits.length) {
    const maxLen = Math.max(...hits.map((h) => h.folded.length));
    const top = hits.filter((h) => h.folded.length === maxLen);
    if (top.length === 1) return { kind: 'hit', tasks: [top[0].task], score: 0.92, line };
    return { kind: 'ambiguous', candidates: top.map((h) => h.task), line };
  }

  // 3) 「名字 + 结尾数字」都对上：惩罚者-2 / 惩罚者-3 这类靠数字分辨的系列任务。
  //    要求数字完全一致 —— 数字不一致就是"另一个任务"，绝不能勾。
  const { stem, num } = splitTrailingNum(f);
  if (num != null) {
    const bucket = index.byStem.get(stem);
    if (bucket && bucket.length) {
      const same = bucket.filter((b) => b.num === num).map((b) => b.task);
      if (same.length === 1) return { kind: 'hit', tasks: same, score: 0.9, line };
      if (same.length > 1) {
        if (sameTaskTwice(same)) return { kind: 'hit', tasks: [same[0]], score: 0.9, line };
        return { kind: 'ambiguous', candidates: same, line };
      }
      // 数字对不上：说明 OCR 可能把 3 读成了 2 —— 这一行的候选全列出来，让用户自己判断
      const near = bucket.map((b) => b.task);
      if (near.length > 1) return { kind: 'ambiguous', candidates: near, line };
    }
  }

  // 4) 兜底：相似度
  let top = [];
  for (const { task, folded } of index.list) {
    const s = similarity(f, folded);
    if (s >= FUZZY_MIN) top.push({ task, score: s });
  }
  if (top.length) {
    top.sort((a, b) => b.score - a.score);
    const bestScore = top[0].score;
    const close = top.filter((x) => bestScore - x.score < 0.06);
    if (close.length === 1) return { kind: 'hit', tasks: [close[0].task], score: bestScore, line };
    return { kind: 'ambiguous', candidates: close.map((x) => x.task), line };
  }

  return null;
}

/**
 * 把多张截图识别出来的所有行匹配成任务。
 * @param {Array<string|{line:string,status?:string}>} lines OCR 文字行（多张图的都丢进来即可）。
 *   字符串 = 角色任务页，状态从行尾"进行中！/完成/失败"里摘；
 *   对象 = 商人任务页，状态由该行的底色/右上角徽标给出（见 src/quest-shot-rows.js），
 *          OCR 文字里根本没有状态，不能再去行尾找。
 * @param {object} index buildQuestIndex 的返回值
 * @returns {{matched:Array<{id:string,name:string,line:string,score:number,status:string}>, ambiguous:Array<{line:string,candidates:Array<{id:string,name:string}>}>, unmatched:number}}
 */
/** 任务行尾的状态词（用户 2026-11-13 截图里就有：进行中！/ 完成 / 失败） */
const STATUS_TAIL = /(进行中|已完成|完成|失败)\s*$/;

/** 状态归一化：既吃界面文字，也吃 already-canonical 的 active/done/failed */
function normStatus(v) {
  const s = String(v == null ? '' : v).trim();
  if (!s) return '';
  if (/^(active|进行中|已接受)$/.test(s)) return 'active';
  if (/^(failed|失败)$/.test(s)) return 'failed';
  if (/^(done|已完成|完成)$/.test(s)) return 'done';
  return '';
}

/** 从一行文字里摘出状态：active / done / failed / ''（认不出） */
function pickStatus(line) {
  const m = STATUS_TAIL.exec(line);
  if (!m) return '';
  if (m[1] === '进行中') return 'active';
  if (m[1] === '失败') return 'failed';
  return 'done';
}

function matchQuestLines(lines, index) {
  const matched = new Map();  // id -> {id,name,line,score,status}
  const ambiguous = [];
  let unmatched = 0;

  for (const raw of lines || []) {
    const fromObj = raw && typeof raw === 'object';
    let line = String(fromObj ? (raw.line == null ? '' : raw.line) : (raw == null ? '' : raw)).trim();
    if (!line) continue;
    // 状态词先剥掉再匹配任务名 —— 「夜间扫荡 进行中！」里的"进行中"会拉低相似度，
    // 也容易把名字匹配到带这两个字的别的任务上。
    let status = '';
    if (fromObj) {
      status = normStatus(raw.status);
    } else {
      status = pickStatus(line);
      if (status) line = line.replace(STATUS_TAIL, '').trim();
    }
    const r = matchLine(line, index);
    if (!r) { unmatched++; continue; }
    if (r.kind === 'hit') {
      const t = r.tasks[0];
      const prev = matched.get(t.id);
      if (!prev || prev.score < r.score) matched.set(t.id, { id: t.id, name: t.name, line: r.line, score: r.score, status });
    } else {
      ambiguous.push({
        line: r.line,
        candidates: r.candidates.map((t) => ({ id: t.id, name: t.name })),
      });
    }
  }
  return { matched: [...matched.values()], ambiguous, unmatched };
}

/** 截图左半侧要识别的区域（用户要求：只看左半侧） */
function leftHalfBox(width, height) {
  const w = Math.max(1, Math.round(Number(width) / 2));
  const h = Math.max(1, Math.round(Number(height)));
  return { x: 0, y: 0, w, h };
}

/**
 * 任务列表那一块（按屏幕**比例**算，不写死像素）。
 *
 * 用户 2026-11-13："截图任务识别在 1920x1080 下无效，可不可以识别区域按照占屏幕的比例划分？
 * 顺便换一个识别区域" —— 之前用的是"左半屏"，把商人头像、标题栏全塞进去，OCR 噪声太大。
 * 现在只框左侧任务列表：横向 0~34%，纵向 25%~89%（避开顶上的商人和底下的标签栏）。
 */
function questListBox(width, height) {
  const W = Math.max(1, Number(width));
  const H = Math.max(1, Number(height));
  return {
    x: 0,
    y: Math.round(H * 0.25),
    w: Math.round(W * 0.34),
    h: Math.round(H * 0.64),
  };
}

module.exports = {
  pickStatus, normStatus,
  buildQuestIndex,
  matchQuestLines,
  matchLine,
  similarity,
  splitTrailingNum,
  leftHalfBox,
  questListBox,
  FUZZY_MIN,
  MIN_CONTAINS_LEN,
};
