'use strict';

/**
 * 自动更新：把下载好的 zip 铺到程序目录（2026-12-01）。
 *
 * ## 为什么这一步不能由主进程自己完成
 *
 * 实测（本机 Node 22 + Windows 11）对一个**正在运行**的 exe：
 *
 *   1. rename 到 `xxx.old`        → 成功
 *   2. 把新文件 rename 到原路径    → 成功
 *   3. 删掉 `xxx.old`             → **EPERM**（旧进程还占着句柄）
 *
 * 也就是说"换文件"本身可以做到，但"清理旧文件"必须等旧进程退出。
 * 更麻烦的是主进程退出瞬间可能还要写配置/日志，自己替换自己容易把进程搞崩。
 *
 * 所以这里只做**纯计算**：比对目录、算出要写哪些文件、要保护哪些用户数据，
 * 产出一个替换计划（JSON）。真正动手的是 `launcher/Program.cs` 的 `--apply-update` 模式 ——
 * 它在主进程退出后接管，按计划铺文件、清旧文件、启动新版。
 *
 * ## 用户数据必须活着
 *
 * 用户的配置、标注、任务进度都在**程序目录下的 `Aquamap_data`**（见 main.js 的
 * `USER_DATA_DIR_NAME`）。如果更新时把新包整目录覆盖上去，这些会被清空 ——
 * 那是比不更新严重得多的事故。所以替换计划里显式列出"保护清单"，
 * 而且更新器执行时**只删除、不覆盖**保护清单里的内容。
 *
 * ## 边界
 *
 * - 只碰程序目录内部；不写注册表、不到 Program Files 以外的地方动文件。
 * - 不解压到程序目录再移动（先解到 `<用户数据>/updates/staging`，验证完整后再逐文件铺）。
 * - 任何一步失败都返回 `{ok:false}`，调用方保持当前版本继续可用。
 */

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');

/** 更新时绝不覆盖/删除的目录名与文件名（相对程序根目录） */
const PROTECTED = [
  'Aquamap_data',          // 用户配置 / 标注 / 任务进度 / 日志
  'tarkov-offline-map-temp', // 2026-11-15 之前的旧数据目录名，老用户还在用
];

/**
 * 判断某个相对路径是否受保护（等于保护项，或在其内部）。
 *
 * 凡是"看起来不正常"的路径一律当受保护处理（拒绝写入）：空、绝对路径、盘符开头、
 * 带 `..` 穿越的，都不该出现在替换计划里。宁可少铺一个文件，也不能写错地方。
 *
 * @param {string} rel 以 `/` 分隔的相对路径
 * @returns {boolean}
 */
function isProtected(rel) {
  const raw = String(rel || '');
  // 前导斜杠必须**先判**再剥：`/etc/passwd` 剥完变成 `etc/passwd`，
  // 看着像个正常相对路径，实际是绝对路径（POSIX 根）。剥之前不拦就漏了。
  if (/^[/\\]/.test(raw)) return true;                   // 绝对路径（POSIX）
  const p = raw.replace(/\\/g, '/');
  if (!p) return true;
  if (/^[a-zA-Z]:/.test(p)) return true;                 // 盘符绝对路径
  const norm = path.posix.normalize(p);
  if (norm.startsWith('..') || norm === '.' || norm.includes('/../')) return true;
  if (norm.startsWith('/')) return true;                 // 归一化后又跑回根目录（如 `a//../../`）
  const top = norm.split('/')[0];
  return PROTECTED.includes(top);
}

/**
 * 最小 zip 读取器：只支持本项目自己产出的 zip（deflate / store，无 zip64、无加密）。
 *
 * 用它而不是第三方库：解压逻辑必须和 `tools/make-release-zip.js` 的写入逻辑配对，
 * 两边都是本项目的一部分，格式边界完全可控，也便于单测。
 *
 * @param {string} zipPath
 * @returns {Array<{name:string, method:number, compSize:number, size:number,
 *                  localOffset:number, crc:number}>}
 */
function readZipEntries(zipPath) {
  const buf = fs.readFileSync(zipPath);
  // 从尾部找 EOCD（签名 0x06054b50），最多回退 64KB（zip 注释最长 65535）
  let eocd = -1;
  const minPos = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minPos; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('不是有效的 zip（找不到中央目录）');

  const count = buf.readUInt16LE(eocd + 10);
  let off = buf.readUInt32LE(eocd + 16);
  const entries = [];
  for (let i = 0; i < count; i++) {
    if (off + 46 > buf.length) throw new Error('中央目录已损坏');
    if (buf.readUInt32LE(off) !== 0x02014b50) throw new Error('中央目录签名不正确');
    const method = buf.readUInt16LE(off + 10);
    const crc = buf.readUInt32LE(off + 16);
    const compSize = buf.readUInt32LE(off + 20);
    const size = buf.readUInt32LE(off + 24);
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const commentLen = buf.readUInt16LE(off + 32);
    const localOffset = buf.readUInt32LE(off + 42);
    const name = buf.slice(off + 46, off + 46 + nameLen).toString('utf8');
    entries.push({ name, method, compSize, size, localOffset, crc });
    off += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

/**
 * 从 zip 里取出某个条目的原始内容。
 *
 * @param {Buffer} buf 整个 zip 的 buffer
 * @param {object} entry readZipEntries 返回的条目
 * @returns {Buffer}
 */
function extractEntry(buf, entry) {
  const lo = entry.localOffset;
  if (buf.readUInt32LE(lo) !== 0x04034b50) throw new Error('本地文件头签名不正确');
  const nameLen = buf.readUInt16LE(lo + 26);
  const extraLen = buf.readUInt16LE(lo + 28);
  const start = lo + 30 + nameLen + extraLen;
  const body = buf.slice(start, start + entry.compSize);
  let out;
  if (entry.method === 0) out = body;
  else if (entry.method === 8) out = zlib.inflateRawSync(body);
  else throw new Error('不支持的压缩方式：' + entry.method);
  if (zlib.crc32) {
    const crc = zlib.crc32(out) >>> 0;
    if (crc !== entry.crc) throw new Error('CRC 校验失败：' + entry.name);
  }
  return out;
}

/**
 * 把 zip 解到暂存目录，返回解出的文件清单。
 *
 * 安全约束：拒绝绝对路径、`..` 穿越和受保护路径 —— 即使 zip 被替换成恶意内容，
 * 也不能写到程序目录之外或用户数据里。
 *
 * @param {string} zipPath
 * @param {string} stagingDir
 * @returns {{ok:boolean, error?:string, files?:Array<{rel:string, size:number}>}}
 */
function extractTo(zipPath, stagingDir) {
  try {
    fs.rmSync(stagingDir, { recursive: true, force: true });
    fs.mkdirSync(stagingDir, { recursive: true });
    const buf = fs.readFileSync(zipPath);
    const entries = readZipEntries(zipPath);
    const files = [];
    for (const ent of entries) {
      const rel = ent.name.replace(/\\/g, '/');
      if (rel.endsWith('/')) continue;                        // 目录条目，跳过（按文件自动建）
      if (path.isAbsolute(rel) || /^[a-zA-Z]:/.test(rel)) throw new Error('zip-absolute-path');
      const norm = path.posix.normalize(rel);
      if (norm.startsWith('..') || norm.includes('/../')) throw new Error('zip-path-traversal');
      if (isProtected(norm)) continue;                        // 包里不该有用户数据，有也不覆盖
      const dest = path.join(stagingDir, norm);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, extractEntry(buf, ent));
      files.push({ rel: norm, size: ent.size });
    }
    return { ok: true, files };
  } catch (e) {
    // 失败时**必须**把暂存区清干净：留着半成品，下次 apply 会因为目录里混着旧文件
    // 算出一份错误的替换计划（宁可让用户重下一遍）。
    // 这里用 throw + 统一 catch 而不是 for 里 return：return 会把"已经写进去的那几个文件"留下。
    try { fs.rmSync(stagingDir, { recursive: true, force: true }); } catch {}
    return { ok: false, error: (e && e.message) || 'extract-failed' };
  }
}

/**
 * 生成替换计划：哪些文件要铺、哪些目录要清、哪些必须保留。
 *
 * 之所以要"清理清单"：新版本可能删除了某些文件（比如弃用的 dll、改名后的资源）。
 * 只做覆盖不动删除的话，旧文件会一直留着，偶发地被程序加载 —— 那是很难查的玄学 bug。
 *
 * @param {string} stagingDir 已解压的新版本
 * @param {string} targetDir  程序目录（exe 所在目录）
 * @returns {{ok:boolean, error?:string, plan?:object}}
 */
function buildPlan(stagingDir, targetDir) {
  try {
    const incoming = [];
    const walk = (dir, base) => {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const abs = path.join(dir, ent.name);
        const rel = path.relative(base, abs).split(path.sep).join('/');
        if (isProtected(rel)) continue;
        if (ent.isDirectory()) walk(abs, base);
        else if (ent.isFile()) incoming.push(rel);
      }
    };
    walk(stagingDir, stagingDir);
    if (!incoming.length) return { ok: false, error: 'staging-empty' };

    // 现有文件里，新包里不存在的（排除受保护目录）→ 更新后删除
    const incomingSet = new Set(incoming);
    const stale = [];
    const scan = (dir, base) => {
      if (!fs.existsSync(dir)) return;
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const abs = path.join(dir, ent.name);
        const rel = path.relative(base, abs).split(path.sep).join('/');
        if (isProtected(rel)) continue;
        if (ent.isDirectory()) scan(abs, base);
        else if (ent.isFile() && !incomingSet.has(rel)) stale.push(rel);
      }
    };
    scan(targetDir, targetDir);

    return {
      ok: true,
      plan: {
        version: null,          // 由调用方填
        stagingDir,
        targetDir,
        // 执行顺序：先铺新文件，再删旧文件，最后清暂存目录
        write: incoming,
        remove: stale,
        keep: PROTECTED.slice(),
        createdAt: new Date().toISOString(),
      },
    };
  } catch (e) {
    return { ok: false, error: (e && e.message) || 'plan-failed' };
  }
}

/**
 * 增量包的替换计划（用户 2026-12-01）。
 *
 * **不能复用 buildPlan()**：那个函数把"staging 里没有的旧文件"全列进 remove。
 * 补丁 zip 里只有变化的文件 —— 直接套 buildPlan 会把 950MB 的 paddle_ocr、
 * 410MB 的 data 全删掉。所以补丁计划完全由 manifest 说了算：
 *
 *   write  = manifest.files（只写这些）
 *   remove = manifest.remove（只删这些）
 *
 * 两道校验，缺一不可：
 *   ① 补丁内容：staging 里每个文件的 SHA256 必须等于 manifest 里的 sha256（防传坏/被篡改）；
 *   ② 旧版基线：目标目录里对应文件的 SHA256 必须等于 manifest 里的 expect
 *      （防用户装的根本不是这个旧版本 / 手改过程序文件）。任一不符就整份拒绝，
 *      调用方退回全量 zip 重下 —— 宁可多下 1.2GB，也不能把半新半旧的目录交给用户。
 *
 * ③ 块级补丁（2026-12-12）：manifest 里的 `patch.blob` 是"旧文件 + 差异块"，
 *    先在暂存目录把它还原成完整新文件（校验 newSize 与 sha256），再交给更新器
 *    按普通文件写。这样 exe 这类 180MB 的大文件只传几 KB 的差异块。
 *
 * @param {string} stagingDir 已解压的补丁目录（含 patch-manifest.json）
 * @param {string} targetDir  程序目录
 * @param {object} manifest
 */
function applyBlockPatch(oldPath, blobPath, blocks, newSize) {
  if (!Array.isArray(blocks) || !blocks.length) throw new Error('bad-blocks');
  if (!Number.isFinite(newSize) || newSize < 0) throw new Error('bad-size');
  const tmp = `${oldPath}.blockpatch-${process.pid}.tmp`;
  fs.copyFileSync(oldPath, tmp);
  const blobFd = fs.openSync(blobPath, 'r');
  const out = fs.openSync(tmp, 'r+');
  try {
    let pos = 0;
    for (const b of blocks) {
      const off = Number(b && b.offset);
      const len = Number(b && b.length);
      if (!Number.isFinite(off) || !Number.isFinite(len) || off < 0 || len <= 0) throw new Error('bad-block');
      const buf = Buffer.allocUnsafe(len);
      const got = fs.readSync(blobFd, buf, 0, len, pos);
      if (got !== len) throw new Error('blob-truncated');
      pos += len;
      fs.writeSync(out, buf, 0, len, off);
    }
    if (fs.fstatSync(out).size !== newSize) fs.ftruncateSync(out, newSize);
  } catch (e) {
    try { fs.closeSync(out); } catch {}
    try { fs.rmSync(tmp, { force: true }); } catch {}
    throw e;
  } finally {
    try { fs.closeSync(out); } catch {}
    fs.closeSync(blobFd);
  }
  return tmp;
}

function buildPatchPlan(stagingDir, targetDir, manifest) {
  try {
    if (!manifest || manifest.format !== 1) return { ok: false, error: 'bad-manifest' };
    if (!Array.isArray(manifest.files) || !Array.isArray(manifest.remove)) {
      return { ok: false, error: 'bad-manifest' };
    }
    const sha = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    const safeRel = (raw) => {
      const rel = String(raw || '');
      if (!rel || path.isAbsolute(rel) || /^[a-zA-Z]:/.test(rel)) throw new Error('bad-path:' + rel);
      const norm = path.posix.normalize(rel.replace(/\\/g, '/'));
      if (norm.startsWith('..') || norm.includes('/../') || isProtected(norm)) {
        throw new Error('unsafe-path:' + rel);
      }
      return norm;
    };

    const write = [];
    for (const f of manifest.files) {
      const rel = safeRel(f.path);
      const src = path.join(stagingDir, rel);

      // 块级补丁（2026-12-12）：包里没有完整文件，只有差异块。
      // 拿用户目录里的旧文件还原 → 校验 → 落到暂存目录，后面流程完全不用改。
      if (f.patch && f.patch.blob) {
        const expect = String(f.expect || '').toLowerCase();
        const cur = path.join(targetDir, rel);
        if (!expect || !fs.existsSync(cur)) return { ok: false, error: 'version-mismatch-missing:' + rel };
        if (sha(cur) !== expect) return { ok: false, error: 'version-mismatch:' + rel };
        const blobRel = safeRel(f.patch.blob);
        const blobPath = path.join(stagingDir, blobRel);
        if (!fs.existsSync(blobPath)) return { ok: false, error: 'patch-blob-missing:' + rel };
        if (f.patch.sha256 && sha(blobPath) !== String(f.patch.sha256).toLowerCase()) {
          return { ok: false, error: 'patch-blob-corrupt:' + rel };
        }
        let tmp = '';
        try {
          tmp = applyBlockPatch(cur, blobPath, f.patch.blocks, Number(f.patch.newSize));
        } catch (e) {
          return { ok: false, error: 'patch-rebuild-failed:' + rel };
        }
        if (sha(tmp) !== String(f.sha256 || '').toLowerCase()) {
          try { fs.rmSync(tmp, { force: true }); } catch {}
          return { ok: false, error: 'patch-rebuild-corrupt:' + rel };
        }
        fs.mkdirSync(path.dirname(src), { recursive: true });
        fs.copyFileSync(tmp, src);
        try { fs.rmSync(tmp, { force: true }); } catch {}
        write.push(rel);
        continue;
      }

      if (!fs.existsSync(src)) return { ok: false, error: 'patch-file-missing:' + rel };
      const got = sha(src);
      if (got !== String(f.sha256 || '').toLowerCase()) {
        return { ok: false, error: 'patch-file-corrupt:' + rel };
      }
      const expect = String(f.expect || '').toLowerCase();
      if (expect) {
        const cur = path.join(targetDir, rel);
        // expect 有值说明旧版里本来就有这个文件；现在找不到 = 不是同一个旧版本
        if (!fs.existsSync(cur)) return { ok: false, error: 'version-mismatch-missing:' + rel };
        if (sha(cur) !== expect) return { ok: false, error: 'version-mismatch:' + rel };
      }
      write.push(rel);
    }
    const remove = manifest.remove.map(safeRel);

    return {
      ok: true,
      plan: {
        version: manifest.to || null,
        stagingDir,
        targetDir,
        write,
        remove,
        keep: PROTECTED.slice(),
        createdAt: new Date().toISOString(),
      },
    };
  } catch (e) {
    return { ok: false, error: (e && e.message) || 'patch-plan-failed' };
  }
}

module.exports = {
  PROTECTED, isProtected, readZipEntries, extractEntry,
  extractTo, buildPlan, buildPatchPlan, applyBlockPatch,
};
