#!/usr/bin/env node
'use strict';

/**
 * 生成「目录版」的增量更新包（格式对齐 2.6.2→2.6.3 / 2.6.3→2.6.4）。
 *
 * 产物结构：
 *   manifest.json          { fromVersion, toVersion, generatedAt, files[], delete[] }
 *   resources/<相对路径>    只放有差异的文件（相对路径与安装目录一致）
 *   apply-update.ps1       从模板包复制（校验 sha256、备份、改名）
 *   应用增量更新.bat        从模板包复制
 *   使用说明.txt            按实际文件数/体积生成
 *
 * 用法：
 *   node tools/make-update-package.js --old=<旧目录> --new=<新目录> --out=<输出目录>
 *        [--from=2.6.4] [--to=2.6.5] [--template=<旧更新包目录>] [--zip]
 *
 * 不比较 `Aquamap_data`（用户数据）与 `_update-backup-*`（备份），
 * 也不把它们打进包 —— 增量更新绝不能碰用户存档。
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const SKIP_TOP = new Set(['aquamap_data']);
const SKIP_PREFIX = ['_update-backup'];

function arg(name, dflt) {
  const hit = process.argv.find((x) => x.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : dflt;
}
const has = (name) => process.argv.includes(`--${name}`);

function sha256File(p) {
  const h = crypto.createHash('sha256');
  const fd = fs.openSync(p, 'r');
  const buf = Buffer.alloc(1024 * 1024);
  try {
    let n;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) h.update(buf.subarray(0, n));
  } finally { fs.closeSync(fd); }
  return h.digest('hex');
}

/** 递归收集文件（相对路径用 / 分隔，排序稳定） */
function walk(root, out = [], rel = '') {
  let entries;
  try { entries = fs.readdirSync(path.join(root, rel), { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (!rel && SKIP_TOP.has(e.name.toLowerCase())) continue;          // 用户数据
    if (SKIP_PREFIX.some((p) => e.name.startsWith(p))) continue;        // 旧备份
    if (e.isDirectory()) walk(root, out, r);
    else if (e.isFile()) out.push(r);
  }
  return out;
}

function main() {
  const oldDir = arg('old');
  const newDir = arg('new');
  const outDir = arg('out');
  const from = arg('from');
  const to = arg('to');
  const template = arg('template');
  if (!oldDir || !newDir || !outDir || !from || !to) {
    console.error('用法: node tools/make-update-package.js --old= --new= --out= --from= --to= [--template=] [--zip]');
    process.exit(2);
  }
  for (const [k, d] of [['old', oldDir], ['new', newDir]]) {
    if (!fs.existsSync(d)) { console.error(`目录不存在（${k}）：${d}`); process.exit(2); }
  }

  const newFiles = walk(newDir).sort();
  const oldSet = new Set(walk(oldDir));
  console.log(`旧版 ${oldSet.size} 个文件，新版 ${newFiles.length} 个文件`);

  if (fs.existsSync(outDir)) {
    console.log('输出目录已存在，先清空');
    fs.rmSync(outDir, { recursive: true, force: true });
  }
  fs.mkdirSync(outDir, { recursive: true });

  const files = [];
  let bytes = 0;
  for (const rel of newFiles) {
    const src = path.join(newDir, rel);
    const dst = path.join(outDir, rel);
    const newSha = sha256File(src);
    const oldPath = path.join(oldDir, rel);
    const oldSha = oldSet.has(rel) ? sha256File(oldPath) : null;
    if (oldSha === newSha) continue;                     // 没变
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
    const size = fs.statSync(src).size;
    bytes += size;
    files.push({
      path: rel,
      action: 'replace',
      oldSha256: oldSha,          // 新增文件是 null
      newSha256: newSha,
      newSize: size,
    });
  }

  const deleteList = [];
  for (const rel of [...oldSet].sort()) {
    if (newFiles.includes(rel)) continue;
    deleteList.push({ path: rel, oldSha256: sha256File(path.join(oldDir, rel)) });
  }

  const pad = (n) => String(n).padStart(2, '0');
  const d = new Date();
  const generatedAt = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;

  const manifest = { fromVersion: from, toVersion: to, generatedAt, files, delete: deleteList };
  fs.writeFileSync(path.join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');

  // 模板里的两个执行入口照抄（它们是通用的，只认 manifest）
  const copies = ['apply-update.ps1', '应用增量更新.bat'];
  for (const n of copies) {
    const src = template ? path.join(template, n) : null;
    if (src && fs.existsSync(src)) fs.copyFileSync(src, path.join(outDir, n));
    else console.warn(`⚠ 模板里没找到 ${n}，记得手动补`);
  }

  const mb = (bytes / 1048576).toFixed(1);
  const note = [
    `淼图 Aqua Map ${from} -> ${to} 增量更新包`,
    '',
    '使用方法：',
    `1. 关闭 ${from} 软件。`,
    `2. 把 ${from} 文件夹拖到「应用增量更新.bat」上，或双击后输入路径。`,
    '3. 更新完成后重新打开软件。',
    '',
    '说明：',
    '- 只替换有差异的文件，不会覆盖 Aquamap_data 用户数据。',
    '- 被替换的文件会备份到 Aquamap_data\\_update-backup-*。',
    `- 更新成功后会把文件夹名里的 ${from} 改成 ${to}（仅当目标文件夹名包含旧版本号）。`,
    `- 本包共 ${files.length} 个变更文件${deleteList.length ? `、${deleteList.length} 个删除` : ''}，约 ${mb} MB。`,
    '',
  ].join('\r\n');
  fs.writeFileSync(path.join(outDir, '使用说明.txt'), '\ufeff' + note, 'utf8');

  console.log(`\n变更 ${files.length} 个文件（${mb} MB），删除 ${deleteList.length} 个`);
  console.log(`输出：${outDir}`);

  if (has('zip')) {
    const zipPath = `${outDir}.zip`;
    if (fs.existsSync(zipPath)) fs.rmSync(zipPath, { force: true });
    const { execFileSync } = require('child_process');
    // Compress-Archive 对大文件慢且吃内存，用 .NET 的 ZipFile 走一遍
    execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command',
      `Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::CreateFromDirectory('${outDir.replace(/'/g, "''")}', '${zipPath.replace(/'/g, "''")}', [System.IO.Compression.CompressionLevel]::Optimal, $false)`,
    ], { stdio: 'inherit' });
    console.log(`压缩包：${zipPath}（${(fs.statSync(zipPath).size / 1048576).toFixed(1)} MB）`);
  }
}

main();
