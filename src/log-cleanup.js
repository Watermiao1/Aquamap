'use strict';

/**
 * 删除"整段都在切点之前"的游戏日志会话目录（转生清理用，用户 2026-11-22）。
 *
 * 判据是会话里 `application_*.log` 的**最新 mtime**：整段都早于切点才删。
 * 跨切点的会话（转生就发生在那一局里）一律保留 —— 删它会把这一世的通知一起带走，
 * 而软件本来就按切点过滤，留着完全不影响识别结果。
 *
 * 这是**不可恢复**的操作，所以调用方必须是用户明确点了「删除转生前的日志」才走到这里。
 */

const fs = require('fs');
const path = require('path');

/**
 * @param {string} root 日志根目录（.../build/Logs）
 * @param {number} cutoff 切点（毫秒时间戳）
 * @param {{skip?:string, log?:(m:string)=>void}} [opts] skip = 不要删的目录绝对路径（正在监听的会话）
 * @returns {{deleted:number, names:string[]}}
 */
function deleteSessionsBefore(root, cutoff, opts = {}) {
  const out = { deleted: 0, names: [] };
  if (!root || !Number.isFinite(cutoff) || cutoff <= 0) return out;
  const log = typeof opts.log === 'function' ? opts.log : () => {};
  let names = [];
  try { names = fs.readdirSync(root); } catch { return out; }
  for (const name of names) {
    if (!/^log_/i.test(name)) continue;
    const full = path.join(root, name);
    if (opts.skip && path.resolve(full) === path.resolve(opts.skip)) continue;   // 正在看的别删
    let st;
    try { st = fs.statSync(full); } catch { continue; }
    if (!st.isDirectory()) continue;
    let newest = 0;
    try {
      for (const f of fs.readdirSync(full)) {
        if (!/application_\d+\.log$/i.test(f)) continue;
        try { newest = Math.max(newest, fs.statSync(path.join(full, f)).mtimeMs); } catch {}
      }
    } catch { continue; }
    if (!newest || newest >= cutoff) continue;   // 跨切点 / 空目录：不删
    try {
      fs.rmSync(full, { recursive: true, force: true });
      out.deleted++;
      out.names.push(name);
      log(`[questlog] 删除转生前的会话目录：${name}`);
    } catch (e) {
      log(`[questlog] 删除失败 ${name}：${(e && e.message) || e}`);
    }
  }
  return out;
}

module.exports = { deleteSessionsBefore };
