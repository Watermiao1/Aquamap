'use strict';

/**
 * OCR 查价截取区域的尺寸计算 —— **按屏幕物理高度等比缩放**。
 *
 * 用户 2026-11-16 连报两条，方向相反但同一个根因：
 *   "ocr 识图是固定像素，在 1k 下范围会过大，不适用"
 *   "4k 下又太小"
 *
 * 塔科夫的 UI 是按**分辨率**渲染的，不随 Windows 缩放变：同一个物品 tooltip
 * 在 1080p 下像素更少、4K 下更多。所以写死物理像素必然一边多一边少。
 *
 * 基准取 **2560×1440**（用户调这套数值时的屏幕），运行时乘 `屏物理高 / 1440`。
 *
 * 两个容易搞混的点：
 *   1. "分辨率"指**物理像素高度**，不是 DIP。1080p@150% 和 1080p@100% 的物理高
 *      都是 1080，框宽必须一样 —— 所以这里**不能**乘 `scaleFactor` 之外的 DIP 概念。
 *   2. Windows 缩放本身不影响游戏内文字大小（游戏按物理像素渲染），所以缩放比例
 *      只用来把 DIP 换算成物理像素，不参与这里的等比计算。
 *
 * 探测参数（起点/步长/上限）也要跟着缩放：`ocr-width-scan.js` 里的 300/75/450
 * 同样是 1440p 基准，只缩放框宽不缩放步长会让 1080p 多爬好几档。
 */

const { DEFAULT_W: PROBE_START_REF } = require('./ocr-width-scan');

/** 基准屏高（物理像素） */
const OCR_REF_H = 1440;
/** 截取区域宽（1440p 下量出来的） */
const OCR_W_REF = 450;
/** 截取区域高 */
const OCR_H_REF = 45;
/** 区域与鼠标的向右间隔（区域在鼠标右上方） */
const OCR_GAP_REF = 24;
/** 区域与鼠标的向上间隔 */
const OCR_UP_REF = 24;
/** 贴屏幕右边缘时允许收窄到的最小宽度 */
const OCR_MIN_W_REF = 60;
/** 探测步长基准（和 ocr-width-scan 的 STEP_W 一致） */
const OCR_STEP_REF = 75;

/**
 * 按屏幕物理高度算这一屏该用多大的截取区域。
 *
 * @param {number} physH 显示器物理像素高度（1080 / 1440 / 2160）
 * @returns {{k:number, physH:number, w:number, h:number, gap:number, up:number,
 *            minW:number, probeStart:number, probeStep:number, probeMax:number}}
 *   k 是缩放系数，physH 是实际用到的屏高（非法输入会回退到基准值）。
 */
function ocrMetricsFor(physH) {
  const n = Number(physH);
  const valid = Number.isFinite(n) && n > 0;
  const h = valid ? n : OCR_REF_H;
  const k = h / OCR_REF_H;
  return {
    k,
    physH: h,
    w: Math.round(OCR_W_REF * k),
    h: Math.round(OCR_H_REF * k),
    gap: Math.round(OCR_GAP_REF * k),
    up: Math.round(OCR_UP_REF * k),
    minW: Math.round(OCR_MIN_W_REF * k),
    probeStart: Math.round(PROBE_START_REF * k),
    probeStep: Math.round(OCR_STEP_REF * k),
    probeMax: Math.round(OCR_W_REF * k),
  };
}

module.exports = {
  OCR_REF_H,
  OCR_W_REF,
  OCR_H_REF,
  OCR_GAP_REF,
  OCR_UP_REF,
  OCR_MIN_W_REF,
  OCR_STEP_REF,
  ocrMetricsFor,
};
