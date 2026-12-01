'use strict';

/**
 * 人工补录点位（data/manual-extracts.json）回归测试。
 *
 * 背景：上游地图数据（kaedeori 站台 / tarkov.dev）本身有缺漏——灯塔少了
 * 「通往军事基地的路（载具撤离点）」等 5 条游戏内真实存在的撤离点。
 * 补录写在 overlay 文件里，由 src/maps-data.js 在加载时合并。
 *
 * 这个测试盯三件事：
 *  1. overlay 文件结构合法（id 唯一、坐标/轮廓齐全、来源标注齐全）
 *  2. 合并真的生效（灯塔撤离点从 8 条变成 13 条，载具撤离点在列）
 *  3. 合并是幂等的（重复 load 不会越加越多），且上游将来补齐后不会重复
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO = path.join(__dirname, '..');
const OVERLAY = path.join(REPO, 'data', 'manual-extracts.json');
const DUMP = path.join(REPO, 'data', 'maps-dump.json');
const LIGHTHOUSE = '5704e4dad2720bb55b8b4567';

function freshData() {
  // 每次重新 require，避免模块级 DATA 缓存互相影响
  delete require.cache[require.resolve('../src/maps-data')];
  return require('../src/maps-data');
}

test('overlay 文件存在且结构合法', () => {
  assert.ok(fs.existsSync(OVERLAY), 'data/manual-extracts.json 应该存在');
  const ov = JSON.parse(fs.readFileSync(OVERLAY, 'utf8'));
  assert.strictEqual(typeof ov.maps, 'object');
  assert.ok(ov._note && ov._note.length > 10, '应该有 _note 说明为什么要有这个文件');

  const seen = new Set();
  let entries = 0;
  for (const [mapId, perMap] of Object.entries(ov.maps)) {
    assert.match(mapId, /^[0-9a-f]{24}$/, `${mapId} 应该是地图 id`);
    for (const [key, list] of Object.entries(perMap)) {
      if (key.startsWith('_')) continue;
      assert.ok(Array.isArray(list), `${mapId}.${key} 应该是数组`);
      for (const it of list) {
        entries++;
        assert.ok(it.id, '每条都要有稳定 id');
        assert.ok(it.id.startsWith('manual-'), `${it.id} 应以 manual- 前缀（一眼看出是补录的）`);
        assert.ok(!seen.has(it.id), `id 重复: ${it.id}`);
        seen.add(it.id);
        assert.ok(it.name && it.name.length > 1, `${it.id} 缺 name`);
        assert.ok(it.sourceName, `${it.id} 缺 sourceName（要能追溯来源）`);
        assert.ok(/^https?:\/\//.test(it.sourceUrl || ''), `${it.id} 缺 sourceUrl`);
      }
      if (key === 'extracts') {
        for (const e of list) {
          assert.ok(['pmc', 'scav', 'shared', 'pmc/scav'].includes(e.faction), `${e.id} faction 非法: ${e.faction}`);
          assert.ok(Number.isFinite(e.position.x) && Number.isFinite(e.position.z), `${e.id} 缺坐标`);
          assert.strictEqual(e.outline.length, 4, `${e.id} 轮廓应该是 4 个角`);
          for (const c of e.outline) assert.ok(Number.isFinite(c.x) && Number.isFinite(c.z), `${e.id} 轮廓坐标非法`);
          assert.ok(Number.isFinite(e.top) && Number.isFinite(e.bottom), `${e.id} 缺 top/bottom`);
        }
      }
    }
  }
  assert.ok(entries >= 5, `补录条目应该 >=5，实际 ${entries}`);
});

test('加载后灯塔撤离点包含载具撤离点（上游缺失的点位被合并进来）', () => {
  const md = freshData();
  const raw = JSON.parse(fs.readFileSync(DUMP, 'utf8')).maps.find((m) => m.id === LIGHTHOUSE).detail;
  const before = raw.extracts.length;

  md.load(DUMP, { dataRoot: path.join(REPO, 'data') });
  const lh = md.getById(LIGHTHOUSE);
  const stat = md.manualStats();
  // 上游会不定时自己补齐（补齐时用的是它自己的 id），所以不能写死 "+5"，
  // 只要求：合进来的条数 == 实际 applied，且没被重复插
  assert.strictEqual(lh.extracts.length, before + stat.applied, `合并后应为 ${before}+${stat.applied} 条`);
  assert.strictEqual(lh.transits.length, raw.transits.length, '转移点不该被动到');

  const vex = lh.extracts.find((e) => /载具撤离点/.test(e.name));
  assert.ok(vex, '灯塔应该有载具撤离点');
  assert.strictEqual(vex.faction, 'pmc');
  // 换算出来的位置应该落在「通往储备站」转移点附近（那条路就是通往军事基地的路）
  const toReserve = lh.transits.find((t) => /储备站/.test(t.description));
  const d = Math.hypot(vex.position.x - toReserve.position.x, vex.position.z - toReserve.position.z);
  assert.ok(d < 120, `载具撤离点应靠近通往储备站的路口，实际相距 ${d.toFixed(1)}m`);

  // 同阵营里不该出现重名撤离点（补录撞上上游补齐的典型症状）
  const seen = new Set();
  for (const e of lh.extracts) {
    const k = `${e.faction}|${e.name}`;
    assert.ok(!seen.has(k), `撤离点重复了：${k}`);
    seen.add(k);
  }
  // 每个 faction 都应该有撤离点（灯塔三阵营都有）
  const by = {};
  for (const e of lh.extracts) by[e.faction] = (by[e.faction] || 0) + 1;
  for (const f of ['shared', 'scav', 'pmc']) assert.ok(by[f] > 0, `${f} 阵营应该有撤离点，实际 ${JSON.stringify(by)}`);
});

test('合并幂等：重复 load 不会重复累积', () => {
  const md = freshData();
  md.load(DUMP, { dataRoot: path.join(REPO, 'data') });
  const n1 = md.getById(LIGHTHOUSE).extracts.length;
  md.load(DUMP, { dataRoot: path.join(REPO, 'data') });
  const n2 = md.getById(LIGHTHOUSE).extracts.length;
  assert.strictEqual(n1, n2, '重复加载条数应该一致');
});

test('上游补齐后自动跳过（同 id 不再重复插入）', () => {
  const md = freshData();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'takov-overlay-'));
  try {
    const dump = JSON.parse(fs.readFileSync(DUMP, 'utf8'));
    const lh = dump.maps.find((m) => m.id === LIGHTHOUSE).detail;
    const ov = JSON.parse(fs.readFileSync(OVERLAY, 'utf8'));
    // 模拟"上游自己补上了这条"：直接把补录项塞进 dump
    const injected = ov.maps[LIGHTHOUSE].extracts[0];
    lh.extracts.push(JSON.parse(JSON.stringify(injected)));
    const dumpPath = path.join(tmp, 'maps-dump.json');
    fs.writeFileSync(dumpPath, JSON.stringify(dump));
    fs.copyFileSync(OVERLAY, path.join(tmp, 'manual-extracts.json'));

    md.load(dumpPath, { dataRoot: tmp });
    const ids = md.getById(LIGHTHOUSE).extracts.map((e) => e.id);
    const dup = ids.filter((id) => id === injected.id).length;
    assert.strictEqual(dup, 1, '同 id 只应出现一次');
    assert.ok(md.manualStats().skipped >= 1, '应记录跳过的条数');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('overlay 文件缺失时不影响加载', () => {
  const md = freshData();
  const raw = JSON.parse(fs.readFileSync(DUMP, 'utf8')).maps.find((m) => m.id === LIGHTHOUSE).detail;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'takov-overlay-none-'));
  try {
    fs.copyFileSync(DUMP, path.join(tmp, 'maps-dump.json'));
    md.load(path.join(tmp, 'maps-dump.json'), { dataRoot: tmp });
    assert.strictEqual(md.manualStats().applied, 0);
    assert.strictEqual(md.getById(LIGHTHOUSE).extracts.length, raw.extracts.length, '没有 overlay 就是上游原样');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('上游用不同 id 补齐同名点位时，按名字 + 坐标跳过（灯塔曾因此多出 5 条重名）', () => {
  const md = freshData();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'takov-overlay-renamed-'));
  try {
    const dump = JSON.parse(fs.readFileSync(DUMP, 'utf8'));
    const lh = dump.maps.find((m) => m.id === LIGHTHOUSE).detail;
    const ov = JSON.parse(fs.readFileSync(OVERLAY, 'utf8'));
    const injected = ov.maps[LIGHTHOUSE].extracts[0];
    // 模拟"上游原本没有这个点，后来自己补齐了，但 id 是它自己的一套"：
    // 先把上游现有的同名点删掉（2026-11-17 起灯塔这 5 条上游全有了），再注入。
    lh.extracts = lh.extracts.filter((e) => e.name !== injected.name);
    lh.extracts.push({ ...JSON.parse(JSON.stringify(injected)), id: 'upstream-some-other-id' });
    const dumpPath = path.join(tmp, 'maps-dump.json');
    fs.writeFileSync(dumpPath, JSON.stringify(dump));
    fs.copyFileSync(OVERLAY, path.join(tmp, 'manual-extracts.json'));

    md.load(dumpPath, { dataRoot: tmp });
    const same = md.getById(LIGHTHOUSE).extracts.filter((e) => e.name === injected.name);
    assert.strictEqual(same.length, 1, '同名同位置只该留一条');
    assert.strictEqual(same[0].id, 'upstream-some-other-id', '留下上游那条（id 稳定，别被补录顶掉）');
    assert.ok(md.manualStats().skipped >= 1, '应记录跳过的条数');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('同名但坐标相距很远时不当重复（别把真·两个点吃掉）', () => {
  const md = freshData();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'takov-overlay-far-'));
  try {
    const dump = JSON.parse(fs.readFileSync(DUMP, 'utf8'));
    const lh = dump.maps.find((m) => m.id === LIGHTHOUSE).detail;
    const ov = JSON.parse(fs.readFileSync(OVERLAY, 'utf8'));
    const injected = ov.maps[LIGHTHOUSE].extracts[0];
    // 上游同名点，但挪到 800m 外：这是另一个点，不该被吞
    lh.extracts.push({
      ...JSON.parse(JSON.stringify(injected)),
      id: 'upstream-far-away',
      position: { x: injected.position.x + 800, y: 0, z: injected.position.z },
    });
    const dumpPath = path.join(tmp, 'maps-dump.json');
    fs.writeFileSync(dumpPath, JSON.stringify(dump));
    fs.copyFileSync(OVERLAY, path.join(tmp, 'manual-extracts.json'));

    md.load(dumpPath, { dataRoot: tmp });
    const same = md.getById(LIGHTHOUSE).extracts.filter((e) => e.name === injected.name);
    assert.strictEqual(same.length, 2, '相距 800m 的同名点应各自保留');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('灯塔「通往军事基地」只该有一个点，区域形状从人工补录补回来', () => {
  // 用户 2026-11-17："通往军事基地的路重复了"。
  // 上游后来补齐了这个点，但用的是**另一个名字**（"通往军事基地的载具撤离点"），
  // 人工补录那条叫"通往军事基地的路（载具撤离点）" —— 同名判重拦不住，图上画了两遍。
  // 现在人工那条名字对齐上游：判重命中 → 不加第二条，并把上游缺的 outline 补过去。
  const md = freshData();
  md.load(DUMP, { dataRoot: path.join(REPO, 'data') });
  const lh = md.getById(LIGHTHOUSE);
  const hits = lh.extracts.filter((e) => /军事基地/.test(e.name));
  assert.strictEqual(hits.length, 1, `灯塔「军事基地」相关撤离点有 ${hits.length} 个（应该 1 个）`);
  assert.ok((hits[0].outline || []).length >= 3,
    '那个点的区域形状丢了 —— 上游只给了 position，outline 应该由人工补录补上');
  // 同名不同阵营是正常的（「通往海岸线的路」本来就有 pmc/scav 两条，渲染层 mergeExtractFactions 会合并），
  // 所以只查**同阵营**的重复。
  const keys = lh.extracts.map((e) => `${e.name}|${e.faction}`);
  const dup = keys.filter((k, i) => keys.indexOf(k) !== i);
  assert.deepStrictEqual(dup, [], '灯塔有同阵营重复的撤离点：' + dup.join('、'));
});
