'use strict';

/**
 * 「商人 → 任务」截图的行识别：从像素里切出"一行一个任务"的色带，按底色判状态。
 *
 * 用户 2026-11-13 的原话：「白色是选中的任务，看最右上角的文字判断，黑色是失败任务，
 * 标记成不想做/失败就行，蓝色是已完成任务，棕色是正在做的任务」。
 *
 * 为什么要按像素判：OCR 只吐文字、不吐坐标，而这四种状态在游戏里**没有文字**，
 * 只有底色。所以必须先切行取底色，再把"这一行"单独喂给 OCR 认名字 —— 整块识别
 * 出来的文字行没法和颜色一一对上。
 *
 * 1920x1080 实测底色（中位色，行高约 63px，行间 5px 近黑分隔线）：
 *   选中 (158,158,148) / 棕 (32,22,10) / 蓝 (13,23,32) / 黑 (23,25,25) / 暗红 (31,13,13)
 *
 * 用户 2026-11-13 追加："只认纯黑，没解锁的不理他" —— 暗红那条是**带锁的未解锁**
 * 任务，不是失败。以前图省事把它和纯黑一起标成「不想做/失败」，等于把人家还没接的任务
 * 提前判了死刑。现在暗红单独立一类 locked，主进程连 OCR 都不做、直接跳过。
 *
 * 纯函数：只吃 BGRA buffer + 尺寸，不依赖 electron。单测见 test/quest-shot-rows.test.js。
 */

/** 分隔线/行间空隙的亮度上限（实测 RGB≈(2,2,2)） */
const MIN_ROW_AVG = 12;
/** 选中行的亮度下限（实测 154；第二亮的棕行才 21，中间空得很） */
const SELECTED_AVG = 90;

const CLASS = Object.freeze({
  selected: 'selected', // 白色：选中的那条，状态要看右上角文字
  active: 'active',     // 棕色：正在做
  done: 'done',         // 蓝色：已完成
  failed: 'failed',     // 纯黑（中性深灰）：失败任务 -> 标「不想做/失败」
  locked: 'locked',     // 暗红带锁：未解锁，不识别不改动（用户："没解锁的不理他"）
  unknown: 'unknown',   // 认不出：不动用户的进度，列出来给他自己看
  gap: 'gap',           // 行间分隔线
});

function median(nums) {
  if (!nums.length) return 0;
  const a = nums.slice().sort((x, y) => x - y);
  const m = a.length >> 1;
  return a.length % 2 ? a[m] : Math.round((a[m - 1] + a[m]) / 2);
}

/**
 * 取一行的底色（BGRA，每通道各取中位数）。
 * 文字/图标只占少数像素，中位数天然把它们滤掉 —— 比"取第一个像素"稳得多。
 */
function scanlineColor(buf, W, y, x0, x1) {
  const rs = [], gs = [], bs = [];
  const step = Math.max(1, Math.floor((x1 - x0) / 48));
  for (let x = x0; x < x1; x += step) {
    const i = (y * W + x) << 2;
    bs.push(buf[i]); gs.push(buf[i + 1]); rs.push(buf[i + 2]);
  }
  return { r: median(rs), g: median(gs), b: median(bs) };
}

function medianColor(colors) {
  return {
    r: median(colors.map((c) => c.r)),
    g: median(colors.map((c) => c.g)),
    b: median(colors.map((c) => c.b)),
  };
}

function avg(c) { return (c.r + c.g + c.b) / 3; }

/** 一个底色 -> 状态类。导出给单测钉住阈值，别在 main.js 里另写一套判断 */
function classifyColor(c) {
  const v = avg(c);
  if (v <= MIN_ROW_AVG) return CLASS.gap;
  if (v >= SELECTED_AVG) return CLASS.selected;
  const rb = c.r - c.b;
  if (rb >= 12) {
    // 暖色再分两种：棕 = R>G>B（进行中），暗红 = G≈B（带锁未解锁，别碰）
    return c.g - c.b >= 6 ? CLASS.active : CLASS.locked;
  }
  if (c.b - c.r >= 6) return CLASS.done;
  // 中性深灰黑（实测 23,25,25）：按用户的口径就是"黑色 = 失败"
  if (v < 45 && Math.max(c.r, c.g, c.b) - Math.min(c.r, c.g, c.b) <= 8) return CLASS.failed;
  return CLASS.unknown;
}

/**
 * 从整张图里切出任务行。
 * @param {Buffer} buf BGRA 位图（Electron nativeImage.toBitmap() 的产物）
 * @param {number} W 图片宽（像素）
 * @param {number} H 图片高（像素）
 * @param {{x:number,y:number,w:number,h:number}} box 列表区域（像素）
 * @returns {Array<{x:number,y:number,w:number,h:number,cls:string,color:{r,g,b}}>} 从上到下
 */
function detectRows(buf, W, H, box) {
  const x = Math.max(0, Math.min(W - 1, Math.round(box.x)));
  const y = Math.max(0, Math.min(H - 1, Math.round(box.y)));
  const w = Math.max(1, Math.min(W - x, Math.round(box.w)));
  const h = Math.max(1, Math.min(H - y, Math.round(box.h)));
  // 采样带避开最左边的图标列和最右边的边框/进度条
  const sx0 = x + Math.round(w * 0.05);
  const sx1 = Math.max(sx0 + 2, Math.min(W, x + Math.round(w * 0.92)));
  const minH = Math.max(12, Math.round(H * 0.018));

  const runs = [];
  let cur = null;
  for (let yy = y; yy < y + h; yy++) {
    const c = scanlineColor(buf, W, yy, sx0, sx1);
    if (avg(c) > MIN_ROW_AVG) {
      if (!cur) cur = { top: yy, bottom: yy, colors: [c] };
      else { cur.bottom = yy; cur.colors.push(c); }
    } else if (cur) {
      runs.push(cur); cur = null;
    }
  }
  if (cur) runs.push(cur);

  // 分隔线偶尔会被高亮吃掉，造成两行粘成一条超高带。用"其它带的中位高度"劈开，
  // 否则一整块丢给 OCR 会读成两三个任务名，颜色和名字就对不上了。
  const heights = runs.map((r) => r.bottom - r.top + 1).filter((v) => v >= minH).sort((a, b) => a - b);
  const typical = heights.length ? heights[heights.length >> 1] : 0;
  const out = [];
  for (const run of runs) {
    const height = run.bottom - run.top + 1;
    if (height < minH) continue;
    const pieces = typical && height > typical * 1.6 ? Math.round(height / typical) : 1;
    for (let k = 0; k < pieces; k++) {
      const top = run.top + Math.round(height * k / pieces);
      const bottom = (k === pieces - 1) ? run.bottom : run.top + Math.round(height * (k + 1) / pieces) - 1;
      const from = Math.floor((bottom - top) * 0.2);
      const to = Math.max(from + 1, (bottom - top) - Math.floor((bottom - top) * 0.2));
      const colors = run.colors.slice(top - run.top + from, top - run.top + to);
      const color = medianColor(colors.length ? colors : run.colors);
      out.push({ x, y: top, w, h: bottom - top + 1, cls: classifyColor(color), color });
    }
  }
  return out;
}

/**
 * 商人页左侧任务列表（按屏幕比例，不写死像素）。
 * 1920x1080 实测：列表 x 0~0.29，第一行从 0.333H 开始。
 * 0.335 起扫是为了避开顶上"显示已完成 / 显示未解锁"那条过滤栏。
 *
 * 底部原来只到 0.90H —— 用户 2026-11-15 的截图里最后一行「本事不是喝出来的」在 0.94H 左右，
 * 整行落在扫描区外、根本没被切出来。改成 0.965H：能覆盖到最底下一行，又不碰下面的
 * 快捷栏（「主要单 / 藏身处 / 角色…」在 0.98H 以下）。
 */
function traderListBox(W, H) {
  const w = Math.max(1, Number(W)), h = Math.max(1, Number(H));
  return { x: 0, y: Math.round(h * 0.335), w: Math.round(w * 0.29), h: Math.round(h * 0.63) };
}

/** 右上角那条状态徽标（"任意地点 完成"里的"完成"） */
function traderStatusBox(W, H) {
  const w = Math.max(1, Number(W)), h = Math.max(1, Number(H));
  return { x: Math.round(w * 0.80), y: Math.round(h * 0.215), w: Math.round(w * 0.19), h: Math.round(h * 0.06) };
}

/** 一行 OCR 出来的字 -> 状态词。只认右上角徽标那一小块，别拿整页文字来判 */
function statusFromBadge(text) {
  const s = String(text == null ? '' : text).replace(/\s+/g, '');
  if (!s) return '';
  if (/未完成|进行中|已接受|进行/.test(s)) return 'active';
  if (/失败/.test(s)) return 'failed';
  if (/完成/.test(s)) return 'done';
  return '';
}

/** 状态类 -> 应用状态。selected 要等右上角徽标；locked / unknown 一律不动 */
function statusOfClass(cls) {
  if (cls === CLASS.active) return 'active';
  if (cls === CLASS.done) return 'done';
  if (cls === CLASS.failed) return 'failed';
  return '';
}

module.exports = {
  CLASS, MIN_ROW_AVG, SELECTED_AVG,
  classifyColor, detectRows, scanlineColor,
  traderListBox, traderStatusBox, statusFromBadge, statusOfClass,
};
