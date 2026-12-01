'use strict';

/**
 * 出生点名字的本地化（用户 2026-11-15 指着森林的 `ZoneStoneBunker` 问"这附近有个邪教地堡"）。
 *
 * 数据里 `detail.spawns[].zoneName` 有两类：
 *   - 游戏内部 UUID（占绝大多数）—— 界面上一律不显示名字，只写「出生点」；
 *   - 英文驼峰内部名（129 个）—— 查表出中文，查不到就拆驼峰兜底。
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf-8');

test('森林的石制地堡 = 社区说的「邪教地堡」', async () => {
  const { zoneLabel } = await import('../renderer/common/zone-names.js');
  assert.strictEqual(zoneLabel('ZoneStoneBunker'), '石制地堡（邪教地堡）');
});

test('UUID / 纯十六进制不显示名字（内部 id 对玩家没意义）', async () => {
  const { zoneLabel } = await import('../renderer/common/zone-names.js');
  assert.strictEqual(zoneLabel('00a92ab8-28d7-4c1c-87a5-ef1c480e9900'), '');
  assert.strictEqual(zoneLabel('012debaa649e4aaebcd1c479bf8efbe0'), '');
  assert.strictEqual(zoneLabel(''), '');
  assert.strictEqual(zoneLabel(null), '');
});

test('表里没有的英文名：去掉 Zone 前缀 + 驼峰拆词（至少比原样好读）', async () => {
  const { zoneLabel } = await import('../renderer/common/zone-names.js');
  assert.strictEqual(zoneLabel('ZoneWeirdThing'), 'Weird Thing');
  assert.strictEqual(zoneLabel('BotZoneSomethingNew'), 'Bot Zone Something New');
});

test('真实数据里「Zone 开头的内部名」命中率足够（漏的只剩兜底英文）', async () => {
  const { ZONE_NAMES, zoneLabel } = await import('../renderer/common/zone-names.js');
  const dump = JSON.parse(read('data/maps-dump.json'));
  const names = new Set();
  for (const m of dump.maps || []) {
    for (const s of (m.detail && m.detail.spawns) || []) {
      const n = String(s.zoneName || '');
      if (n && !/^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(n)) names.add(n);
    }
  }
  assert.ok(names.size > 100, `可读出生点名只有 ${names.size} 个？数据变了？`);
  // 2026-11-17：上游开始给 zoneName 加命名空间前缀（`daily-boss:BotZone`），
  // 表里存的是不带前缀的名字 —— 统计时要跟 zoneLabel 一样先剥掉，否则覆盖率
  // 会被这些前缀名凭空拉低（实测 99% → 71%）。
  const bare = (n) => n.replace(/^daily-boss:/i, '');
  const hit = [...names].filter((n) => ZONE_NAMES[n] || ZONE_NAMES[bare(n)]).length;
  const ratio = hit / names.size;
  assert.ok(ratio >= 0.9, `中文名覆盖率 ${(ratio * 100).toFixed(0)}%（${hit}/${names.size}），低于 90%`);
  // 兜底也不能把内部前缀原样摆到界面上
  assert.ok(!/daily-boss:/.test(zoneLabel('daily-boss:BotZone')), 'zoneLabel 没剥掉 daily-boss: 前缀');
});

test('map-view 生成出生点文案时过 zoneLabel，UUID 不把 id 摆到界面上', () => {
  const mv = read('renderer/common/map-view.js');
  assert.match(mv, /import \{ zoneLabel \} from '\.\/zone-names\.js';/, '没有引入 zoneLabel');
  assert.match(mv, /const zn = zoneLabel\(s\.zoneName\);/, '出生点文案没有本地化');
  // 2026-11-30 拆分后文案是「PMC 出生点: 石堡」这种，UUID 仍然只写「PMC 出生点」
  assert.match(mv, /zn \? `\$\{tag\} 出生点: \$\{zn\}` : `\$\{tag\} 出生点`/, 'UUID 出生点应只写「XX 出生点」');
  assert.ok(!/`出生点: \$\{s\.zoneName\}`/.test(mv), '还在直接拼原始 zoneName');
});
