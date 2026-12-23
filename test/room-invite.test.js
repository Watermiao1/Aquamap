'use strict';

/** 房间创建向导的纯逻辑：随机凭证、监听范围和邀请文本。 */

const test = require('node:test');
const assert = require('node:assert');
const { ALPHABET, generateRoomCredentials, listenHost, inviteText } = require('../src/room-invite');

test('随机房间号避开 0/O/1/I，口令与房间号都来自无歧义字符集', () => {
  let n = 0;
  const randomBytes = (size) => Buffer.from(Array.from({ length: size }, () => n++ % 32));
  const c = generateRoomCredentials(randomBytes);
  assert.match(c.roomId, /^[A-Z2-9]{3}-[A-Z2-9]{3}$/);
  assert.strictEqual(c.pass.length, 8);
  assert.ok([...c.roomId.replace('-', '') + c.pass].every((ch) => ALPHABET.includes(ch)));
  assert.ok(!/[01OI]/.test(c.roomId + c.pass));
});

test('生成器拒绝会引入取模偏差的高字节，不把 255 悄悄映射成错误字符', () => {
  let n = 0;
  const c = generateRoomCredentials((size) => Buffer.from(
    Array.from({ length: size }, () => { const v = n++; return v < 2 ? 255 : v % 32; }),
  ));
  assert.strictEqual(c.roomId.length, 7);
  assert.ok(!c.roomId.includes('\u0000'));
});

test('监听范围：loopback 真的绑 127.0.0.1，其它值保留全部网卡', () => {
  assert.strictEqual(listenHost('loopback'), '127.0.0.1');
  assert.strictEqual(listenHost('all'), '0.0.0.0');
  assert.strictEqual(listenHost('bad'), '0.0.0.0');
});

test('邀请文本：普通复制不带口令，显式选择才附口令，非法端口不生成坏邀请', () => {
  const base = { host: 'wss://room.example.com', port: 443, roomId: 'K7M-3Q9', pass: 'SECRET88' };
  const pub = inviteText(base);
  assert.match(pub, /服务器：wss:\/\/room\.example\.com/);
  assert.match(pub, /端口：443/);
  assert.match(pub, /房间号：K7M-3Q9/);
  assert.ok(!pub.includes('SECRET88'), '普通邀请泄露了口令');
  assert.match(inviteText({ ...base, includePass: true }), /口令：SECRET88/);
  assert.strictEqual(inviteText({ ...base, port: 70000 }), '');
});
