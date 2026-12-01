'use strict';

/**
 * 用 OCR 认出来的文字匹配物品（查价用）。
 *
 * 规则（用户指定）：**先用第一个词搜；不是"只剩一件"就把下一个词加进来继续搜，
 * 直到只剩一件；加到最后一个词还不行（多件 / 一件都没有）就按最后一个"有效"的结果。**
 *
 * 为什么不能停在第一个词：`RSP-30 反应式信号弹（红色）` 光搜 `RSP-30` 会命中 6 件
 * （绿/红/黄/蓝/特种黄/烟花），取第一件正好是**绿色**。把第二个词加进来就只剩红色。
 *
 * 两个容错：
 *   1. 累加时要求「每个词都出现过」而不是「连在一起」：OCR 的词序偶尔和库里不一样
 *      （`12.7x55 ASh-12 突击步枪` vs 库里的 `ASh-12 12.7x55 突击步枪`）。
 *   2. **某个词一个都搜不到就跳过它**（多半是 OCR 认错字，比如 `RUSH` 认成西里尔
 *      `RUSН`）。不跳的话这个词会把后面所有词一起带废，结果只能退回很粗的一档
 *      ——`5.11 Tactical RUSH 100 背包（黑色）` 就是这样退成「5.11 Tactical」
 *      并选中第一件「TacTec 插板胸挂」的。
 *
 * **折行的字排在最后**：游戏里名字太长会折行，第二行不是垃圾，只是优先级低 ——
 * 分词时第一行的词在前、后续行的词接在后面，收敛到一件就停，所以第二行的词只在
 * 第一行不够用时才生效。既不浪费信息，也不会让折行位置反过来干扰判断。
 *
 * 除了命中的物品，还会返回**最后用来收敛的那个短语**（`phrase`）：
 * 查价浮窗的「搜」按钮要拿它去资料库搜 —— OCR 原文可能带着没认全/多认的碎片，
 * 直接拿原文去搜往往搜不到（用户报的："一按搜索按钮，还是搜索的 5.11"）。
 */

const { foldText } = require('./search-fold.js');

/**
 * 汉字**异体 / 繁体 → 简体**归一表（`FROM` 与 `TO` 等长，逐字对应）。
 *
 * 为什么需要：2026-12-01 端到端实测（`node tools/ocr-bench.js --stage=e2e`）里，
 * `M18烟雾弹 （绿色）` 被 PaddleOCR 认成 `M18煙雾弾` —— `煙`/`弾` 是繁体/日文异体。
 * 折叠（foldText）只统一标点和大小写，不认字，于是整个名字一个字都对不上，
 * 匹配直接退到"按 绿色 兜底"，浮窗给出的第一件是 `Camelbak Tri-Zip 突击背包（叶绿色）`。
 * 这不是"差一点"，是**指鹿为马**。
 *
 * 只收"异体 → 简体"这一个方向，**不收简化字之间的形近字**（己/已、未/末、拨/拔 之类）：
 * 那种映射两个方向都可能对，强行归一反而会把正确的字改错，得不偿失。
 *
 * 只在 OCR 侧用（`normalizeOcrConfusions`），**不进 foldText** —— 搜索语义不能跟着变，
 * 否则渲染层那份副本也要同步改，且用户搜繁体字的既有行为会被悄悄改掉。
 */
const CJK_FROM = '煙霧彈弾鑰鈅頭藥導機資軌準門製掛鏡鐵鋼銅鋁鉛鎢鎧濾網線纖維紅綠藍黃銀電腦視聽聲響濕熱溫壓擴縮開關鎖鍵鈕鏈環軸輪帶綁繩蓋頂側邊內長寬輕軟強優標戰軍隊員級種類數個隻條張塊顆損壞復補給醫療劑針劍錘鎬鏟鑽鋸絲釘鉤夾鉗號亞歐國際陸車輛飛盤'
  + '註傑盡麼週於係聯絡訊圖積極檢驗測試訓練選擇場塵屍體質稱穩織縫鍋鋒銳龍鳳貓頸麵醬鹽飲來們裡裏後樣務漢髮鬍';
const CJK_TO = '烟雾弹弹钥钥头药导机资轨准门制挂镜铁钢铜铝铅钨铠滤网线纤维红绿蓝黄银电脑视听声响湿热温压扩缩开关锁键钮链环轴轮带绑绳盖顶侧边内长宽轻软强优标战军队员级种类数个只条张块颗损坏复补给医疗剂针剑锤镐铲钻锯丝钉钩夹钳号亚欧国际陆车辆飞盘'
  + '注杰尽么周于系联络讯图积极检验测试训练选择场尘尸体质称稳织缝锅锋锐龙凤猫颈面酱盐饮来们里里后样务汉发胡';

/** 异体字查表（同一 from 只保留第一次出现的映射） */
const CJK_MAP = (() => {
  const m = new Map();
  const n = Math.min(CJK_FROM.length, CJK_TO.length);
  for (let i = 0; i < n; i += 1) {
    const from = CJK_FROM[i];
    const to = CJK_TO[i];
    if (from === to || m.has(from)) continue;
    m.set(from, to);
  }
  return m;
})();

/** 只保留需要替换的字，拼成正则（一次扫描，不用逐字 replace） */
const CJK_RE = new RegExp(`[${[...CJK_MAP.keys()].join('')}]`, 'g');

/**
 * OCR 常见混淆归一。
 *
 * 1. 字母 O 被认成数字 0：只修「字母-0-字母」这种夹在字母中间的情况
 *    （`L0K` -> `LOK`）；`AK-308`、`M700`、`5.56` 这种数字里的 0 不动，避免把口径改坏。
 * 2. 汉字异体/繁体 -> 简体（见上面 CJK_MAP）：`M18煙雾弾` -> `M18烟雾弹`。
 */
function normalizeOcrConfusions(text) {
  const s = String(text == null ? '' : text);
  if (!s) return s;
  const latin = s.replace(/([a-z])0([a-z])/gi, '$1o$2');
  return latin.replace(CJK_RE, (ch) => CJK_MAP.get(ch) || ch);
}

/** 按 id 去重，保持首次出现的顺序 */
function dedupe(arr) {
  const seen = new Map();
  for (const it of arr) if (it && !seen.has(it.id)) seen.set(it.id, it);
  return [...seen.values()];
}

/**
 * `index` 摊平成 `[[key, items], …]`，并按索引对象缓存。
 *
 * 索引有 1.6 万个键，`[...index]` 每次都要走一遍 Map 迭代器（实测 0.4~0.6ms）；
 * 而一次查价要跑十几到几十次匹配（多行候选 × 逐级截取），这笔开销纯属重复。
 * 用 WeakMap 挂到索引对象上：价格刷新时 `clearEconIndexes()` 换掉整个 Map，
 * 旧数组跟着被回收，不用手工失效。
 */
const flatCache = new WeakMap();
function flatKeys(index) {
  let arr = flatCache.get(index);
  if (!arr) {
    arr = [];
    for (const entry of index) arr.push(entry);
    flatCache.set(index, arr);
  }
  return arr;
}

/** 从 [[key, items], …] 里收集物品并去重（保持 key 顺序，和原来一致） */
function collectItems(entries) {
  const seen = new Map();
  for (const entry of entries) {
    const arr = entry[1];
    for (let i = 0; i < arr.length; i += 1) {
      const it = arr[i];
      if (it && !seen.has(it.id)) seen.set(it.id, it);
    }
  }
  return [...seen.values()];
}

/** 索引里同时含 words 里每一个词的物品（words 是折叠后的词）—— 全表版，留着给单测对照 */
function queryKeys(index, words) {
  const hits = [];
  for (const [key, arr] of index) {
    let ok = true;
    for (const w of words) {
      if (key.indexOf(w) < 0) { ok = false; break; }
    }
    if (ok) hits.push(...arr);
  }
  return dedupe(hits);
}

/**
 * @param {Map<string, object[]>} index 折叠文本 -> 物品数组（见 main.js 的 ensureEconIndex）
 * @param {string} text OCR 原文（可以多行）
 * @returns {{ items: object[], phrase: string }} phrase = 最后收敛用的短语（给「搜」用）
 */
function matchItems(index, text) {
  if (!index || !text) return { items: [], phrase: '' };
  // 逐行拆开：第一行是"主名"，后面的是折行续写的部分（排在后面，优先级低）
  const lines = String(text).split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  if (!lines.length) return { items: [], phrase: '' };
  const firstLine = lines[0];
  const whole = foldText(firstLine);
  const wholeOcr = foldText(normalizeOcrConfusions(firstLine));
  if (!whole) return { items: [], phrase: '' };

  // ① 第一行本身就是某个名字（OCR 把整行读全了）：最可信，直接给。
  //
  //    **例外**：第一行很短（折叠后 ≤ 4）且后面还有行时不能直接给 —— OCR 常把
  //    品牌名和后面的字切成两个检测框（`Ars Arma CPCMOD.1插板胸挂（A-TACS FG 迷彩）`
  //    → 第一行只剩 `Ars`）。而 `ars` 恰好是「Fab Defense FX-KPOS ARS 枪托」的 short，
  //    索引里有这个 key，于是整件东西被认成那把枪托，后面信息量最大的那行全废了
  //    （用户 2026-11-14 报的就是这个）。这种情况交给下面的分词，用上所有行。
  //    只有一行时仍走精确匹配：真的只截到一个短名（`ARS`、`M4`）就是它。
  // OCR 把 O 认成 0 时再试一次（`AK-308M-L0K护木` -> `AK-308M-LOK护木`）。
  const exact = index.get(whole) || (wholeOcr !== whole ? index.get(wholeOcr) : null);
  if (exact && (lines.length === 1 || whole.length > 4)) {
    const items = dedupe(exact);
    return { items, phrase: items.length === 1 ? items[0].name : firstLine };
  }

  // ② 分词：同时留一份原始写法，最后拼成给「搜」用的短语。
  //    1 个字符的词没有区分度（`×`、`-`），只会把候选撑爆，丢掉。
  const folded = [];
  const raw = [];
  for (const line of lines) {
    for (const t of line.split(/\s+/).filter(Boolean)) {
      // 逐词也吃 O/0 混淆：OCR 常把 `M-LOK` 读成 `M-L0K`
      const q = foldText(normalizeOcrConfusions(t));
      if (q.length >= 2) { folded.push(q); raw.push(t); }
    }
  }
  if (!folded.length) return { items: [], phrase: firstLine };

  // ③ 逐词累加。active 只放"确实能命中"的词 —— 认错的词直接跳过，
  //    不让它把后面的词一起带废（见文件头注释第 2 条）。
  //
  //    **候选池复用**（用户点名要优化的第 2 条）：`words` 是逐个往后加的，
  //    所以「同时含 words 全部词」的候选集是**单调递减**的 —— 上一个词筛出来的
  //    那批 key，天然就是下一个词的搜索范围。原来每个词都从头扫 1.6 万个 key，
  //    5 个词就是 5 次全表；现在第一个词扫一次全表，后面都只在命中集里筛。
  //    结果与逐个全表扫完全等价（顺序、去重规则都没变）。
  const active = [];   // 下标
  let lastValid = null;
  let phrase = firstLine;
  let pool = null;     // 候选 key 列表；null = 还没筛过，用全表
  for (let i = 0; i < folded.length; i++) {
    const w = folded[i];
    const base = pool || flatKeys(index);
    const next = [];
    for (let k = 0; k < base.length; k += 1) {
      if (base[k][0].indexOf(w) >= 0) next.push(base[k]);
    }
    if (!next.length) continue; // 这个词一个都搜不到：多半认错了，跳过继续
    pool = next;
    active.push(i);
    phrase = active.map((j) => raw[j]).join(' ');
    const hits = collectItems(next);
    if (hits.length === 1) return { items: hits, phrase: hits[0].name };
    lastValid = hits;
  }
  return { items: lastValid || [], phrase };
}

/** 只要物品（老接口，测试和外部调用都在用） */
function findItemsByText(index, text) {
  return matchItems(index, text).items;
}

module.exports = { findItemsByText, matchItems, normalizeOcrConfusions };
