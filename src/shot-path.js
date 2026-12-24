'use strict';

/**
 * 「通过截图识别截图目录」的文本解析（用户 2026-12-17）。
 *
 * 游戏里按截图键后会弹出一行保存地址，形如：
 *   C:\Users\xxx\Documents\Escape from Tarkov\Screenshots\2026-12-17[12.34]-abc.png
 * 要填进设置「截图目录」的是目录，所以取到 `...\Escape from Tarkov\Screenshots` 为止
 * （后面的文件名不要）。
 *
 * OCR 会出各种错：反斜杠认成 / 或 |、空格多/少、全角冒号、换行把长路径折断、大小写乱、
 * 「Escape from Tarkov」的空格被吃掉。这里只认「盘符 + … + Escape from Tarkov + Screenshots」
 * 这个骨架，其余尽量宽容地清洗。纯函数，便于单测（test/shot-path.test.js）。
 */

const SEP_RE = /[\\/|]/;

/** 已知的固定目录名统一成 Windows 上的标准写法（大小写 / 空格被 OCR 弄乱时） */
function canonSegment(seg) {
  const s = String(seg || '').trim().replace(/^["'“”‘’]+|["'“”‘’]+$/g, '');
  if (!s) return '';
  const compact = s.replace(/\s+/g, '').toLowerCase();
  if (compact === 'escapefromtarkov') return 'Escape from Tarkov';
  if (/^screenshots?$/.test(compact)) return 'Screenshots';
  if (compact === 'users') return 'Users';
  if (compact === 'documents') return 'Documents';
  return s.replace(/\s+/g, ' ');
}

/**
 * 从 OCR 文本里抠出截图目录。
 * @param {string} text OCR 识别出的多行文本
 * @returns {string|null} 例如 `C:\Users\me\Documents\Escape from Tarkov\Screenshots`；认不出返回 null
 */
function extractScreenshotDir(text) {
  if (!text) return null;
  // 预处理：去零宽字符、长路径被换行折断就把行拼回去、全角冒号/斜杠归一
  const s = String(text)
    .replace(/[\u200b-\u200d\ufeff]/g, '')
    .replace(/\r?\n/g, '')
    .replace(/：/g, ':')
    .replace(/／/g, '/')
    .replace(/＼/g, '\\');

  // 1) 找 "Escape from Tarkov"（允许中间空格被 OCR 吃掉或多出）
  let eftStart = -1;
  let eftEnd = -1;
  const mEft = /escape\s*from\s*tarkov/i.exec(s);
  if (mEft) {
    eftStart = mEft.index;
    eftEnd = mEft.index + mEft[0].length;
  } else {
    const i = s.toLowerCase().indexOf('escapefromtarkov');
    if (i >= 0) { eftStart = i; eftEnd = i + 'escapefromtarkov'.length; }
  }
  if (eftStart < 0) return null;

  // 2) 后面必须有 Screenshots（允许 "Screen shots" / "Screenshot"）
  const rest = s.slice(eftEnd);
  if (!/screen\s*shots?/i.test(rest)) return null;

  // 3) 盘符：取「Escape from Tarkov」之前最后一个 `X:`（OCR 把冒号认成分号也认）
  const prefix = s.slice(0, eftStart);
  let drive = null;
  let afterDrive = '';
  const drives = [...prefix.matchAll(/([A-Za-z])\s*[:;]\s*/g)];
  if (drives.length) {
    const d = drives[drives.length - 1];
    drive = d[1].toUpperCase();
    afterDrive = prefix.slice(d.index + d[0].length);
  } else {
    // 兜底：冒号丢了，但最开头还是 `C\...` 这种
    const m = /^\s*([A-Za-z])\s*[\\/|]/.exec(prefix);
    if (!m) return null;
    drive = m[1].toUpperCase();
    afterDrive = prefix.slice(m[0].length);
  }

  const segs = afterDrive.split(SEP_RE).map(canonSegment).filter(Boolean);
  const parts = [`${drive}:`, ...segs, 'Escape from Tarkov', 'Screenshots'];
  return parts.join('\\');
}

module.exports = { extractScreenshotDir };
