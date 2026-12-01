'use strict';

/**
 * 活动图（万圣节「疫区」）识别：日志里的 raidCode 是 `factory_event` / `laboratory_event`，
 * 和主图的 `factory4_day` / `laboratory` **不是同一个码**，key 却和主图共用。
 *
 * 用户反馈："软件识别不到疫区地图"。真机日志（2026-11-11 1.3.0.1）：
 *   UNKNOWN map bundle: factory_event_preset (rcid=factory_event)
 *   UNMAPPED raidCode: factory_event by network-game-create
 * 也就是 bundle 表里没这一项 → raidCode 是 null → 地图压根不切；就算认出了码，
 * 只查 key 也会落到主图（byKey 的 factory 位置留给了普通工厂）。
 *
 * 这些断言直接跑真实数据文件，换数据后如果活动图又改名/被撤掉，这里会立刻红。
 */

const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');

const mapsData = require('../src/maps-data.js');
const { parseLogLine } = require('../src/parsers.js');
const { RAIDCODE_TO_MAPKEY, RAIDCODE_TO_MAPID } = require('../src/constants.js');

const ROOT = path.join(__dirname, '..');
mapsData.load(path.join(ROOT, 'data', 'maps-dump.json'));

// 真机日志行（原样抄的，别改格式）
const FACTORY_EVENT_LINE =
  '2026-11-11 09:47:43.095|1.3.0.1.48558|Info|application|scene preset path:maps/factory_event_preset.bundle rcid:factory_event.scenespreset.asset';

test('工厂疫区的 scene preset 行能解析出 raidCode（bundle 表里必须有 factory_event_preset）', () => {
  const ev = parseLogLine(FACTORY_EVENT_LINE);
  assert.ok(ev, '这一行必须能解析');
  assert.strictEqual(ev.type, 'scene-preset');
  assert.strictEqual(ev.bundleName, 'factory_event');
  assert.strictEqual(ev.raidCode, 'factory_event', '认不出来就会写 UNKNOWN map bundle，然后不切图');
});

test('只靠 rcid 也能认出工厂疫区（bundle 哪天改名还有第二信号）', () => {
  const ev = parseLogLine(
    '2026-11-11 09:47:43.095|1.3.0.1.48558|Info|application|scene preset path:maps/whatever_renamed.bundle rcid:factory_event.scenespreset.asset'
  );
  assert.strictEqual(ev.raidCode, 'factory_event');
});

test('活动结束（2026-11-25）：疫区图不再出现在下拉框，识图退回主图', () => {
  const d = mapsData.getByRaidCode('factory_event');
  assert.ok(d, 'factory_event 仍能查到图（兜底，别崩）');
  assert.ok(!/^halloween-/.test(d.id), '疫区活动已结束，不能再落到工厂疫区');
  assert.strictEqual(d.id, '55f2d3fd4bdc2d5f408b4567', '应退回普通工厂');

  const l = mapsData.getByRaidCode('laboratory_event');
  assert.ok(l, 'laboratory_event 仍能查到图（兜底）');
  assert.ok(!/^halloween-/.test(l.id), '不能再落到实验室疫区');
  assert.strictEqual(l.id, '5b0fc42d86f7744a585f9105', '应退回普通实验室');
});

test('普通工厂/实验室仍然落到主图（别把活动图的修复做成反向 bug）', () => {
  for (const [code, id] of [['factory4_day', '55f2d3fd4bdc2d5f408b4567'], ['factory4_night', '55f2d3fd4bdc2d5f408b4567'], ['laboratory', '5b0fc42d86f7744a585f9105']]) {
    const d = mapsData.getByRaidCode(code);
    assert.ok(d, `${code} 查不到图`);
    assert.strictEqual(d.id, id, `${code} 落到了 ${d.id}（${d.name}）`);
    assert.ok(!/^halloween-/.test(d.id), `${code} 不能落到活动图`);
  }
});

test('活动结束：疫区图彻底不出现在下拉框 / 小地图列表里', () => {
  const all = mapsData.listMaps();
  for (const id of ['halloween-factory', 'halloween-laboratory']) {
    assert.ok(!all.some((x) => x.id === id), `${id} 还在下拉框里（活动已结束，应该隐藏）`);
  }
  // 主图仍在，别把整个列表过滤没了
  assert.ok(all.some((x) => x.id === '55f2d3fd4bdc2d5f408b4567'), '普通工厂不见了');
});

test('getByRaidCode 对认不出的码返回 null（别瞎猜一张图出来）', () => {
  assert.strictEqual(mapsData.getByRaidCode(''), null);
  assert.strictEqual(mapsData.getByRaidCode(null), null);
  assert.strictEqual(mapsData.getByRaidCode('nonsense_code'), null);
});

test('映射表自洽：RAIDCODE_TO_MAPID 的每个 id 都真的存在', () => {
  for (const [code, id] of Object.entries(RAIDCODE_TO_MAPID)) {
    const d = mapsData.getById(id);
    assert.ok(d, `${code} -> ${id} 在数据里不存在`);
    // 活动图的 key 必然和主图相同，这正是必须走 id 的原因
    assert.strictEqual(d.key, RAIDCODE_TO_MAPKEY[code], `${code} 的 key 和变体图对不上，映射表过时了`);
    assert.ok(/^halloween-/.test(d.id), `${id} 不是活动变体图`);
  }
});
