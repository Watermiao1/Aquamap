'use strict';

/**
 * 图例按 BOSS 拆层（用户 2026-11-21：
 * 「把每个 BOSS 单独做成图例，邪教徒、游荡者什么的都分开」「地图 BOSS 分层显示」）。
 *
 * 以前所有 Boss 共用 `'boss'` 一个分组，图例里只有一行「Boss刷新」，
 * 想只看 Sanitar、或者只想关掉邪教徒，做不到。现在分组键是 `boss:<normalizedName>`，
 * 图例一行一个、各自有开关；文字开关仍按大类 `g-threat` 一起管。
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf-8');
const dump = JSON.parse(read('data/maps-dump.json'));

test('bossGroupKey：一个 BOSS 一个键，拿不到名字退回 boss', async () => {
  const { bossGroupKey } = await import('../renderer/common/map-view.js');
  assert.strictEqual(bossGroupKey('sanitar'), 'boss:sanitar');
  assert.strictEqual(bossGroupKey('cultist-priest'), 'boss:cultist-priest');
  // 上游有的只有显示名（没有 normalizedName）
  assert.strictEqual(bossGroupKey(null, 'Knight'), 'boss:knight');
  // 名字里有空格/怪字符也要能当键用
  assert.strictEqual(bossGroupKey('Black Div'), 'boss:black-div');
  // 完全没有名字：退回老的统一分组，不能出现"没有分组的标记"
  assert.strictEqual(bossGroupKey('', ''), 'boss');
  assert.strictEqual(bossGroupKey(null, null), 'boss');
});

test('isBossGroup：老的 boss 和新的 boss:* 都算', async () => {
  const { isBossGroup } = await import('../renderer/common/map-view.js');
  assert.strictEqual(isBossGroup('boss'), true);
  assert.strictEqual(isBossGroup('boss:sanitar'), true);
  assert.strictEqual(isBossGroup('spawn'), false);
  assert.strictEqual(isBossGroup('bosses'), false);
  assert.strictEqual(isBossGroup(null), false);
});

test('bossGroupColor：同一个 BOSS 颜色稳定，不同 BOSS 不会全挤一个色', async () => {
  const { bossGroupColor } = await import('../renderer/common/map-view.js');
  assert.strictEqual(bossGroupColor('boss:sanitar'), bossGroupColor('boss:sanitar'));
  const names = ['sanitar', 'knight', 'reshala', 'killa', 'glukhar', 'cultist-priest', 'raider'];
  const colors = new Set(names.map((n) => bossGroupColor('boss:' + n)));
  assert.ok(colors.size >= 4, `7 个 BOSS 只分到 ${colors.size} 种颜色`);
  for (const c of colors) assert.match(c, /^#[0-9a-f]{6}$/i);
});

test('真实数据：海岸线的几个 BOSS 会落进各自的分组', async () => {
  const { resolveBossSpawns, bossGroupKey } = await import('../renderer/common/map-view.js');
  const d = dump.maps.find((m) => m.name === '海岸线').detail;
  const keys = new Set(resolveBossSpawns(d).map((r) => bossGroupKey(r.boss && r.boss.normalizedName, r.boss && r.boss.name)));
  // Sanitar / Knight / 邪教徒祭司 / 守军 至少这几个是分开的
  assert.ok(keys.size >= 3, `只分出了 ${keys.size} 个分组：${[...keys].join(',')}`);
  assert.ok(keys.has('boss:sanitar'), '没有 boss:sanitar');
  assert.ok(keys.has('boss:knight'), '没有 boss:knight');
  for (const k of keys) assert.ok(k.startsWith('boss:'), `出现了非 boss 前缀的分组：${k}`);
});

test('接线：标记按 BOSS 分组、图例一行一个、大类与老存档兜底都对', () => {
  const js = read('renderer/common/map-view.js');
  // 标记分组键
  assert.match(js, /push\(bossGroupKey\(it\.boss && it\.boss\.normalizedName, name\)/, '标记没按 BOSS 分组');
  // 图例逐行生成
  assert.match(js, /for \(const key of Object\.keys\(counts\)\) \{\s*if \(!key\.startsWith\('boss:'\)\) continue;/, '图例没有逐 BOSS 生成');
  assert.match(js, /#bossLabelOf\(key\)/, '图例没取 BOSS 中文名');
  // 大类：文字开关还是 g-threat
  // 2026-11-30：出生点拆成 spawn_pmc / spawn_scav / spawn_all，同一大类
  assert.match(js, /if \(isBossGroup\(k\) \|\| k === 'spawn' \|\| k\.startsWith\('spawn_'\)\) return 'g-threat';/, 'boss:* / spawn_* 没归到 g-threat');
  // 老存档：以前关掉过 `boss` 总开关的用户，升级后不能被满图 Boss 糊脸
  assert.match(js, /startsWith\('boss:'\) && this\.markerToggles && !\(key in this\.markerToggles\)/, '老存档兜底没了');
  // 图标、尺寸、标签这些特判要认新前缀
  assert.match(js, /const baseSize = isBossGroup\(m\.group\) \? 30/, 'BOSS 图标尺寸没认 boss:*');
  // 但**楼层过滤不能**再认 —— Boss 要跟着楼层走（见 floor-ghost-extract 那条）
  const floorLine = /if \(floorTarget[^\n]*\)/.exec(js);
  assert.ok(floorLine, '没找到楼层过滤那一行');
  assert.ok(!/isBossGroup/.test(floorLine[0]), '楼层过滤又给 Boss 开后门了（应该跟着楼层走）');
});

test('同图配色不撞车（海岸线 Knight 和守军不能同色）', async () => {
  const { bossLegendColors, bossGroupColor } = await import('../renderer/common/map-view.js');
  const ids = ['boss:sanitar', 'boss:knight', 'boss:cultist-priest', 'boss:af'];
  // 先确认这组里确实存在哈希冲突，否则这条测试等于没测
  const raw = ids.map((id) => bossGroupColor(id));
  assert.ok(new Set(raw).size < ids.length, '这组已经不撞色了，换一组样本');

  const map = bossLegendColors(ids);
  const colors = ids.map((id) => map.get(id));
  assert.strictEqual(new Set(colors).size, ids.length, `同图出现了重复颜色：${colors.join(',')}`);
  for (const c of colors) assert.match(c, /^#[0-9a-f]{6}$/i);
  // 顺序不影响"同一个 BOSS 拿到同一个颜色"这个前提：单看它自己还是哈希色
  assert.strictEqual(bossLegendColors(['boss:sanitar']).get('boss:sanitar'), bossGroupColor('boss:sanitar'));
});

test('BOSS 跟着楼层走：多图里确实有 BOSS 落在非底层（所以淡显有意义）', async () => {
  const { resolveBossSpawns } = await import('../renderer/common/map-view.js');
  const { floorAtPoint } = await import('../renderer/common/floor-names.js');
  const layerOf = (detail, pos) => {
    const hit = floorAtPoint(detail.layers, pos.x, pos.z, pos.y);
    return hit ? (hit.svgLayer || hit.name) : (detail.svgLayer || null);
  };
  // 储备站：Glukhar / 掠夺者 有刷在 Bunkers 的；立交桥：Killa 有刷在 1/2 层的
  const reserve = dump.maps.find((m) => m.name === '储备站').detail;
  const reserveFloors = new Set(resolveBossSpawns(reserve).map((r) => layerOf(reserve, r.pos)));
  assert.ok(reserveFloors.size >= 2, `储备站的 BOSS 全在同一层（${[...reserveFloors].join(',')}），淡显永远用不上`);

  const interchange = dump.maps.find((m) => m.name === '立交桥').detail;
  const interFloors = new Set(resolveBossSpawns(interchange).map((r) => layerOf(interchange, r.pos)));
  assert.ok(interFloors.size >= 2, `立交桥的 BOSS 全在同一层（${[...interFloors].join(',')}）`);

  // 单层图不能凭空分层：海岸线全部落在底层
  const shore = dump.maps.find((m) => m.name === '海岸线').detail;
  const shoreFloors = new Set(resolveBossSpawns(shore).map((r) => layerOf(shore, r.pos)));
  assert.strictEqual(shoreFloors.size, 1, `海岸线是单层图，却分出了 ${[...shoreFloors].join(',')}`);
});

test('BOSS 刷新点必须带 y（没有高度就谈不上分层）', async () => {
  const { resolveBossSpawns } = await import('../renderer/common/map-view.js');
  let n = 0;
  for (const m of dump.maps) {
    const d = m.detail;
    if (!d || !Array.isArray(d.bosses) || !d.bosses.length) continue;
    for (const r of resolveBossSpawns(d)) {
      assert.ok(Number.isFinite(r.pos.y), `${m.name} / ${r.boss.name} 的刷新点没有 y`);
      n++;
    }
  }
  assert.ok(n > 50, `BOSS 刷新点只有 ${n} 个？`);
});
