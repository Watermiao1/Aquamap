'use strict';

/**
 * 自动更新：检查 / 下载 / 校验（2026-12-01）。
 *
 * ## 为什么不用 electron-updater
 *
 * 本项目只发**免安装目录版**（zip 解压即用），既不是 nsis 安装包、也不是 squirrel。
 * electron-updater 的"下载完自动替换、重启即新版"依赖它自己的安装器/替换脚本，
 * 对目录版没有对应路径；而且它会往应用目录写 `latest.yml`，等于给发布流程加一份
 * 必须和 Release 严格同步的额外资产。这里改为直连 GitHub Release 的公开 API，
 * 依赖面更小，也便于单独单测。
 *
 * ## 这套东西做哪几步
 *
 *   1. `checkLatest()`   取最新 Release，比较版本，挑出本平台的 zip 资产
 *   2. `downloadAsset()` 下载到 `<目标目录>`，边下边算 SHA256，**不落半成品**
 *   3. `verifyFile()`    对已下载文件复算 SHA256 并与期望值比对
 *
 * 替换文件的那一步**不在这里** —— 正在运行的 exe 删不掉自己也覆盖不了自己
 * （实测：改名 OK、放新文件 OK、删旧文件 EPERM），必须交给外部进程在退出后做，
 * 见 `src/update-apply.js` 与 `launcher/Program.cs`。
 *
 * ## 边界
 *
 * - 只读 GitHub 公开接口，不带任何用户标识；不采集、不上传。
 * - 只处理 https，且只接受 github.com / api.github.com / objects.githubusercontent.com 的重定向目标。
 * - 任何错误都以 `{ ok: false, error }` 返回，不抛异常给调用方 —— 更新检查失败绝不能影响启动。
 */

const fs = require('fs');
const path = require('path');
const https = require('https');
const crypto = require('crypto');
const { URL } = require('url');

// 更新源。全项目只有这一处写死仓库地址（main.js 的 UPDATE_PAGE 从这里的
// RELEASES_PAGE 取，不另写一份，避免两处不一致）。
//
// 2026-12-01：已从原项目 `NepPure/tarkov-offline-map` 切到用户自己的
// `haipengw18/Aquamap`。原项目是二次开发的上游，用户没有写权限、发不了 Release，
// 所以更新只能指向自己的仓库。
//
// 允许用环境变量覆盖：打包时 `AQUAMAP_UPDATE_REPO=user/repo npm run dist` 就能改，
// 免得每次换仓库都要动源码（也方便以后做灰度/测试通道）。
const REPO_OVERRIDE = String(process.env.AQUAMAP_UPDATE_REPO || '').trim();
const DEFAULT_REPO = 'haipengw18/Aquamap';
const [OWNER, REPO] = (() => {
  const m = /^([\w.-]+)\/([\w.-]+)$/.exec(REPO_OVERRIDE);
  return m ? [m[1], m[2]] : DEFAULT_REPO.split('/');
})();
const API_LATEST = `https://api.github.com/repos/${OWNER}/${REPO}/releases/latest`;
const RELEASES_PAGE = `https://github.com/${OWNER}/${REPO}/releases`;
const USER_AGENT = 'AquaMap-UpdateCheck';

/** 允许的重定向/请求主机（github 的下载会 302 到 objects.githubusercontent.com） */
const ALLOWED_HOSTS = new Set([
  'api.github.com',
  'github.com',
  'objects.githubusercontent.com',
  'codeload.github.com',
]);

/**
 * 解析语义化版本，容忍常见的版本噪声。
 *
 * 版本号在本项目里出现过这些形态：`2.6.7`、`v2.6.7`、`2.6.6测试版`、`2.6.7-beta.1`。
 * 直接字符串比较会得到 `2.6.10 < 2.6.9` 这种错误结论，所以必须逐段比数字。
 *
 * @param {string} raw
 * @returns {{major:number,minor:number,patch:number,pre:string[],isPre:boolean}|null}
 */
function parseVersion(raw) {
  const s = String(raw == null ? '' : raw).trim().replace(/^v/i, '');
  if (!s) return null;
  // 主段：数字.数字.数字（缺位补 0）；其后允许任意分隔符接预发布/构建信息
  const m = s.match(/^(\d+)(?:\.(\d+))?(?:\.(\d+))?(.*)$/);
  if (!m) return null;
  const major = Number(m[1]);
  const minor = Number(m[2] || 0);
  const patch = Number(m[3] || 0);
  if (![major, minor, patch].every(Number.isFinite)) return null;
  // 预发布标识：`-beta.1` 这种按 semver 处理；`测试版` 这类中文后缀整体当作预发布，
  // 否则 `2.6.6测试版` 会被认为等于甚至高于 `2.6.6`（2.6.6 正式版才是最终形态）。
  const rest = (m[4] || '').trim();
  const pre = rest
    ? rest.replace(/^[-+.\s]+/, '').split(/[.\-+]/).filter(Boolean)
    : [];
  return { major, minor, patch, pre, isPre: pre.length > 0 };
}

/**
 * 语义化版本比较（返回 >0 表示 a 更新）。
 *
 * 预发布版本低于同号正式版：`2.6.6-beta` < `2.6.6`。
 * 预发布之间按段比较，数字段按数字比，其它按字符串比（semver 的简化实现）。
 *
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
function compareVersions(a, b) {
  const va = parseVersion(a);
  const vb = parseVersion(b);
  if (!va && !vb) return 0;
  if (!va) return -1;
  if (!vb) return 1;
  for (const k of ['major', 'minor', 'patch']) {
    if (va[k] !== vb[k]) return va[k] > vb[k] ? 1 : -1;
  }
  if (va.isPre !== vb.isPre) return va.isPre ? -1 : 1;   // 有预发布标识的更低
  if (!va.isPre) return 0;
  const n = Math.max(va.pre.length, vb.pre.length);
  for (let i = 0; i < n; i++) {
    const x = va.pre[i];
    const y = vb.pre[i];
    if (x === undefined) return -1;   // 段少的一方更低（2.6.6-beta < 2.6.6-beta.1）
    if (y === undefined) return 1;
    const nx = /^\d+$/.test(x);
    const ny = /^\d+$/.test(y);
    if (nx && ny) {
      const d = Number(x) - Number(y);
      if (d) return d > 0 ? 1 : -1;
    } else if (nx !== ny) {
      // semver：数字标识的优先级**低于**字母标识（1.0.0-1 < 1.0.0-alpha）
      return nx ? -1 : 1;
    } else if (x !== y) {
      return x > y ? 1 : -1;
    }
  }
  return 0;
}

/**
 * 从 Release 资产里挑出目录版 zip。
 *
 * 发布资产名由 CI 生成，形如 `tarkov-offline-map-2.6.7-win-x64.zip`；
 * 但历史上手工上传过中文名（`2.6.7测试版.zip`、`无糖红茶.zip`），所以匹配要宽容：
 *   - 必须是 `.zip`（排除 `.exe`、`.yml`、`SHA256SUMS.txt`）
 *   - 优先含 `win` 与 `x64`；没有的话退而求其次取任意 zip
 *   - 完全匹配不到就返回 null，由调用方退回“打开 Release 页”
 *
 * @param {Array<{name:string,size:number,browser_download_url:string}>} assets
 * @returns {object|null}
 */
function pickWindowsAsset(assets) {
  const list = (Array.isArray(assets) ? assets : [])
    .filter((a) => a && typeof a.name === 'string' && /\.zip$/i.test(a.name));
  if (!list.length) return null;
  const score = (name) => {
    const n = name.toLowerCase();
    let s = 0;
    if (/win/.test(n)) s += 4;
    if (/x64|amd64/.test(n)) s += 2;
    if (/portable/.test(n)) s -= 1;      // 已停止发布 portable，万一还在也不优先
    if (/server/.test(n)) s -= 8;        // 服务端是另一个程序，绝不能装进主程序目录
    if (/src|source/.test(n)) s -= 8;
    return s;
  };
  list.sort((a, b) => score(b.name) - score(a.name));
  return score(list[0].name) > 0 ? list[0] : list[0];
}

/**
 * 从 RELEASES 正文里提取 SHA256（CI 生成的 SHA256SUMS.txt 会被贴进正文或单独上传）。
 *
 * 支持的写法（大小写不敏感、hex 长度必须 64）：
 *   <64hex>  tarkov-offline-map-2.6.7-win-x64.zip
 *   tarkov-offline-map-2.6.7-win-x64.zip: <64hex>
 *
 * @param {string} body
 * @param {string} assetName
 * @returns {string|null} 小写 hex
 */
function findSha256(body, assetName) {
  const text = String(body || '');
  const target = String(assetName || '');
  const lines = text.split(/\r?\n/);
  for (const line of lines) {
    const hex = line.match(/\b([0-9a-f]{64})\b/i);
    if (!hex) continue;
    // 行里点名了资产就只认这一行；没点名则视为通用摘要
    if (!target || line.includes(target) || !/\.\w{2,5}\b/.test(line)) {
      return hex[1].toLowerCase();
    }
  }
  return null;
}

/**
 * 把 GitHub Release JSON 归一化成内部结构。纯函数，便于单测。
 *
 * @param {object} release
 * @param {string} currentVersion
 * @param {{allowPrerelease?:boolean}} [opts]
 * @returns {{ok:boolean, error?:string, latest?:string, current?:string,
 *            hasUpdate?:boolean, asset?:object|null, sha256?:string|null,
 *            notes?:string, pageUrl?:string, publishedAt?:string}}
 */
function normalizeRelease(release, currentVersion, opts) {
  const allowPre = !!(opts && opts.allowPrerelease);
  if (!release || typeof release !== 'object') return { ok: false, error: 'empty-release' };
  const tag = String(release.tag_name || release.name || '').trim();
  const latest = tag.replace(/^v/i, '');
  if (!latest) return { ok: false, error: 'no-version' };
  const current = String(currentVersion || '').replace(/^v/i, '');

  const vLatest = parseVersion(latest);
  if (!vLatest) return { ok: false, error: 'bad-version' };
  // 用户不接收预发布版本：本程序自己发的“测试版”不该推给普通用户
  if (vLatest.isPre && !allowPre) {
    return { ok: true, latest, current, hasUpdate: false, asset: null, sha256: null,
      notes: String(release.body || ''), pageUrl: release.html_url || RELEASES_PAGE,
      publishedAt: release.published_at || '', skipped: 'prerelease' };
  }

  const asset = pickWindowsAsset(release.assets);
  return {
    ok: true,
    latest,
    current,
    hasUpdate: compareVersions(latest, current) > 0,
    asset: asset || null,
    // CI 以后会单独上传 latest.json；拿不到就从正文里找
    sha256: findSha256(release.body, asset && asset.name),
    notes: String(release.body || ''),
    pageUrl: release.html_url || RELEASES_PAGE,
    publishedAt: release.published_at || '',
  };
}

/**
 * 发起一个 https 请求，跟随有限次重定向，且只允许白名单主机。
 *
 * @param {string} url
 * @param {{headers?:object, maxRedirects?:number, timeoutMs?:number}} [opts]
 * @returns {Promise<import('http').IncomingMessage>}
 */
function request(url, opts = {}) {
  const maxRedirects = opts.maxRedirects == null ? 5 : opts.maxRedirects;
  const timeoutMs = opts.timeoutMs == null ? 15000 : opts.timeoutMs;
  return new Promise((resolve, reject) => {
    let hops = 0;
    const go = (target) => {
      let u;
      try { u = new URL(target); } catch { return reject(new Error('bad-url')); }
      if (u.protocol !== 'https:') return reject(new Error('not-https'));
      if (!ALLOWED_HOSTS.has(u.hostname)) return reject(new Error('host-not-allowed:' + u.hostname));
      const req = https.request({
        method: 'GET',
        hostname: u.hostname,
        path: u.pathname + u.search,
        headers: {
          'User-Agent': USER_AGENT,
          Accept: 'application/vnd.github+json, application/octet-stream',
          ...(opts.headers || {}),
        },
      }, (res) => {
        const code = res.statusCode || 0;
        if (code >= 300 && code < 400 && res.headers.location) {
          res.resume();
          hops += 1;
          if (hops > maxRedirects) return reject(new Error('too-many-redirects'));
          return go(new URL(res.headers.location, u).toString());
        }
        resolve(res);
      });
      req.on('error', reject);
      req.setTimeout(timeoutMs, () => req.destroy(new Error('timeout')));
      req.end();
    };
    go(url);
  });
}

/** 读一个小 JSON 响应（Release 元信息），带上限防止被塞爆内存 */
function readJson(res, limitBytes = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    res.on('data', (c) => {
      size += c.length;
      if (size > limitBytes) { res.destroy(); reject(new Error('response-too-large')); return; }
      chunks.push(c);
    });
    res.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch (e) { reject(new Error('bad-json')); }
    });
    res.on('error', reject);
  });
}

/**
 * 查最新版本。
 *
 * 网络错误一律转成 `{ok:false, error}`：调用方据此静默跳过，不打扰用户。
 *
 * @param {{currentVersion:string, allowPrerelease?:boolean, timeoutMs?:number, apiUrl?:string}} opts
 */
async function checkLatest(opts = {}) {
  try {
    const res = await request(opts.apiUrl || API_LATEST, { timeoutMs: opts.timeoutMs || 15000 });
    if (res.statusCode === 404) { res.resume(); return { ok: false, error: 'no-release' }; }
    if (res.statusCode !== 200) {
      res.resume();
      return { ok: false, error: 'http-' + res.statusCode };
    }
    const json = await readJson(res);
    return normalizeRelease(json, opts.currentVersion, opts);
  } catch (e) {
    return { ok: false, error: (e && e.message) || 'network' };
  }
}

/**
 * 下载到一个 `.part` 临时文件，边下边算 SHA256，校验通过才改名成正式文件名。
 *
 * **为什么必须先落 .part**：断点没断好、或者杀软中途拦截，留下的半截 zip 会被
 * 下次启动当成"已下载好"直接拿去替换 —— 那就是把软件替换成坏文件。
 *
 * @param {string} url
 * @param {string} dest 最终文件路径
 * @param {{expectedSha256?:string|null, onProgress?:Function, timeoutMs?:number}} [opts]
 * @returns {Promise<{ok:boolean, error?:string, path?:string, sha256?:string, size?:number}>}
 */
async function downloadAsset(url, dest, opts = {}) {
  const part = dest + '.part';
  const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : null;
  try { fs.mkdirSync(path.dirname(dest), { recursive: true }); } catch {}
  try { fs.rmSync(part, { force: true }); } catch {}
  let fh = null;
  try {
    const res = await request(url, { timeoutMs: opts.timeoutMs || 30000 });
    if (res.statusCode !== 200) {
      res.resume();
      return { ok: false, error: 'http-' + res.statusCode };
    }
    const total = Number(res.headers['content-length']) || 0;
    const hash = crypto.createHash('sha256');
    fh = fs.openSync(part, 'w');
    let got = 0;
    await new Promise((resolve, reject) => {
      res.on('data', (chunk) => {
        got += chunk.length;
        if (total && got > total * 1.05 + 1024) {       // 服务端骗人时及时止损
          res.destroy();
          reject(new Error('size-mismatch'));
          return;
        }
        hash.update(chunk);
        try { fs.writeSync(fh, chunk); } catch (e) { res.destroy(); reject(e); return; }
        if (onProgress) {
          try { onProgress({ got, total }); } catch {}
        }
      });
      res.on('end', resolve);
      res.on('error', reject);
    });
    fs.closeSync(fh);
    fh = null;
    const sha256 = hash.digest('hex');
    const expected = (opts.expectedSha256 || '').toLowerCase();
    if (expected && sha256 !== expected) {
      try { fs.rmSync(part, { force: true }); } catch {}
      return { ok: false, error: 'sha256-mismatch', sha256 };
    }
    fs.renameSync(part, dest);
    return { ok: true, path: dest, sha256, size: got };
  } catch (e) {
    if (fh !== null) { try { fs.closeSync(fh); } catch {} }
    try { fs.rmSync(part, { force: true }); } catch {}
    return { ok: false, error: (e && e.message) || 'download-failed' };
  }
}

/**
 * 复算一个已存在文件的 SHA256（用于"上次下到一半就被关掉"的续用校验）。
 *
 * @param {string} file
 * @returns {string|null} 小写 hex；读不到返回 null
 */
function verifyFile(file) {
  try {
    const hash = crypto.createHash('sha256');
    hash.update(fs.readFileSync(file));
    return hash.digest('hex');
  } catch { return null; }
}

module.exports = {
  OWNER, REPO, API_LATEST, RELEASES_PAGE,
  parseVersion, compareVersions, pickWindowsAsset, findSha256,
  normalizeRelease, checkLatest, downloadAsset, verifyFile,
};
