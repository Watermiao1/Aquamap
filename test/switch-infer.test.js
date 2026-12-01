'use strict';

/**
 * 从撤离条件推断闸（`renderer/common/switch-infer.js`）。
 *
 * 上游不给"闸→撤离点"关联，但条件文本里往往写着闸名/位置。这套推断给人工表打底：
 * 人工表登记过的优先，没登记的才推断，而且**只在高置信度时**才用。
 *
 * 下面每条都是真实数据跑出来的坑：
 *   · 储备站 D-2 一开始被推成 `Bunker Hermetic Door Power Switch`（因为条件里"开门按钮"
 *     命中 door、'电源开关'命中 power/switch），修法是**中文匹配一律 toLowerCase**
 *     （否则 `D-2` 匹配不到词根 `d-2`）。
 *   · 实验室三胞胎 `Med Elevator Power / Call / Extract Button` 得分一样，靠给
 *     `call` / `extract` / `unlock` / `door` **降权**才分出 Power 那个。
 *   · 立交桥安全屋 `Saferoom Exfil Switch` 和 `... Unlock Switch` 打平，靠**距离**
 *     （3m vs 170m）判。
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf-8');
const EC = require('../src/extract-conditions');
const load = () => import('../renderer/common/switch-infer.js');
const loadLinks = () => import('../renderer/common/extract-switch-links.js');

/** 带条件标注的 maps（模拟真实加载流程）。只算一次：applyExtractConditions 会就地改对象 */
const MAPS = (() => {
  const maps = JSON.parse(read('data/maps-dump.json')).maps;
  EC.applyExtractConditions(maps, path.join(ROOT, 'data'));
  return maps;
})();

/**
 * 取某张图的 detail。
 * `the-lab` 这个 key 下有**两条**（「实验室疫区」和「实验室」），撤离点不通用，
 * 所以支持按名字挑第二条。
 */
const detailOf = (key, name) => {
  const hits = MAPS.filter((m) => m.detail && m.detail.key === key);
  assert.ok(hits.length, `maps-dump 里找不到 ${key}`);
  if (!name) return hits[0].detail;
  const hit = hits.find((m) => m.detail.name === name);
  assert.ok(hit, `${key} 里没有名为「${name}」的那条`);
  return hit.detail;
};

test('储备站 D-2 推的是 D-2 Power Switch，不是地堡密闭门那个闸', async () => {
  const { inferSwitchFor } = await load();
  const det = detailOf('reserve');
  const e = det.extracts.find((x) => x.name === 'D-2');
  assert.ok(e, '储备站没有 D-2');
  const inf = inferSwitchFor(e, det.switches);
  assert.ok(inf, 'D-2 没推断出闸');
  assert.strictEqual(inf.sw.name, 'D-2 Power Switch', `推成了 ${inf.sw.name}`);
  assert.strictEqual(inf.confident, true);
});

test('实验室三胞胎：医疗区/货运/主电梯都推 Power Button，不是 Call/Extract', async () => {
  const { inferSwitchFor } = await load();
  const det = detailOf('the-lab', '实验室');
  const want = {
    '医疗区电梯': 'Med Elevator Power Button',
    '货运电梯': 'Cargo Elevator Power Button',
    '主电梯': 'Main Elevator Power Button',
  };
  for (const [name, expect] of Object.entries(want)) {
    const e = (det.extracts || []).find((x) => x.name === name);
    assert.ok(e, `实验室没有「${name}」`);
    const inf = inferSwitchFor(e, det.switches);
    assert.ok(inf && inf.confident, `「${name}」没推断出闸`);
    assert.strictEqual(inf.sw.name, expect, `「${name}」推成了 ${inf.sw.name}`);
  }
});

test('立交桥安全屋：和 Unlock 那个打平时，靠距离选对', async () => {
  const { inferSwitchFor } = await load();
  const det = detailOf('interchange');
  const e = det.extracts.find((x) => x.name === '安全屋撤离点');
  assert.ok(e, '立交桥没有安全屋撤离点');
  const inf = inferSwitchFor(e, det.switches);
  assert.ok(inf, '没推断出闸');
  assert.strictEqual(inf.sw.name, 'Saferoom Exfil Switch', `推成了 ${inf.sw.name}`);
  assert.strictEqual(inf.confident, true, '打平时应该靠距离判成高置信度');
});

test('不相干的撤离点不瞎猜（海关行政区大门 / 灯塔厂区大门 / 储备站加热管道）', async () => {
  const { inferSwitchFor } = await load();
  for (const [key, name] of [['customs', '行政区大门'], ['lighthouse', '厂区大门'], ['reserve', '加热管道']]) {
    const det = detailOf(key);
    const e = (det.extracts || []).find((x) => x.name === name);
    if (!e) continue;
    const inf = inferSwitchFor(e, det.switches);
    // 要么压根不给候选，要么置信度为 false —— 都不该被拿去画线
    assert.ok(!inf || !inf.confident, `${det.name}「${name}」被瞎猜成了 ${inf && inf.sw.name}`);
  }
});

test('真实数据：推断出来的每一条都指向预期闸（人工表之外的 8 条）', async () => {
  const { switchTargetOf } = await loadLinks();
  const expect = [
    ['the-lab', '实验室', '停车场大门', 'Parking Gate Switch'],
    ['the-lab', '实验室', '污水管道', 'Sewage Conduit Pump Button'],
    ['the-lab', '实验室', '库房大门', 'Hangar Gate Switch'],
    ['the-lab', '实验室', '医疗区电梯', 'Med Elevator Power Button'],
    ['the-lab', '实验室', '货运电梯', 'Cargo Elevator Power Button'],
    ['the-lab', '实验室', '主电梯', 'Main Elevator Power Button'],
    ['customs', null, 'ZB-013', 'ZB-013 Power Switch'],
  ];
  for (const [key, mapName, name, swName] of expect) {
    const det = detailOf(key, mapName);
    const e = (det.extracts || []).find((x) => x.name === name);
    assert.ok(e, `${det.name} 没有「${name}」`);
    const got = switchTargetOf(det.key, e.name, det.switches, e);
    assert.ok(got, `${det.name}「${name}」没推出闸`);
    assert.strictEqual(got.switchName, swName, `${det.name}「${name}」推成了 ${got.switchName}`);
    assert.strictEqual(got.source, 'inferred', `${det.name}「${name}」应该是推断来的`);
  }
});

test('人工表优先于推断（储备站 D-2 走人工，标签里不带"推断"）', async () => {
  const { switchTargetOf } = await loadLinks();
  const det = detailOf('reserve');
  const e = det.extracts.find((x) => x.name === 'D-2');
  const got = switchTargetOf(det.key, e.name, det.switches, e);
  assert.ok(got);
  assert.strictEqual(got.source, 'curated', 'D-2 没走人工表');
  assert.ok(!/推断/.test(got.label), '人工表的标签不该写"推断"');
});

test('推断模块的降权规则不能被改回去', async () => {
  const src = read('renderer/common/switch-infer.js');
  // 操作类按钮必须降权（不然实验室三胞胎永远打平）
  assert.match(src, /w: \['unlock'\][\s\S]{0,40}p: -3/, 'unlock 没降权');
  assert.match(src, /w: \['call'\][\s\S]{0,40}p: -3/, 'call 没降权');
  assert.match(src, /w: \['extract'\][\s\S]{0,40}p: -3/, 'extract 没降权');
  // 中文匹配必须 toLowerCase（否则 D-2 匹配不到 d-2 词根）
  assert.match(src, /\.toLowerCase\(\)/, '没有 toLowerCase');
  assert.match(src, /const extractName = String\(\(e && e\.name\) \|\| ''\)\.toLowerCase\(\)/, '撤离点名没转小写');
});
