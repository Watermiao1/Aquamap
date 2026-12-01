'use strict';

/** 这两条任务不参与转生判定（用户 2026-11-24）。 */
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { detectPrestige } = require(path.join(__dirname, '..', 'src', 'prestige'));

const t = (h) => new Date(h).getTime();
const ev = (id, dt, status) => ({ questId: id, dt: t(dt), status });

test('无情杀手 / 护送：重复接取不算转生', () => {
  for (const [id, name] of [
    ['60e71e8ed54b755a3b53eb67', '猎人之路 - 无情杀手'],
    ['60e71b62a0beca400d69efc4', '护送'],
  ]) {
    const r = detectPrestige([
      ev(id, '2026-11-20T10:00:00', 'started'),
      ev(id, '2026-11-21T10:00:00', 'started'),
    ], () => name);
    assert.strictEqual(r.prestige, false, name + ' 不该被判成转生');
    assert.strictEqual(r.repeated.length, 0, name + ' 不该进 repeated');
  }
});

test('其它任务照常判定（排除名单不能把整个检测废掉）', () => {
  const OTHER = '59689fbd86f7740d137ebfc4';
  const r = detectPrestige([
    ev(OTHER, '2026-11-20T10:00:00', 'started'),
    ev(OTHER, '2026-11-21T10:00:00', 'started'),
  ], () => '水瓶座行动');
  assert.ok(r.repeated.length > 0, '别的任务重复接取应该还被认出来');
});
