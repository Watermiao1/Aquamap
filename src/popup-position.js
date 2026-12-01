'use strict';

/**
 * OCR 查价浮窗的位置计算（纯函数，便于单测）。
 *
 * 为什么单独抽出来：浮窗原来是"光标右下固定偏移"（`x = 光标x - 180`，`y = 光标y + 间距`），
 * 于是贴着屏幕右边/下边按快捷键时，窗口会有一半跑到屏幕外 —— 用户看不到价格，
 * 还以为是没识别出来。
 *
 * 规则（越靠前的优先）：
 *   1. 竖直：光标下方 → 下方放不下就翻到光标上方 → 都放不下就贴底边；
 *   2. 水平：以光标为中心 → 左右放不下就贴边；
 *   3. 无论如何都要**完整落在工作区内**（工作区 = 显示器去掉任务栏的区域，
 *      多显示器时 x/y 可能是负数，所以不能直接按 0 兜底）。
 */

/**
 * @param {{x:number, y:number}} cursor 光标位置（DIP）
 * @param {{w:number, h:number}} size 浮窗尺寸（DIP）
 * @param {{x:number, y:number, width:number, height:number}} workArea 显示器工作区（DIP）
 * @param {{gap?:number}} [opts] gap：浮窗与光标的间距
 * @returns {{x:number, y:number}}
 */
function placePopup(cursor, size, workArea, opts = {}) {
  const wa = workArea || { x: 0, y: 0, width: 1920, height: 1080 };
  const gap = Number.isFinite(opts.gap) ? opts.gap : 6;
  const w = Math.max(0, Math.round(Number(size && size.w) || 0));
  const h = Math.max(0, Math.round(Number(size && size.h) || 0));
  const cx = Number(cursor && cursor.x) || 0;
  const cy = Number(cursor && cursor.y) || 0;
  const right = wa.x + wa.width;
  const bottom = wa.y + wa.height;

  // ---- 竖直 ----
  let y = cy + gap;
  if (y + h > bottom) {
    const above = cy - gap - h;
    // 上方放得下就翻上去；否则贴底边（宁可挡住光标也不能出屏）
    y = above >= wa.y ? above : bottom - h;
  }
  if (y + h > bottom) y = bottom - h;
  if (y < wa.y) y = wa.y;

  // ---- 水平 ----
  let x = cx - Math.round(w / 2);
  if (x < wa.x) x = wa.x;
  if (x + w > right) x = right - w;
  if (x < wa.x) x = wa.x; // 浮窗比屏幕还宽时贴左边（此时右侧必然溢出，无解）

  return { x: Math.round(x), y: Math.round(y) };
}

module.exports = { placePopup };
