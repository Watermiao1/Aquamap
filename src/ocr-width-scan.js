'use strict';

/**
 * OCR 查价宽度探测：自适应爬坡 + 方向翻转后二分（纯逻辑，可单测）。
 *
 * 用户 2026-11-13 定稿原话：
 *   "上次成功宽度 →（如果搜出多个 +50px；没搜到 -50px）→ 如果最近两次
 *    一个多结果一个搜到，那么就二分法"
 *   "默认宽度 200px"
 *
 * **单位是物理像素**（用户 2026-11-14："不同分辨率和缩放下都应该自适应"）。
 * 游戏画面按物理像素渲染，Windows 缩放只改 DIP↔物理的换算，不改游戏里文字的
 * 实际像素大小 —— 所以探测宽度必须按物理像素走，否则 100% 和 200% 缩放的用户
 * 会得到完全不同的框宽（旧写法按 DIP，200 DIP 在 100% 下只有 200px、150% 下 300px）。
 * 下面的默认值 = 用户 150% 缩放下调好的 200/50/300 DIP 换算成的物理像素。
 *
 * 语义（按用户实测口径，不要拿教科书里的单调性来套）：
 *   - 框偏窄 → 一个物品名被切成几段 → 匹配出**多个** → 加宽（+step）
 *   - 框偏宽 → 把价格 / 旁边物品 / 噪声读进来 → **匹配不到** → 收窄（-step）
 *   - 两个方向都试出来了（一个"多个"、一个"0 个"）→ 在这两个宽度之间二分，
 *     直到命中 1 个，或中点已经试过 / 不再推进。
 *
 * 起点就是"上次成功收敛的宽度"，没有历史时用 DEFAULT_W = 300（物理像素）。
 *
 * 用法：
 *   const probe = createWidthProbe({ availW, start: lastOcrGoodWidth || DEFAULT_W });
 *   let w;
 *   while ((w = probe.next()) != null) {
 *     const n = 识别这一档的匹配数;
 *     probe.feed(w, n);
 *     if (probe.done) break;
 *   }
 */

/** 没有历史时的默认起点（物理像素；= 150% 缩放下的 200 DIP） */
const DEFAULT_W = 300;
/** 每档加减的步长（物理像素；= 150% 缩放下的 50 DIP） */
const STEP_W = 75;
/** 宽度上限（物理像素，和 main.js 的 OCR_W 对齐） */
const MAX_W = 450;
/** 贴屏幕右边缘时允许收窄到的最小宽度（物理像素；= 150% 缩放下的 40 DIP） */
const MIN_W = 60;
/** 最多识别几档：每档 1~2 秒，含二分补测 8 次 ≈ 十几秒，再多久用户要骂了 */
const MAX_TRIES = 8;

/**
 * @param {{availW?:number, start?:number, step?:number, maxW?:number, maxTries?:number}} [opts]
 *   availW：屏幕右边界收窄后的最大可用宽度（贴边按快捷键时小于 MAX_W）
 *   start：第一档宽度（上次成功宽度；没有就 DEFAULT_W）
 *   全部单位均为物理像素
 */
function createWidthProbe(opts) {
  const o = opts || {};
  const maxW = o.maxW == null ? MAX_W : o.maxW;
  const availW = o.availW == null ? maxW : o.availW;
  const start = o.start == null ? DEFAULT_W : o.start;
  const step = o.step == null ? STEP_W : o.step;
  const maxTries = o.maxTries == null ? MAX_TRIES : o.maxTries;

  // 下限见 MIN_W（物理像素，贴边时最小可截宽度）
  const clamp = (w) => Math.round(Math.max(MIN_W, Math.min(w, availW)));

  const tried = new Map();   // 宽度 -> 该档匹配到的物品数
  let mW = null;             // 最近一次"多个结果"的宽度（框偏窄）
  let zW = null;             // 最近一次"0 结果"的宽度（框偏宽）
  let cur = clamp(start);
  let tries = 0;
  let done = false;

  /**
   * 两个方向都试出来之后，在"多个"和"0 个"之间取中点（二分）。
   * 中点已经试过 / 区间已无可分 → 返回 null，交给 ±step 分支或收工。
   */
  function nextMid() {
    if (mW == null || zW == null) return null;
    const lo = Math.min(mW, zW);
    const hi = Math.max(mW, zW);
    if (hi - lo <= 1) return null;
    const mid = Math.round((lo + hi) / 2);
    if (mid <= lo || mid >= hi) return null;   // 中点不推进：别再试
    if (tried.has(mid)) return null;           // 已经试过：不重复烧 OCR
    return mid;
  }

  return {
    /** 下一档宽度；试完 / 已收敛 / 超次数 都返回 null */
    next() {
      if (done || tries >= maxTries || cur == null) return null;
      const w = cur;
      cur = null;
      tries += 1;
      return w;
    },
    /** 报告这一档的匹配结果数（n=1 即收敛，之后 next() 一律 null） */
    feed(width, count) {
      const n = Number(count) || 0;
      tried.set(width, n);
      if (n === 1) { done = true; cur = null; return; }
      if (n > 1) mW = width;
      if (n === 0) zW = width;
      // 两个方向都试出来了（"最近两次一个多结果、一个没搜到"）→ 二分
      const mid = nextMid();
      if (mid != null) { cur = mid; return; }
      // 还没翻转：多个 → 加宽；0 个 → 收窄
      const want = clamp(n > 1 ? width + step : width - step);
      if (want !== width && !tried.has(want)) { cur = want; return; }
      // 撞到边界 / 该宽度试过：反方向再试一次，不行就收工
      const back = clamp(n > 1 ? width - step : width + step);
      if (back !== width && !tried.has(back)) { cur = back; return; }
      cur = null;
    },
    get done() { return done; },
    get tries() { return tries; },
    /** 还没试的宽度（调试/测试用） */
    get pending() { return cur == null ? [] : [cur]; },
  };
}

/**
 * 从**一次 OCR 的完整文字**里按 w / availW 的比例截出前缀（"逐级截取文字"）。
 *
 * 用户 2026-11-14 定稿："截图 ocr 识别一次然后逐级截取文字"。框只截一次，
 * 后面每一档都在这一份文字上截前缀，不再重新截屏识别 —— 每档重新 OCR 时，
 * 框宽不同 PaddleOCR 会认出不同的字，探测再拿这个漂移的结果数决定下一档，越探越歪。
 *
 * 只在**词边界**落刀，别把 `CPCMOD.1` 切成 `CPCM`；换行原样保留，因为
 * `matchItems` 靠行结构决定词的优先级（折行续写排在后面）。
 *
 * @param {string} text 一次 OCR 得到的完整文字（可多行）
 * @param {number} w 这一级的"宽度"（抽象量，沿用爬坡/二分的物理像素口径）
 * @param {number} availW 最大宽度（= 全文字）
 * @returns {string} 截取后的文字片段
 */
function sliceOcrText(text, w, availW) {
  const s = String(text == null ? '' : text);
  if (!s) return '';
  const max = Number(availW) > 0 ? Number(availW) : MAX_W;
  if (Number(w) >= max) return s;
  const ratio = Math.max(0, Math.min(1, Number(w) / max));
  let cut = Math.max(1, Math.round(s.length * ratio));
  // 往后吃到最近的空白：宁可多带一个完整词，也不要半个词
  while (cut < s.length && !/\s/.test(s[cut])) cut += 1;
  return s.slice(0, cut);
}

/**
 * 这个片段够不够具体，能不能拿它判定"收敛到 1 个物品"。
 *
 * 单个短词不行：`Ars` 折叠后 3 个字，正好是「Fab Defense FX-KPOS ARS 枪托」
 * 的 short，索引里有 `ars` 这个 key —— 让它收敛就会把整件东西认成那把枪托
 * （用户 2026-11-14："只能搜出来 arc"）。两个词以上，或去空白后 ≥6 字，才算够。
 */
function sliceIsSpecific(slice) {
  const s = String(slice == null ? '' : slice);
  if (s.split(/\s+/).filter(Boolean).length >= 2) return true;
  return s.replace(/\s/g, '').length >= 6;
}

/**
 * 一次 OCR 的文字按**视觉块**切行：tooltip 可能是一行，旁边物品的标签是另一行
 * （用户截图里 "Clin 玻璃清洁剂" 和后面的 "花瓶" 就是两块）。
 * 把整段文本直接交给 matchItems 时，第一块若是短词并唯一命中就会立刻早退，
 * 整件东西就认成了旁边那个物品。
 *
 * 所以先把「每一行」和「相邻 2~3 行」拼成候选，**从长到短**返回：
 * 长的那块信息最全、最可能是真正的物品名。短块交给 sliceIsSpecific() 挡掉。
 */
function ocrLineCandidates(text) {
  const lines = String(text == null ? '' : text).split(/\r?\n/)
    .map((s) => s.trim()).filter(Boolean);
  // **先单行、再两行、最后三行，且保持原始顺序**：
  // Python 侧已按文本框左上角 x 排好（最左在前），这里不能再按长度重排，
  // 否则右边那个长标签又会跑到 tooltip 前面。组合片段放后面，是因为把两行拼起来
  // 时第一行的短词会被 matchItems 精确命中并早退。
  const out = [];
  for (let span = 1; span <= 3; span += 1) {
    for (let i = 0; i + span <= lines.length; i += 1) {
      out.push(lines.slice(i, i + span).join(' '));
    }
  }
  return out;
}

module.exports = { createWidthProbe, sliceOcrText, sliceIsSpecific, ocrLineCandidates, DEFAULT_W, STEP_W, MAX_W, MIN_W, MAX_TRIES };
