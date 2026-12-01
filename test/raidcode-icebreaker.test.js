'use strict';
// 破冰船崩溃回归（用户 2026-11-26）：
// 日志里 raidCode = "Icebreaker"，映射表里没有 → getByRaidCode 返回 null →
// main.js 的 applyLogEvent 直接读 detail.key → 主进程 TypeError 崩溃。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');

test('破冰船 raidCode 能解析（含大小写不敏感）', () => {
  const md = require(path.join(ROOT, 'src', 'maps-data'));
  md.load(path.join(ROOT, 'data', 'maps-dump.json'), { dataRoot: path.join(ROOT, 'data') });
  for (const code of ['Icebreaker', 'icebreaker', 'ICEBREAKER']) {
    const d = md.getByRaidCode(code);
    assert.ok(d, `${code} 没解析出来`);
    assert.strictEqual(d.key, 'icebreaker', `${code} 解析到了错误的图`);
    assert.strictEqual(d.name, '破冰船');
  }
  // 完全未知的 code 必须返回 null，调用方要自己判空
  assert.strictEqual(md.getByRaidCode('NoSuchMap'), null);
});

test('applyLogEvent 对未知 raidCode 不会崩（detail 可能为 null）', () => {
  const src = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
  // maybeGoonAlert 必须在 detail 判空之后调用
  assert.ok(src.includes('if (detail) maybeGoonAlert('), 'maybeGoonAlert 没做 detail 判空（会 TypeError 崩主进程）');
  assert.ok(!/^\s*maybeGoonAlert\(detail\.key/m.test(src), '还有裸调用 detail.key 的地方');
  // 未知 raidCode 的分支只记日志，不能 return（后面的 raidSeen/countdown 逻辑还要跑）
  const at = src.indexOf('UNMAPPED raidCode');
  assert.ok(at > 0, '没有 UNMAPPED 日志分支');
  const block = src.slice(at, at + 400);
  assert.ok(/appLog\(/.test(block), 'UNMAPPED 分支没记日志');
});

test('破冰船 transform 被纠正（上游 3.5/91 是错的，实测反推 1.6/124.8）', () => {
  const md = require(path.join(ROOT, 'src', 'maps-data'));
  md.load(path.join(ROOT, 'data', 'maps-dump.json'), { dataRoot: path.join(ROOT, 'data') });
  const d = md.getByKey('icebreaker');
  assert.ok(d, '没有破冰船');
  assert.deepStrictEqual(d.transform, [2, 125, 1.6, 124.8], 'transform 没被纠正（玩家位置会偏出地图）');
});
