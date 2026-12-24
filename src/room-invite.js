'use strict';

/**
 * 房间创建/邀请用的纯逻辑。
 *
 * 房间号不是安全凭证，但用户通常不会再改：自动生成时避开 0/O、1/I 这类
 * 念给朋友听容易抄错的字符。口令单独生成，复制普通邀请时不带口令。
 */

const crypto = require('crypto');
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const INVITE_PREFIX = 'AQUAMAP-ROOM:1:';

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

function inviteTarget({ host, port, roomId, pass, includePass = false }) {
  const h = String(host || '').trim();
  const p = Number(port);
  const room = String(roomId || '').trim();
  const secret = String(pass == null ? '' : pass);
  if (!h || /[\r\n\u0000]/.test(h) || !room || /[\r\n\u0000]/.test(room)
    || !Number.isInteger(p) || p < 1 || p > 65535) return null;
  if (secret.length > 256) return null;
  return { host: h, port: p, roomId: room, pass: includePass ? secret : '' };
}

/**
 * 邀请文本：人眼可读，同时带一个机器识别码。朋友不需要理解地址/端口/房间号，
 * 只把整段话粘回来即可；口令是否写进识别码由房主点击的复制按钮决定。
 */
function inviteText({ host, port, roomId, pass, includePass = false }) {
  const x = inviteTarget({ host, port, roomId, pass, includePass });
  if (!x) return '';
  const data = { v: 1, h: x.host, p: x.port, r: x.roomId };
  if (x.pass) data.w = x.pass;
  const token = Buffer.from(JSON.stringify(data), 'utf8').toString('base64url');
  const lines = ['【Aquamap 房间邀请】', `识别码：${INVITE_PREFIX}${token}`, `服务器：${x.host}`, `端口：${x.port}`, `房间号：${x.roomId}`];
  if (x.pass) lines.push(`口令：${x.pass}`);
  return lines.join('\n');
}

/** 从整段邀请、识别码或旧版三行文字中取出连接参数；绝不执行输入里的任何内容。 */
function parseInviteText(input) {
  const raw = String(input == null ? '' : input).trim();
  if (!raw) return { ok: false, error: '没有可识别的邀请内容' };
  let x = null;
  const m = raw.match(/AQUAMAP-ROOM:1:([A-Za-z0-9_-]+)/);
  if (m) {
    try {
      const data = JSON.parse(Buffer.from(m[1], 'base64url').toString('utf8'));
      if (data && data.v === 1) x = inviteTarget({ host: data.h, port: data.p, roomId: data.r, pass: data.w || '', includePass: !!data.w });
    } catch { x = null; }
  }
  if (!x) {
    const field = (label) => {
      const hit = new RegExp(`(?:^|\\n)\\s*${label}\\s*[:：]\\s*([^\\r\\n]+)`).exec(raw);
      return hit ? hit[1].trim() : '';
    };
    x = inviteTarget({ host: field('服务器'), port: field('端口'), roomId: field('房间号'), pass: field('口令'), includePass: true });
  }
  if (!x) return { ok: false, error: '这不是完整的 Aquamap 房间邀请，请让房主重新复制完整邀请' };
  return { ok: true, host: x.host, port: x.port, roomId: x.roomId, pass: x.pass };
}

module.exports = { ALPHABET, INVITE_PREFIX, generateRoomCredentials, listenHost, inviteText, parseInviteText };
