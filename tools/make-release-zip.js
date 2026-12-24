#!/usr/bin/env node
'use strict';

/**
 * 把 electron-builder 的 `dir` 产物打成可直接分发的 zip，并生成 `latest.json`（2026-12-01）。
 *
 * ## 为什么要有这个脚本
 *
 * 项目已停止发布 portable 单文件，改为**免安装目录版**：用户下载 zip、解压、双击 exe。
 * 但 electron-builder 的 `dir` 目标只产出一个文件夹，不能直接给人下载；而自动更新还需要
 * 一份"最新版本是什么、文件在哪、指纹是多少"的元信息。两件事合并在这个脚本里做：
 *
 *   1. `dist/win-unpacked/` → `AquaMap-<版本>-win-x64.zip`
 *   2. 同一目录写出 `latest.json`：版本号 / 下载地址 / 大小 / SHA256 / 更新说明
 *
 * ## 为什么不用 Compress-Archive 或第三方 zip 库
 *
 * - `Compress-Archive` 是 PowerShell 专有，CI 在 windows runner 上能用，但本地开发和
 *   其它平台就跑不了；而且它对中文文件名和目录权限的处理不透明。
 * - 引第三方 zip 库等于为"打个包"这件事加一条供应链依赖。
 * - Node 22 自带 `zlib.crc32` + `deflateRawSync`，写一个最小 zip 写入器只有一百多行，
 *   格式固定、可审计，也不会因为依赖升级而突然改变产物字节。
 *
 * 产出的 zip 对程序文件用 **deflate level 9** 压缩。早期误把 `.exe/.dll/.asar`
 * 也当成“已压缩格式”直接 store，结果 Paddle 的 950MB onedir 几乎原样进包，
 * 最终 zip 达到 1.24GB。实际上 PE 二进制、ASAR、JSON/JS 都有明显压缩空间；
 * 只有 webp/png/jpg/mp4/woff2 这类本身已压缩的素材才直接存储。
 *
 * ## 用法
 *
 *   node tools/make-release-zip.js                    # 读 package.json 版本，输出到 dist/
 *   node tools/make-release-zip.js --version 2.7.0    # 覆盖版本号（CI 手动发版时用）
 *   node tools/make-release-zip.js --base-url https://github.com/你/仓库/releases/download/v2.7.0
 *                                                     # 写进 latest.json 的下载地址前缀
 *   node tools/make-release-zip.js --notes "修复了…"   # 覆盖更新说明（默认取 CHANGELOG 该节）
 *
 * 退出码：0 成功；1 找不到产物或参数错误。
 */

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..');
const UNPACKED = path.join(ROOT, 'dist', 'win-unpacked');

/** 解析 `--key value` 形式的最小参数解析（项目里其它工具也这么写） */
function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next && !next.startsWith('--')) { out[key] = next; i++; } else { out[key] = true; }
  }
  return out;
}

/**
 * 把本地文件系统路径转换成 zip 内部的路径（一律用 `/`，不带前导斜杠）。
 *
 * Windows 上 `path.relative` 返回 `resources\app.asar`，zip 规范要求 `/`。
 */
function toZipPath(rel) {
  return rel.split(path.sep).join('/');
}

/**
 * 递归列出目录下所有文件，返回 `[{ abs, rel }]`。
 *
 * 不跟随符号链接（Electron 产物里偶见 `locales` 的符号链接，跟随会造成重复或环）。
 */
function walk(dir, base = dir, acc = []) {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const ent of entries) {
    const abs = path.join(dir, ent.name);
    if (ent.isSymbolicLink()) continue;
    if (ent.isDirectory()) walk(abs, base, acc);
    else if (ent.isFile()) acc.push({ abs, rel: toZipPath(path.relative(base, abs)) });
  }
  return acc;
}

/**
 * 写一个 zip 文件。
 *
 * 结构：每文件一个 Local File Header + 数据，最后中央目录 + End of Central Directory。
 * 字段严格按 PKZIP APPNOTE 2.0，不做 zip64（单文件 <100MB、总大小 <4GB 时不需要）。
 *
 * @param {Array<{abs:string, rel:string}>} files
 * @param {string} outFile
 * @param {{onProgress?:Function}} [opts]
 */
function writeZip(files, outFile, opts = {}) {
  const fd = fs.openSync(outFile, 'w');
  const central = [];
  let offset = 0;
  // DOS 时间/日期用固定值（1980-01-01 00:00），保证同样内容打出的 zip 字节可复现，
  // 便于"两次构建结果一致"的校验，也避免每次打包都因为时间戳变化而产出不同 SHA256。
  const dosTime = 0;
  const dosDate = (0 << 9) | (1 << 5) | 1;

  try {
    for (let i = 0; i < files.length; i++) {
      const { abs, rel } = files[i];
      const data = fs.readFileSync(abs);
      const nameBuf = Buffer.from(rel, 'utf8');
      // 只跳过确实已压缩的媒体/字体；EXE、DLL、ASAR、PAK 都要压。
      // 以前把它们列进 store 是 1.24GB 包的主要来源。
      const isPrecompressed = /\.(webp|png|jpg|jpeg|gif|mp4|woff2?|zip|7z|gz|br)$/i.test(rel);
      const useDeflate = !isPrecompressed && data.length > 1024;
      const body = useDeflate
        ? zlib.deflateRawSync(data, { level: zlib.constants.Z_BEST_COMPRESSION })
        : data;
      const method = useDeflate ? 8 : 0;
      const crc = zlib.crc32(data) >>> 0;

      const local = Buffer.alloc(30);
      local.writeUInt32LE(0x04034b50, 0);       // 签名
      local.writeUInt16LE(20, 4);               // 解压所需版本
      local.writeUInt16LE(0x0800, 6);           // 标志：文件名 UTF-8
      local.writeUInt16LE(method, 8);
      local.writeUInt16LE(dosTime, 10);
      local.writeUInt16LE(dosDate, 12);
      local.writeUInt32LE(crc, 14);
      local.writeUInt32LE(body.length, 18);     // 压缩后大小
      local.writeUInt32LE(data.length, 22);     // 原始大小
      local.writeUInt16LE(nameBuf.length, 26);
      local.writeUInt16LE(0, 28);               // extra 长度

      fs.writeSync(fd, local);
      fs.writeSync(fd, nameBuf);
      fs.writeSync(fd, body);

      central.push({ rel, nameBuf, method, crc, compSize: body.length, size: data.length, offset });
      offset += local.length + nameBuf.length + body.length;

      if (opts.onProgress) {
        try { opts.onProgress({ done: i + 1, total: files.length, rel }); } catch {}
      }
    }

    const cdStart = offset;
    for (const c of central) {
      const h = Buffer.alloc(46);
      h.writeUInt32LE(0x02014b50, 0);
      h.writeUInt16LE(20, 4);                   // 生成版本
      h.writeUInt16LE(20, 6);                   // 解压所需版本
      h.writeUInt16LE(0x0800, 8);
      h.writeUInt16LE(c.method, 10);
      h.writeUInt16LE(dosTime, 12);
      h.writeUInt16LE(dosDate, 14);
      h.writeUInt32LE(c.crc, 16);
      h.writeUInt32LE(c.compSize, 20);
      h.writeUInt32LE(c.size, 24);
      h.writeUInt16LE(c.nameBuf.length, 28);
      h.writeUInt16LE(0, 30);                   // extra
      h.writeUInt16LE(0, 32);                   // comment
      h.writeUInt16LE(0, 34);                   // 磁盘号
      h.writeUInt16LE(0, 36);                   // 内部属性
      h.writeUInt32LE(0x20, 38);                // 外部属性：归档位（普通文件）
      h.writeUInt32LE(c.offset, 42);
      fs.writeSync(fd, h);
      fs.writeSync(fd, c.nameBuf);
      offset += h.length + c.nameBuf.length;
    }

    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(0, 4);
    eocd.writeUInt16LE(0, 6);
    eocd.writeUInt16LE(central.length, 8);
    eocd.writeUInt16LE(central.length, 10);
    eocd.writeUInt32LE(offset - cdStart, 12);
    eocd.writeUInt32LE(cdStart, 16);
    eocd.writeUInt16LE(0, 20);
    fs.writeSync(fd, eocd);
  } finally {
    fs.closeSync(fd);
  }
}

/** 算文件 SHA256（流式，避免把 400MB 读进内存） */
function sha256File(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const s = fs.createReadStream(file);
    s.on('data', (c) => hash.update(c));
    s.on('end', () => resolve(hash.digest('hex')));
    s.on('error', reject);
  });
}

/**
 * 从 CHANGELOG 抽这一版的说明（找不到就返回空串）。
 *
 * 复用 tools/release-notes.js 的既有逻辑，避免两处格式判断不一致。
 */
function changelogFor(version) {
  try {
    const { execFileSync } = require('child_process');
    const out = execFileSync(process.execPath,
      [path.join(__dirname, 'release-notes.js'), '--version', version],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    return out.trim();
  } catch { return ''; }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const version = String(args.version || pkg.version);

  if (!fs.existsSync(UNPACKED)) {
    console.error(`找不到目录版产物：${UNPACKED}`);
    console.error('先运行 npm run dist:dir');
    process.exit(1);
  }

  const files = walk(UNPACKED).sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  if (!files.length) {
    console.error('产物目录是空的');
    process.exit(1);
  }

  // 两道前置检查。都出过真实的坑：
  //   1) 以前手工打包时把一堆历史 zip 放在 dist/ 里，如果 UNPACKED 指错就会把整个 dist
  //      连同 800MB 的旧包一起打进去（这次实测 25602 个文件 / 1.2GB，正常应该 ~600MB）。
  //   2) 更新器是 extraResources 进来的。少了它，用户能查到更新、能下载、能在最后一秒失败 ——
  //      这种"末尾才炸"的体验最糟，所以宁可在这里拒绝打包。
  // 只查**顶层**的 zip：正常的产物里顶层是 exe/dll/asar，不会有 zip。
  // （不能查全部 —— `resources/paddle_ocr/_internal/base_library.zip` 是 Python 运行时的一部分，
  //   它是必须打进去的，误判会导致永远打不了包。）
  const stray = files.filter((f) => /^[^/]+\.zip$/i.test(f.rel));
  if (stray.length) {
    console.error(`产物顶层有 ${stray.length} 个 zip（dist 里堆了旧包？打包源指错了？）：`
      + stray.slice(0, 3).map((f) => f.rel).join(', '));
    process.exit(1);
  }
  const updater = path.join(UNPACKED, 'resources', 'updater', 'aquamap-updater.exe');
  if (!fs.existsSync(updater)) {
    console.error(`产物里缺少更新器：${path.relative(ROOT, updater)}`);
    console.error('先运行 dotnet publish updater/updater.csproj -c Release -o updater/out 再 npm run dist');
    process.exit(1);
  }

  // OCR 运行时（2026-12-01 补）。
  //
  // 这道检查存在的理由：electron-builder 对**不存在的 extraResources 源目录是静默跳过**的
  // （appFileCopier 里只有一行 log.debug 'skipped copying'），所以缺 OCR 时 `npm run dist`
  // 照样成功退出，只产出一个没有 resources/paddle_ocr 的目录。
  // 那种 zip 一旦发出去、被用户自动更新上去，识图功能就悄悄没了 —— 现场只会表现为
  // "日志里写着 OCR 不可用"，没人会想到是打包漏了。宁可在打包这一步硬失败。
  const ocrExe = path.join(UNPACKED, 'resources', 'paddle_ocr', 'paddle_ocr.exe');
  if (!fs.existsSync(ocrExe)) {
    console.error(`产物里缺少 OCR 运行时：${path.relative(ROOT, ocrExe)}`);
    console.error('目录版 zip 必须带 OCR，否则用户更新后会丢掉日志识图功能。');
    console.error('CI 里由 "Build OCR runtime (PyInstaller)" 这一步产出；');
    console.error('本地打包前先跑一次 pyinstaller ocr-helper/paddle_ocr.spec --noconfirm');
    process.exit(1);
  }

  const zipName = `AquaMap-${version}-win-x64.zip`;
  const zipPath = path.join(ROOT, 'dist', zipName);
  try { fs.rmSync(zipPath, { force: true }); } catch {}

  console.log(`打包 ${files.length} 个文件 → ${zipName}`);
  let lastTick = 0;
  writeZip(files, zipPath, {
    onProgress: ({ done, total }) => {
      const now = Date.now();
      if (now - lastTick < 500) return;
      lastTick = now;
      process.stdout.write(`  ${done}/${total} (${Math.round((done / total) * 100)}%)\r`);
    },
  });
  process.stdout.write('\n');

  const stat = fs.statSync(zipPath);
  const sha256 = await sha256File(zipPath);
  console.log(`完成：${(stat.size / 1048576).toFixed(1)}MB  sha256=${sha256}`);

  // latest.json：自动更新只读这个文件，不解析 Release 正文，也不依赖 GitHub API 的限流规则
  const baseUrl = String(args['base-url'] || '').replace(/\/+$/, '');
  const notes = typeof args.notes === 'string' && args.notes
    ? args.notes
    : changelogFor(version);
  const meta = {
    version,
    file: zipName,
    size: stat.size,
    sha256,
    // 没给 base-url 时写相对名，CI 会用实际 Release 地址补上
    url: baseUrl ? `${baseUrl}/${zipName}` : zipName,
    notes: notes.slice(0, 8000),
    builtAt: new Date().toISOString(),
  };
  const metaPath = path.join(ROOT, 'dist', 'latest.json');
  fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2) + '\n');
  console.log(`版本信息：${path.relative(ROOT, metaPath)}`);

  // 给 CI 用的输出（GitHub Actions 里写 $GITHUB_OUTPUT）
  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(process.env.GITHUB_OUTPUT,
      `zip=${zipName}\nsha256=${sha256}\nsize=${stat.size}\n`);
  }
}

if (require.main === module) {
  main().catch((e) => {
    console.error('打包失败：' + ((e && e.stack) || e));
    process.exit(1);
  });
}

module.exports = { writeZip, walk, sha256File, toZipPath };
