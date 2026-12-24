'use strict';

/**
 * 诊断证据保全（2026-12-01）。
 *
 * ## 要解决的问题
 *
 * 用户报"黑屏"，我们手上能翻的东西只有三处，而且都不可靠：
 *   1. `Aquamap_data\app.log` —— 以前 512KB 一到就整体清空，越接近崩溃越容易被自己清掉
 *      （2026-12-09 起改成按天滚到 `logs/`、保留 5 天，不再整体清空；归档仍然保留，
 *      因为它是"崩溃那一次"的唯一快照）；
 *   2. `%ProgramData%\AquaMap\chromium-debug.log` —— 只记录**浏览器进程**，
 *      GPU/viz 子进程的 `Check failed` 全在 PID 文件里；
 *   3. `%ProgramData%\AquaMap\chromium-child\<PID>` —— 名字是 PID，
 *      而且 `isolateChildCwd` 启动时会按 2 天规则扫掉，翻旧账时连影子都没有。
 *
 * 结果就是 HANDOFF 里那句反复出现的话："只知道 launch-failed exitCode=18，不知道卡在哪一步"。
 *
 * ## 做法
 *
 * 启动时（**任何窗口创建之前**，此时崩溃日志还没生成）把**上一次运行**的这些东西
 * 归档进 `Aquamap_data\diagnostics\<时间>\`：
 *
 *   app.log          整个复制（不切分、不截断；默认上限 8MB，超了就只留尾部）
 *   chromium.log     浏览器进程日志尾部（默认 512KB）
 *   child-<PID>.log  PID 子进程日志里**有内容**的那些（0 字节的不值得存）
 *   summary.txt      从上述文件里摘出的 FATAL/CHECK/ERROR 行 + 运行环境
 *
 * 只**复制**，不删除、不移动原文件 —— 原有清理逻辑照旧跑，但归档已经先留了一份。
 * 默认只保留最近 5 份（可用 `--keep-diag=N` 调），更早的直接删除（用户要求：不进回收站）。
 *
 * ## 边界
 *
 * - 纯本地，不上传任何东西。
 * - 只碰上面这几个明确路径，不扫描用户目录。
 * - 任何一步失败都不阻断启动：证据重要，但开不了软件更糟。
 */

const fs = require('fs');
const path = require('path');

/** 一份归档里各类文件的大小上限（超出只留尾部，避免归档本身撑爆磁盘） */
const DEFAULT_LIMITS = {
  appLog: 8 * 1024 * 1024,
  chromiumLog: 512 * 1024,
  childLog: 256 * 1024,
  keepRuns: 5,
};

/** 一行值不值得抄进 summary：Chromium 断言和 Electron 自己的崩溃行 */
const INTERESTING_RE = new RegExp(
  [
    'Check failed', 'CHECK\\(', 'FATAL', 'STATUS_BREAKPOINT', '0x80000003',
    'launch-failed', 'render-process-gone', '渲染进程', 'gpu_process_host',
    'Failed to launch', 'SharedImageManager', 'GPU process exited',
    '\\[fatal\\]', '\\[exit\\]',
  ].join('|'), 'i',
);

/** 目录名用本地时间，人一眼能对上"用户说几点开的" */
function runStamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-`
    + `${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/**
 * 只复制文件尾部（大文件用），返回写入的字节数。
 * @returns {number} 实际复制的字节数；失败返回 0
 */
function copyTail(src, dest, maxBytes) {
  let fd = null;
  try {
    const st = fs.statSync(src);
    if (!st.isFile()) return 0;
    const start = Math.max(0, st.size - maxBytes);
    const len = st.size - start;
    if (len === 0) return 0;
    fd = fs.openSync(src, 'r');
    const buf = Buffer.alloc(len);
    const n = fs.readSync(fd, buf, 0, len, start);
    // 从中间开始截断时，第一行可能是半截 —— 丢掉它，免得看着像乱码
    let body = buf.subarray(0, n);
    if (start > 0) {
      const nl = body.indexOf(0x0a);
      if (nl >= 0 && nl < body.length - 1) body = body.subarray(nl + 1);
    }
    fs.writeFileSync(dest, body);
    return body.length;
  } catch {
    return 0;
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch {} }
  }
}

/**
 * 从文件里挑出"值得看"的行。
 * @returns {string[]} 最多 max 行，超了保留**最后**的（崩溃原因通常在末尾）
 */
function pickInteresting(file, max = 60) {
  try {
    const st = fs.statSync(file);
    if (!st.isFile() || st.size === 0) return [];
    // 只读尾部 1MB：日志前面都是启动噪音，真正的原因在后面
    const start = Math.max(0, st.size - 1024 * 1024);
    const len = st.size - start;
    const fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(len);
    const n = fs.readSync(fd, buf, 0, len, start);
    fs.closeSync(fd);
    const lines = buf.subarray(0, n).toString('utf8').split(/\r?\n/);
    const hits = lines.filter((l) => l && INTERESTING_RE.test(l));
    return hits.length > max ? hits.slice(-max) : hits;
  } catch {
    return [];
  }
}

/** 列出目录里的 PID 形态文件名（3~7 位数字），不判内容（内容判断在调用方） */
function listPidFiles(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isFile() && /^\d{3,7}$/.test(e.name))
      .map((e) => e.name);
  } catch {
    return [];
  }
}

/**
 * 归档上一次运行的诊断证据。
 *
 * @param {object} opts
 * @param {string} opts.destRoot      归档根目录（如 Aquamap_data\diagnostics）
 * @param {string} opts.appLog        本次运行自己的 app.log（内容就是上次运行的）
 * @param {string} [opts.chromiumLog] 浏览器进程 Chromium 日志
 * @param {string} [opts.childDir]    PID 子进程日志目录
 * @param {string} [opts.minAppLogBytes] app.log 小于这个字节数就不归档（默认 512：
 *        上次是干净启动、没什么可看的，别制造一堆空目录）
 * @param {number} [opts.keepRuns]    保留份数
 * @param {object} [opts.limits]      各类文件大小上限
 * @param {Function} [opts.log]       进度回调（写成一行字）
 * @param {Function} [opts.now]       便于测试注入时间
 * @returns {{ok:boolean, dir:string, files:string[], bytes:number, pruned:string[]}}
 */
function archiveRunEvidence(opts = {}) {
  const limits = Object.assign({}, DEFAULT_LIMITS, opts.limits || {});
  const log = typeof opts.log === 'function' ? opts.log : () => {};
  const now = typeof opts.now === 'function' ? opts.now : () => new Date();
  const result = { ok: false, dir: '', files: [], bytes: 0, pruned: [] };
  const destRoot = opts.destRoot;
  if (!destRoot) return result;

  // 1) 上次运行有没有留下东西？没有就别制造空目录
  const minBytes = opts.minAppLogBytes == null ? 512 : Number(opts.minAppLogBytes);
  let appSize = 0;
  try { appSize = fs.statSync(opts.appLog).size; } catch {}
  if (appSize < minBytes) return result;

  // 2) 建本次归档目录。同一秒内重复调用要能共存（自动重启会连开两次）
  let dir = path.join(destRoot, runStamp(now()));
  try {
    for (let i = 2; fs.existsSync(dir) && i < 100; i++) {
      dir = path.join(destRoot, `${runStamp(now())}-${i}`);
    }
    fs.mkdirSync(dir, { recursive: true });
  } catch (e) {
    log(`[诊断] 无法创建归档目录（${destRoot}）：${(e && e.message) || e}`);
    return result;
  }

  const added = [];
  const push = (name, bytes) => { if (bytes > 0) { added.push(name); result.bytes += bytes; } };

  // 3) app.log（它记的就是上次运行的事）
  push('app.log', copyTail(opts.appLog, path.join(dir, 'app.log'), limits.appLog));

  // 4) 浏览器进程的 Chromium 日志
  if (opts.chromiumLog) {
    push('chromium.log', copyTail(opts.chromiumLog, path.join(dir, 'chromium.log'), limits.chromiumLog));
  }

  // 5) PID 子进程日志：0 字节的不要（它们只是"子进程开了文件没写字"，占地方没信息）
  let childCount = 0;
  if (opts.childDir) {
    for (const name of listPidFiles(opts.childDir)) {
      const src = path.join(opts.childDir, name);
      const bytes = copyTail(src, path.join(dir, `child-${name}.log`), limits.childLog);
      if (bytes > 0) { added.push(`child-${name}.log`); result.bytes += bytes; childCount++; }
      else { try { fs.rmSync(path.join(dir, `child-${name}.log`), { force: true }); } catch {} }
    }
  }

  // 6) summary.txt：人（和我）最先看的那一页
  const summary = [];
  summary.push('# 淼图 AquaMap 诊断摘要');
  summary.push(`归档时间：${new Date().toISOString()}`);
  summary.push(`来源 app.log：${opts.appLog}（${appSize} 字节）`);
  summary.push(`Chromium：${opts.chromiumLog || '(未配置)'}`);
  summary.push(`子进程日志目录：${opts.childDir || '(未配置)'}，有内容 ${childCount} 个`);
  if (opts.env) {
    summary.push('');
    summary.push('## 运行环境');
    for (const [k, v] of Object.entries(opts.env)) summary.push(`${k}: ${v}`);
  }
  for (const [label, file] of [['app.log', 'app.log'], ['chromium.log', 'chromium.log']]) {
    const hits = pickInteresting(path.join(dir, file));
    summary.push('');
    summary.push(`## ${label} 关键行（${hits.length}）`);
    if (!hits.length) summary.push('(无)');
    else summary.push(...hits.map((l) => l.trim().slice(0, 400)));
  }
  // 子进程日志里的 CHECK 才是 0x80000003 的真正出处 —— 历史上这一直没人读（2026-12-01）
  const childHits = [];
  for (const name of added.filter((n) => n.startsWith('child-'))) {
    for (const l of pickInteresting(path.join(dir, name), 40)) childHits.push(`[${name}] ${l.trim()}`);
  }
  summary.push('');
  summary.push(`## 子进程日志关键行（${childHits.length}）`);
  if (!childHits.length) summary.push('(无)');
  else summary.push(...childHits.slice(-60).map((l) => l.slice(0, 400)));
  try {
    fs.writeFileSync(path.join(dir, 'summary.txt'), summary.join('\n') + '\n');
    added.push('summary.txt');
  } catch (e) {
    log(`[诊断] 写入摘要失败：${(e && e.message) || e}`);
  }

  result.files = added;
  result.dir = dir;
  result.ok = added.length > 0;

  // 7) 只留最近 N 份，更早的直接删
  result.pruned = pruneArchives(destRoot, limits.keepRuns);
  log(`[诊断] 已归档上次运行记录 → ${path.basename(dir)}：${added.join('、') || '空'}`
    + `，共 ${Math.round(result.bytes / 1024)}KB`
    + (result.pruned.length ? `；清理旧归档 ${result.pruned.length} 份` : ''));
  return result;
}

/**
 * 保留最近 N 份归档，其余删除。
 * 按目录名排序（`YYYYMMDD-HHmmss` 字典序就是时间序），不依赖 mtime。
 * @returns {string[]} 被删掉的目录名
 */
function pruneArchives(destRoot, keepRuns) {
  const keep = Math.max(1, Number(keepRuns) || DEFAULT_LIMITS.keepRuns);
  const pruned = [];
  let entries;
  try {
    entries = fs.readdirSync(destRoot, { withFileTypes: true });
  } catch {
    return pruned;
  }
  const dirs = entries
    .filter((e) => e.isDirectory() && /^\d{8}-\d{6}(-\d+)?$/.test(e.name))
    .map((e) => e.name)
    .sort();
  const drop = dirs.slice(0, Math.max(0, dirs.length - keep));
  for (const name of drop) {
    try {
      fs.rmSync(path.join(destRoot, name), { recursive: true, force: true });
      pruned.push(name);
    } catch { /* 被占用就下次再说，不能因为清理失败打断启动 */ }
  }
  return pruned;
}

/**
 * 收集本次运行的环境信息（写进 summary，省得来回问用户）。
 * 刻意只取"能解释黑屏"的项，不采集用户名、机器名之类。
 */
function collectEnv(opts = {}) {
  const env = opts.env || process.env;
  return {
    平台: `${process.platform} ${process.arch}`,
    系统版本: (opts.osRelease && opts.osRelease()) || '',
    Electron: (opts.electronVersion && opts.electronVersion()) || '',
    Chromium: (opts.chromeVersion && opts.chromeVersion()) || '',
    Node: opts.nodeVersion || process.versions.node,
    打包: opts.packaged ? '是' : '否',
    portable: env.PORTABLE_EXECUTABLE_FILE ? '是' : '否',
    兼容模式: opts.sandboxDisabled ? '开（已关沙箱）' : '关',
    软件渲染: opts.softwareRender ? '是' : '否',
    GPU: opts.gpuImpl || '(启动早期未知)',
  };
}

module.exports = {
  DEFAULT_LIMITS,
  INTERESTING_RE,
  runStamp,
  copyTail,
  pickInteresting,
  listPidFiles,
  archiveRunEvidence,
  pruneArchives,
  collectEnv,
};
