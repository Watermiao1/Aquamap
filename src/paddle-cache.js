'use strict';

/**
 * PaddleOCR 模型缓存目录。
 *
 * 为什么不能再用默认的 `~/.paddlex`：
 *   Paddle Inference 的 C++ `Config` 在 Windows 上打不开非 ASCII 路径。
 *   用户名是中文（`C:\Users\老实人`）时，Python 能看见模型文件，C++ 读到的却是空
 *   JSON，最后报 `json.exception.parse_error.101 ... empty input`。
 *   所以缓存必须放在纯 ASCII、且不在用户目录下的位置。
 *
 * 首选 `%ProgramData%\AquaMap\paddlex`（`C:\ProgramData` 默认允许 Users 创建子目录）；
 * 如果 ProgramData 本身被装到非 ASCII 路径，退到 `C:\AquaMapCache\paddlex`。
 * 这里只负责算路径和建目录，模型迁移在 `ocr-helper/paddle_ocr.py` 里做（源码/打包 exe
 * 都能生效）。
 */

const fs = require('fs');
const path = require('path');

/** Windows 路径是否全 ASCII。Paddle 的 C++ 文件读取只认这个。 */
function isAsciiPath(p) {
  return typeof p === 'string' && p.length > 0 && /^[\x00-\x7F]+$/.test(p);
}

/** 是否落在 C:\Users\...（含 Public）。用户明确要求 OCR 不碰 C 盘用户目录。 */
function isUnderWindowsUsers(p) {
  if (!p) return false;
  const abs = path.win32.resolve(String(p));
  const root = path.win32.parse(abs).root || 'C:\\';
  const users = path.win32.join(root, 'Users').toLowerCase();
  const low = abs.toLowerCase();
  return low === users || low.startsWith(users + '\\');
}

/** 计算纯 ASCII 缓存目录（不创建目录，方便单测）。 */
function resolvePaddleCacheDir(env = process.env) {
  const programData = env.ProgramData || env.PROGRAMDATA || 'C:\\ProgramData';
  const candidates = [
    path.win32.join(programData, 'AquaMap', 'paddlex'),
    'C:\\AquaMapCache\\paddlex',
  ];
  return candidates.find((dir) => isAsciiPath(dir) && !isUnderWindowsUsers(dir))
    || 'C:\\AquaMapCache\\paddlex';
}

/** 建目录并确认可写；失败返回 false（调用方要明确报错，别让 Paddle 去猜）。 */
function ensurePaddleCacheDir(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.accessSync(dir, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/** 给主进程用：算路径 + 建目录，返回空串表示没有可写的 ASCII 目录。 */
function pickPaddleCacheDir(env = process.env) {
  const dir = resolvePaddleCacheDir(env);
  return ensurePaddleCacheDir(dir) ? dir : '';
}

module.exports = {
  isAsciiPath,
  isUnderWindowsUsers,
  resolvePaddleCacheDir,
  ensurePaddleCacheDir,
  pickPaddleCacheDir,
};

/**
 * 一份模型目录是否完整。
 *
 * PaddleX 只看目录在不在 —— 上次下载到一半的"半截缓存"它也会当好的用，
 * 然后在 C++ 层报 `json.exception.parse_error.101 ... empty input`。
 * 所以这里自己验：`inference.json` 至少 1KB、`inference.pdiparams` 至少 1MB。
 */
function modelDirOk(dir) {
  try {
    const j = fs.statSync(path.join(dir, 'inference.json'));
    const p = fs.statSync(path.join(dir, 'inference.pdiparams'));
    return j.size > 1024 && p.size > 1024 * 1024;
  } catch {
    return false;
  }
}

const PADDLE_MODEL_NAMES = ['PP-OCRv5_mobile_det', 'PP-OCRv5_mobile_rec'];

/**
 * 递归复制目录 —— **故意不用 `fs.cpSync`**。
 *
 * 2026-11-21 实测：`fs.cpSync(src, dst, { recursive: true })` 复制这 21MB 模型时，
 * Node 进程会直接消失（退出码 127，try/catch 都接不到）。这要是发生在主进程里，
 * 用户第一次启动就是整个软件闪退。逐文件 `copyFileSync` 稳定，还能精确报出是哪个文件失败。
 */
function copyDirSync(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, ent.name);
    const d = path.join(dst, ent.name);
    if (ent.isDirectory()) copyDirSync(s, d);
    else if (ent.isFile()) fs.copyFileSync(s, d);
  }
}

/**
 * 把**内置**模型铺到缓存目录里，只在缓存缺失/不完整时动手。
 *
 * 用户 2026-11-21 报「OCR 识物一直在加载」：助手不自带模型，缓存空的时候会去
 * `paddle-model-ecology.bj.bcebos.com` 下载；没外网/被防火墙拦的机器上这一步会**干等**，
 * 于是 60 秒超时、报一句笼统的「模型加载超时/失败」、2 分钟后再来一遍。
 * 现在模型随包发布（21MB），启动前先铺好，正常情况下一次网络请求都不会发生。
 *
 * @param {string} cacheDir 缓存根目录（`%ProgramData%\AquaMap\paddlex`）
 * @param {string} srcRoot  内置模型根目录（打包版 `resources/paddle_ocr_models`）
 * @param {{log?:(s:string)=>void}} [opts]
 * @returns {{copied:string[], skipped:string[], failed:string[]}}
 */
function seedPaddleModels(cacheDir, srcRoot, opts = {}) {
  const log = typeof opts.log === 'function' ? opts.log : () => {};
  const copied = [], skipped = [], failed = [];
  if (!cacheDir || !srcRoot) return { copied, skipped, failed };
  for (const name of PADDLE_MODEL_NAMES) {
    const dst = path.join(cacheDir, 'official_models', name);
    if (modelDirOk(dst)) { skipped.push(name); continue; }        // 已有好缓存：别覆盖
    const src = path.join(srcRoot, name);
    if (!modelDirOk(src)) { failed.push(name); continue; }        // 包里没带（老安装包）
    try {
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      // 半截缓存先清掉：留着会被 PaddleX 复用，等于白铺
      fs.rmSync(dst, { recursive: true, force: true });
      copyDirSync(src, dst);
      copied.push(name);
    } catch (e) {
      failed.push(name);
      log(`[查价] 复制 OCR 模型失败（${name}）：${(e && e.message) || e}`);
    }
  }
  if (copied.length) log(`[查价] OCR 模型已从内置目录复制到缓存：${copied.length} 个（${cacheDir}）`);
  return { copied, skipped, failed };
}

module.exports.modelDirOk = modelDirOk;
module.exports.seedPaddleModels = seedPaddleModels;
module.exports.PADDLE_MODEL_NAMES = PADDLE_MODEL_NAMES;
module.exports.copyDirSync = copyDirSync;
