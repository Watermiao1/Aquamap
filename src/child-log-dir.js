'use strict';

/**
 * Chromium **子进程**日志的落点 —— 解决"根目录里一直冒出 4~6 位纯数字文件"。
 *
 * ## 现象
 *
 * 用 `npm start`（或从源码目录直接跑 electron）时，软件根目录会不断出现
 * `2096`、`3224`、`5444` 这种纯数字文件，内容是一行 Chromium 日志：
 *
 *   [90220:1201/084940.924:WARNING:viz_main_impl.cc(85)] VizNullHypothesis is disabled
 *
 * 文件名就是**进程 PID**。一次启动冒 6~7 个，大多是 0 字节。
 *
 * ## 根因（2026-12-01 实测确认，不是猜的）
 *
 * `main.js` 里开了 Chromium 自己的日志落盘：
 *   `--enable-logging=file` + `--log-file=C:\ProgramData\AquaMap\chromium-debug.log`
 * 这个组合**只对浏览器进程生效**。GPU/viz、utility 这些子进程拿到了
 * `enable-logging=file`，却拿不到 `--log-file`（Electron 不往下传），于是
 * `logging::InitLogging` 拿空路径去开文件，退回"以 PID 为文件名"，
 * 落点是**子进程的工作目录**——也就是启动软件时所在的那个目录。
 *
 * 三条实测证据：
 *   1. `chromium-debug.log` 里 `viz_main_impl` / `child_thread_impl` 出现 **0 次**，
 *      子进程的行全在那些数字文件里；
 *   2. 从别的目录启动（`cd /tmp && electron <项目>`），数字文件就全落在 /tmp，
 *      一个都不在项目根目录 —— 说明落点跟着 CWD 走；
 *   3. 试过把 `--log-file` 塞进真实 argv（不只是 appendSwitch），无效，子进程照样写 PID 文件。
 *
 * ## 为什么这事不只是"碍眼"
 *
 * `HANDOFF.md` 里记着"崩溃时真正定位 CHECK 要靠 chromium-debug.log 里的 `Check failed`"，
 * 而 `0x80000003` 那个黑屏是 **GPU 进程**的 CHECK 失败 —— 它恰好写在那些数字文件里，
 * 名字还是 PID、没人知道去捡。也就是说这套日志**一直在采、从来没被读到过**。
 *
 * ## 修法
 *
 * 1. 启动最早期 `process.chdir()` 到一个固定目录（`%ProgramData%\AquaMap\chromium-child`），
 *    子进程继承 CWD，PID 文件就落在那里、可预期、可排查；
 * 2. 启动时扫一遍这个目录和软件根目录，把**确认是 Chromium 子进程日志**的残留清掉
 *    （判定见 `looksLikeChildLog`：名字是 PID + 0 字节或首行是 Chromium 日志格式）。
 *
 * 全程只碰"名字是纯数字 + 内容确实是 Chromium 日志"的文件，别的一概不动。
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const { isAsciiPath, isUnderWindowsUsers } = require('./paddle-cache');

/** Chromium 日志首行格式：`[12345:1201/084940.924:WARNING:foo.cc(85)]` */
const CHROMIUM_LINE_RE = /^\[\d+:\d{4}\/\d{6}\.\d{3}:/;
/** 子进程日志文件名 = 进程 PID（3~7 位数字，别把 `2024` 这种年份目录名当目标） */
const STRAY_NAME_RE = /^\d{3,7}$/;
/** 超过这个大小就不当"子进程日志"处理了（正常一份几百字节） */
const MAX_STRAY_BYTES = 4 * 1024 * 1024;

/** 名字是不是"PID 形态"（只判名字，不碰文件） */
function isStrayName(name) {
  return STRAY_NAME_RE.test(String(name == null ? '' : name));
}

/**
 * 这个文件是不是 Chromium 子进程日志。
 *
 * 两个条件满足一个即可，但**都必须先通过"名字是 PID"**（由调用方判）：
 *   - 0 字节：子进程开了文件却一个字没写，最常见；
 *   - 首行匹配 Chromium 日志格式。
 *
 * 其它一律返回 false —— 宁可漏删，不可误删。
 */
function looksLikeChildLog(file) {
  try {
    const st = fs.statSync(file);
    if (!st.isFile()) return false;
    if (st.size === 0) return true;
    if (st.size > MAX_STRAY_BYTES) return false;
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.alloc(256);
      const n = fs.readSync(fd, buf, 0, 256, 0);
      return CHROMIUM_LINE_RE.test(buf.subarray(0, n).toString('utf8'));
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}

/**
 * 选一个纯 ASCII、可写、不在用户目录下的子进程日志目录。
 *
 * 为什么必须 ASCII：Chromium 写日志不认非 ASCII 路径（`main.js` 里那段注释已经踩过一次，
 * 放 `G:\地图\…` 下压根不生成）。为什么避开 C:\Users：和 OCR 缓存同一个理由，用户要求过。
 *
 * @param {object} [env] 便于单测注入
 * @returns {string} 绝对路径；没有可用的返回空串
 */
function pickChildLogDir(env = process.env) {
  const programData = env.ProgramData || env.PROGRAMDATA || 'C:\\ProgramData';
  const tmp = env.TEMP || env.TMP || os.tmpdir();
  const candidates = [
    path.win32.join(programData, 'AquaMap', 'chromium-child'),
    path.win32.join(tmp, 'aquamap-child'),
  ];
  return candidates.find((d) => isAsciiPath(d) && !isUnderWindowsUsers(d)) || '';
}

/**
 * 清掉某个目录里残留的子进程日志。
 *
 * @param {string} dir 目录（不存在直接返回空结果）
 * @param {{keepMs?:number, log?:Function}} [opts]
 *   keepMs：多久以内的留着（默认 0 = 全删）。留着是为了崩溃后还能翻到 `Check failed`。
 * @returns {{removed:string[], failed:string[]}}
 */
function sweepStrayLogs(dir, opts = {}) {
  const keepMs = Number(opts.keepMs) || 0;
  const log = typeof opts.log === 'function' ? opts.log : () => {};
  const removed = [];
  const failed = [];
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return { removed, failed };
  }
  const nowMs = Date.now();
  for (const ent of entries) {
    if (!ent.isFile()) continue;              // 只处理普通文件，不递归、不碰目录
    if (!isStrayName(ent.name)) continue;     // 名字必须是 PID 形态
    const full = path.join(dir, ent.name);
    if (!looksLikeChildLog(full)) continue;   // 内容必须是 Chromium 日志
    if (keepMs > 0) {
      try {
        const st = fs.statSync(full);
        if (nowMs - st.mtimeMs < keepMs) continue;   // 还新鲜，留着给排查用
      } catch { /* 读不到 stat 就当过期，照删 */ }
    }
    try {
      fs.rmSync(full, { force: true });       // 用户要求：直接删，不进回收站
      removed.push(ent.name);
    } catch (e) {
      failed.push(ent.name);
      log(`子进程日志清理失败（${ent.name}）：${(e && e.message) || e}`);
    }
  }
  return { removed, failed };
}

/**
 * 启动最早期调用：把 CWD 挪到子进程日志目录，并清掉根目录的历史残留。
 *
 * **必须在任何 BrowserWindow 创建之前**（GPU 进程是在建窗时才 spawn 的，
 * 它继承的是当时的 CWD）。`main.js` 里挂在 Chromium 日志开关那段之前。
 *
 * @param {{appRoot?:string, dir?:string, env?:object, keepMs?:number, log?:Function}} [opts]
 *   dir：直接指定日志目录（单测用；生产走 pickChildLogDir）
 * @returns {{dir:string, chdir:boolean, removed:string[], legacyRemoved:string[], failed:string[]}}
 */
function isolateChildCwd(opts = {}) {
  const env = opts.env || process.env;
  const log = typeof opts.log === 'function' ? opts.log : () => {};
  const keepMs = opts.keepMs == null ? 2 * 24 * 3600 * 1000 : Number(opts.keepMs) || 0;
  const appRoot = opts.appRoot || '';

  // ① 归档钩子（先做）：在**任何清扫之前**让调用方把上一轮的 PID 日志复制走。
  // 顺序很重要 —— 根目录清扫是"全删"，目标目录清扫按 keepMs 删；
  // 先归档才不会把"隔天再开的崩溃现场"删掉（2026-12-01 证据保全）。
  const beforeSweep = typeof opts.beforeSweep === 'function' ? opts.beforeSweep : null;
  if (beforeSweep) {
    try { beforeSweep(); } catch (e) { log('[chromium] 归档钩子异常（不影响清扫）：' + ((e && e.message) || e)); }
  }

  // ② 先把软件根目录里已经堆下来的历史残留清掉（这些是纯垃圾，0 字节居多，全删）
  let legacyRemoved = [];
  if (appRoot) {
    const r = sweepStrayLogs(appRoot, { keepMs: 0, log });
    legacyRemoved = r.removed;
    if (legacyRemoved.length) {
      log(`[chromium] 已清理根目录残留的子进程日志 ${legacyRemoved.length} 个（数字文件名 = PID）`);
    }
  }

  // ③ 挪 CWD
  const dir = opts.dir || pickChildLogDir(env);
  let moved = false;
  let removed = [];
  let failed = [];
  if (dir) {
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.accessSync(dir, fs.constants.W_OK);
      // 上一轮留下的先扫一遍（保留最近 2 天，崩溃后还能翻 Check failed）
      const r = sweepStrayLogs(dir, { keepMs, log });
      removed = r.removed;
      failed = r.failed;
      if (removed.length) {
        log(`[chromium] 已清理旧的子进程日志 ${removed.length} 个 → ${dir}`);
      }
      process.chdir(dir);
      moved = true;
    } catch (e) {
      log(`[chromium] 子进程日志目录不可用（${dir}）：${(e && e.message) || e}，数字文件仍会落在当前目录`);
    }
  } else {
    log('[chromium] 找不到可写的 ASCII 目录，子进程日志仍会落在当前目录');
  }

  return { dir: moved ? dir : '', chdir: moved, removed, legacyRemoved, failed };
}

module.exports = {
  CHROMIUM_LINE_RE,
  STRAY_NAME_RE,
  isStrayName,
  looksLikeChildLog,
  pickChildLogDir,
  sweepStrayLogs,
  isolateChildCwd,
};
