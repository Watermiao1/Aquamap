'use strict';

/**
 * 自己的日志（app.log / mini.log）按天滚动 + 保留最近 N 天。
 *
 * ## 为什么改（用户 2026-12-09）
 *
 * 用户的原话：「现在 app.log 是每天删除吗？？？？？别啊，起码也是删除 5 天前的」。
 *
 * 实际比"每天删"更糟：以前根本没有按天，而是**满 512KB 就 `writeFileSync(file, '')`
 * 整体清空**（mini.log 是 256KB）。写得勤的时候一天能清好几次，而且清空发生在运行中 ——
 * 越接近出问题，越容易把前面那段现场抹掉，最后只剩"最后一屏"。
 *
 * ## 现在怎么做
 *
 *   `userData/app.log`            当天正在写的文件（**位置不变**，诊断归档、用户找日志都还认它）
 *   `userData/logs/app-2026-12-09.log`   滚下去的历史（同一天滚多次会带 -1 / -2 后缀）
 *   `userData/logs/mini-2026-12-09.log`  小地图日志同理
 *
 * 滚动时机只有两个：
 *   1. 跨天（写之前判断文件 mtime 的**日期**和今天不同）—— 必须在 append 之前，
 *      因为 append 会把 mtime 改成今天，之后就再也判不出跨天了；
 *   2. 单文件超过上限（app 512KB / mini 256KB）—— 滚走，不清空。
 *
 * 清理只按**文件名里的日期**判断（不看 mtime：复制/备份会改 mtime，日期才是事实），
 * 早于 `keepDays` 天（含今天算第 1 天）的直接删，不进回收站。
 */

const fs = require('fs');
const path = require('path');

const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_KEEP_DAYS = 5;

function pad(n) { return String(n).padStart(2, '0'); }

/**
 * 本地日期键 `YYYY-MM-DD`。
 * 用本地时间而不是 ISO 的 UTC：日志是给人对着"今天几点"看的，UTC 在 +8 区会差出一天。
 */
function dayKey(ts) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** 同一天内的滚动加个时分秒，方便排先后 */
function timeKey(ts) {
  const d = new Date(ts);
  return `${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

function logsDirFor(file) {
  return path.join(path.dirname(file), 'logs');
}

/** 目标名已被占用时依次加 -1 / -2，绝不覆盖已有历史 */
function uniquePath(dir, base) {
  let p = path.join(dir, `${base}.log`);
  let i = 1;
  while (fs.existsSync(p) && i < 1000) {
    p = path.join(dir, `${base}-${i}.log`);
    i++;
  }
  return p;
}

/**
 * 把 file 滚到 logs/ 下，返回目标路径（没滚成返回 null）。
 * @param {string} file
 * @param {{dir?:string, now?:number, log?:(m:string)=>void}} [opts]
 */
function rotateNow(file, opts = {}) {
  const now = Number.isFinite(opts.now) ? opts.now : Date.now();
  const log = typeof opts.log === 'function' ? opts.log : () => {};
  let st;
  try { st = fs.statSync(file); } catch { return null; }
  if (!st.isFile() || st.size === 0) return null;   // 0 字节不值得留，免得攒一堆空文件

  const dir = opts.dir || logsDirFor(file);
  try { fs.mkdirSync(dir, { recursive: true }); } catch {}

  const base = path.basename(file, path.extname(file));       // app / mini
  const day = dayKey(st.mtimeMs || now);
  // 同一天第二次滚（超上限）才加时分秒；跨天的一般一天一次，名字干净点
  const sameDay = day === dayKey(now);
  const name = sameDay ? `${base}-${day}-${timeKey(now)}` : `${base}-${day}`;
  const dest = uniquePath(dir, name);

  try {
    fs.renameSync(file, dest);
  } catch {
    // 被占用 / 跨盘：退回复制 + 清空（至少历史留下了，不丢）
    try {
      fs.copyFileSync(file, dest);
      fs.writeFileSync(file, '');
    } catch (e2) {
      log(`[日志] 日志归档失败 ${path.basename(file)}：${(e2 && e2.message) || e2}`);
      return null;
    }
  }
  log(`[日志] ${path.basename(file)} → ${path.join('logs', path.basename(dest))}`);
  return dest;
}

/**
 * 删掉 `dir` 里早于 keepDays 的滚动日志。
 * 只认自己起的名字（`app-YYYY-MM-DD…` / `mini-YYYY-MM-DD…`），别的东西一律不碰。
 * @param {string} dir
 * @param {{keepDays?:number, now?:number, log?:(m:string)=>void}} [opts]
 * @returns {{deleted:number, names:string[]}}
 */
function prune(dir, opts = {}) {
  const now = Number.isFinite(opts.now) ? opts.now : Date.now();
  const keepDays = Number.isFinite(opts.keepDays) && opts.keepDays > 0 ? opts.keepDays : DEFAULT_KEEP_DAYS;
  const log = typeof opts.log === 'function' ? opts.log : () => {};
  const out = { deleted: 0, names: [] };

  let names;
  try { names = fs.readdirSync(dir); } catch { return out; }

  // 保留"今天 + 往前 keepDays-1 天"，更早的删
  const cutoff = dayKey(now - (keepDays - 1) * DAY_MS);

  for (const name of names) {
    const m = /^(app|mini)-(\d{4}-\d{2}-\d{2})/.exec(name);
    if (!m) continue;                       // 不是我们的滚动文件，别动
    if (m[2] >= cutoff) continue;           // YYYY-MM-DD 字典序 == 时间序
    const full = path.join(dir, name);
    try {
      const st = fs.statSync(full);
      if (!st.isFile()) continue;
      fs.rmSync(full, { force: true });     // 用户要求：直接删，不进回收站
      out.deleted++;
      out.names.push(name);
    } catch {}
  }
  if (out.deleted) log(`[日志] 清理了 ${out.deleted} 份过期日志（保留最近 ${keepDays} 天）：${out.names.join('、')}`);
  return out;
}

/** 跨天了才滚（写之前调用；append 之后 mtime 就是今天，判不出来） */
function rotateIfDayChanged(file, opts = {}) {
  const now = Number.isFinite(opts.now) ? opts.now : Date.now();
  let st;
  try { st = fs.statSync(file); } catch { return null; }
  if (!st.isFile() || st.size === 0) return null;
  if (dayKey(st.mtimeMs) === dayKey(now)) return null;
  const dest = rotateNow(file, { ...opts, now });
  if (dest) prune(opts.dir || logsDirFor(file), { keepDays: opts.keepDays, now, log: opts.log });
  return dest;
}

/** 超过上限才滚（append 之后调用） */
function rotateIfTooBig(file, opts = {}) {
  const now = Number.isFinite(opts.now) ? opts.now : Date.now();
  const maxBytes = Number.isFinite(opts.maxBytes) && opts.maxBytes > 0 ? opts.maxBytes : 0;
  if (!maxBytes) return null;
  let st;
  try { st = fs.statSync(file); } catch { return null; }
  if (!st.isFile() || st.size <= maxBytes) return null;
  const dest = rotateNow(file, { ...opts, now });
  if (dest) prune(opts.dir || logsDirFor(file), { keepDays: opts.keepDays, now, log: opts.log });
  return dest;
}

/** 启动时清一次：哪怕这次没滚，也要把超过 keepDays 的老文件删掉 */
function pruneUserLogs(userDataDir, opts = {}) {
  return prune(path.join(userDataDir, 'logs'), opts);
}

module.exports = {
  DAY_MS,
  DEFAULT_KEEP_DAYS,
  dayKey,
  timeKey,
  logsDirFor,
  rotateNow,
  rotateIfDayChanged,
  rotateIfTooBig,
  prune,
  pruneUserLogs,
};
