'use strict';

/**
 * 房间创建/邀请用的纯逻辑。
 *
 * 房间号不是安全凭证，但用户通常不会再改：自动生成时避开 0/O、1/I 这类
 * 念给朋友听容易抄错的字符。口令单独生成，复制普通邀请时不带口令。
 */

const crypto = require('crypto');
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function pickChars(count, randomBytes) {
  const out = [];
  while (out.length < count) {
    // 拒绝 224..255，避免直接取模把前 32 个字符做得更常见。
    for (const b of randomBytes(Math.max(8, count))) {
      if (b >= 224) continue;
      out.push(ALPHABET[b % ALPHABET.length]);
      if (out.length === count) break;
    }
  }
  return out.join('');
}

/** @returns {{roomId:string, pass:string}} 例：K7M-3Q9 / 8 位无歧义口令 */
function generateRoomCredentials(randomBytes = crypto.randomBytes) {
  const code = pickChars(6, randomBytes);
  return { roomId: `${code.slice(0, 3)}-${code.slice(3)}`, pass: pickChars(8, randomBytes) };
}

/** 监听范围只暴露两个稳定选项；family LAN 与 EasyTier 都走全部网卡。 */
function listenHost(mode) {
  return mode === 'loopback' ? '127.0.0.1' : '0.0.0.0';
}

/** 邀请文本：地址和房间号可公开转给朋友，口令由调用方决定是否另附。 */
function inviteText({ host, port, roomId, pass, includePass = false }) {
  const h = String(host || '').trim();
  const p = Number(port);
  const room = String(roomId || '').trim();
  if (!h || !room || !Number.isInteger(p) || p < 1 || p > 65535) return '';
  const lines = ['一起用 Aquamap 房间联机：', `服务器：${h}`, `端口：${p}`, `房间号：${room}`];
  if (includePass && pass) lines.push(`口令：${pass}`);
  return lines.join('\n');
}

module.exports = { ALPHABET, generateRoomCredentials, listenHost, inviteText };
