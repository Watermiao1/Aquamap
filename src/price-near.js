'use strict';

/**
 * 「商人收购价接近 24h 均价」标注（用户 2026-12-17）。
 *
 * 口径：最高商人收购价（OCR 浮窗「收购价 · 商人」显示的就是它）与 24h 均价的差距
 * 在 5% 以内（|收购价 - 均价| / 均价 <= 0.05，含边界）。缺收购价 / 缺均价 /
 * 均价 <= 0 一律不算接近。
 *
 * 计算发生在资料库更新时（tools/fetch-economy.js 写 data/economy-dump.json），
 * 结果记在每条价格记录的 `nearAvg` 上；OCR 浮窗只读这个标注，不在渲染时重算。
 */

const NEAR_AVG_RATIO = 0.05;

/** 从 sell 列表里取最高商人收购价（兼容 {p} 与 {t,p} / {name,p} 两种形状） */
function bestSellPrice(sell) {
  let best = null;
  for (const s of Array.isArray(sell) ? sell : []) {
    const p = Number(s && s.p);
    if (!Number.isFinite(p) || p <= 0) continue;
    if (best == null || p > best) best = p;
  }
  return best;
}

/** 商人收购价与 24h 均价差距是否在 5% 以内 */
function sellNearAvg(sell, avg) {
  const a = Number(avg);
  if (!Number.isFinite(a) || a <= 0) return false;
  const best = bestSellPrice(sell);
  if (best == null) return false;
  return Math.abs(best - a) / a <= NEAR_AVG_RATIO;
}

/** 给一条价格记录（priceOf 的返回值）算好 nearAvg 标注（原地写并返回） */
function annotateNearAvg(price) {
  if (!price || typeof price !== 'object') return price;
  price.nearAvg = sellNearAvg(price.sell, price.avg);
  return price;
}

module.exports = { NEAR_AVG_RATIO, bestSellPrice, sellNearAvg, annotateNearAvg };
