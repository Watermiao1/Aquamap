'use strict';

/**
 * 自动健身宏：双击热键 -> 按一次 F -> 按固定节奏点 15 次鼠标左键。
 *
 * 延迟是用户 2026-11-17 给的毫秒值（第 1 次点击前等 2500ms，之后每次按列表等待）。
 * 这里只做流程，不碰 Electron / PowerShell；按键注入由调用方传进来，方便单测。
 */

const FITNESS_MACRO_DELAYS = Object.freeze([
  2450, 1550, 1650, 1750, 1780,
  1710, 1750, 1670, 1685, 1605,
  1530, 1480, 1493, 1442, 1438,
]);

/**
 * 把设置里的延迟数组清洗成 15 个 0~60000 的整数；不合法就整组回默认。
 * 设置页「更改延迟」保存前也走这里，避免手改 settings.json 塞进字符串/负数。
 */
function normalizeFitnessDelays(input) {
  if (!Array.isArray(input) || input.length !== FITNESS_MACRO_DELAYS.length) {
    return [...FITNESS_MACRO_DELAYS];
  }
  const out = [];
  for (const v of input) {
    const n = Number(v);
    if (!Number.isFinite(n)) return [...FITNESS_MACRO_DELAYS];
    out.push(Math.max(0, Math.min(60000, Math.round(n))));
  }
  return out;
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * @param {object} opts
 * @param {() => Promise<string>} opts.pressF 返回 'ok' / 'skip:...' / 'err'
 * @param {() => Promise<string>} opts.leftClick 返回 'ok' / 'skip:...' / 'err'
 * @param {(ms:number) => Promise<void>} [opts.wait]
 * @param {(msg:string) => void} [opts.log]
 * @returns {Promise<boolean>} 全部完成返回 true；中途被跳过/失败返回 false
 */
async function runFitnessMacro(opts = {}) {
  const pressF = opts.pressF;
  const leftClick = opts.leftClick;
  const waitFn = opts.wait || wait;
  const log = opts.log || (() => {});
  const delays = normalizeFitnessDelays(opts.delays || FITNESS_MACRO_DELAYS);

  if (typeof pressF !== 'function' || typeof leftClick !== 'function') {
    throw new Error('runFitnessMacro 缺少 pressF / leftClick');
  }

  const first = await pressF();
  if (first !== 'ok') {
    log(`按 F 失败（${first || '无响应'}），宏中止`);
    return false;
  }

  for (let i = 0; i < delays.length; i++) {
    await waitFn(delays[i]);
    const r = await leftClick();
    if (r !== 'ok') {
      log(`第 ${i + 1}/${delays.length} 次左键失败（${r || '无响应'}），宏中止`);
      return false;
    }
  }

  return true;
}

module.exports = { FITNESS_MACRO_DELAYS, normalizeFitnessDelays, runFitnessMacro };
