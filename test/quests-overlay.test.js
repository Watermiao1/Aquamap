'use strict';

/**
 * 任务补录层（data/quests-overlay.json）：
 *   1) 合并逻辑（src/quests-data.js#applyQuestsOverlay）：追加、按名去重、坏文件静默跳过
 *   2) 接线：app://data/quests-dump.json 协议口 + ensureQuestTasks 都要合
 *   3) 数据体检：补录任务的 zones 地图 id 必须是有底图的图、坐标必须落在图 bounds 内
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const questsData = require('../src/quests-data');

const overlay = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'quests-overlay.json'), 'utf8'));
const dump = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'quests-dump.json'), 'utf8'));
const mapsDump = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'maps-dump.json'), 'utf8'));

test('补录层合并：追加 + 按任务名去重 + 幂等', () => {
  const d1 = JSON.parse(JSON.stringify(dump));
  const before = d1.tasks.length;
  const r1 = questsData.applyQuestsOverlay(d1, path.join(ROOT, 'data'));
  assert.ok(r1.applied > 0, '真实数据里应有任务被合入');
  assert.strictEqual(d1.tasks.length, before + r1.applied);

  // 再合一次：同名全跳过（幂等）
  const r2 = questsData.applyQuestsOverlay(d1, path.join(ROOT, 'data'));
  assert.strictEqual(r2.applied, 0, '重复合并不能追加第二条');
  assert.strictEqual(d1.tasks.length, before + r1.applied);

  // 用户点名的两条必须在
  const names = new Set(d1.tasks.map((t) => t.name));
  assert.ok(names.has('真实评价'), '缺「真实评价」（BTR 司机）');
  assert.ok(names.has('圈地行动'), '缺「圈地行动」（Skier）');
});

test('补录层合并：同一个 id 只能有一条（只按名字去重会漏三条）', () => {
  const d = JSON.parse(JSON.stringify(dump));
  questsData.applyQuestsOverlay(d, path.join(ROOT, 'data'));

  // 1) 合并后 id 必须唯一 —— 重复 id 会让 Set<id> 的勾选一次勾两条、
  //    `tasks.find(id)` 只返回第一条（任务列表看着像"没按等级排序"）
  const seen = new Map();
  for (const t of d.tasks) seen.set(t.id, (seen.get(t.id) || 0) + 1);
  const dup = [...seen].filter(([, n]) => n > 1);
  assert.deepStrictEqual(dup, [], `有 ${dup.length} 个任务 id 重复：${dup.slice(0, 5).map(([id, n]) => `${id}×${n}`).join('、')}`);

  // 2) 具体那三条"换了个写法的同一个任务"：dump 的版本留下，补录的不许再进来
  const pairs = [
    ['67e993b1ac26bf29380a320b', '天降大礼 [PVP ZONE]', '天降大礼（PVP）'],
    ['5d25e29d86f7740a22516326', '生存者之路 -  雕鸮', '生存者之路 - 雕鸮'],
    ['5d25e44f86f77443e625e385', '猎人之路 - 蒸发密令 - 1', '猎人之路 - 蒸发密令'],
  ];
  for (const [id, dumpName, overlayName] of pairs) {
    const got = d.tasks.filter((t) => t.id === id).map((t) => t.name);
    assert.deepStrictEqual(got, [dumpName], `${id} 期望只留 dump 的「${dumpName}」，实际 ${JSON.stringify(got)}（补录的「${overlayName}」不该进来）`);
  }

  // 3) 名字比较要去空白：补录里「生存者之路 - 雕鸮」和 dump 的「生存者之路 -  雕鸮」只差一个空格
  const d2 = JSON.parse(JSON.stringify(dump));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qov2-'));
  const only = { tasks: [{ id: 'x-space', name: (dump.tasks.find((t) => t.id === '5d25e29d86f7740a22516326') || {}).name.replace(/\s+/g, ' ') }] };
  fs.writeFileSync(path.join(tmp, 'quests-overlay.json'), JSON.stringify(only));
  const r = questsData.applyQuestsOverlay(d2, tmp);
  assert.strictEqual(r.applied, 0, '只差空格的同名任务不该被当成新任务补录进来');
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('补录层合并：坏文件 / 缺文件静默跳过，不影响主数据', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qov-'));
  const d = JSON.parse(JSON.stringify(dump));
  // 缺文件
  let r = questsData.applyQuestsOverlay(d, dir);
  assert.strictEqual(r.applied, 0);
  // 坏文件
  fs.writeFileSync(path.join(dir, 'quests-overlay.json'), '{oops');
  r = questsData.applyQuestsOverlay(d, dir);
  assert.strictEqual(r.applied, 0, '坏 JSON 要静默跳过');
  assert.strictEqual(d.tasks.length, dump.tasks.length, '主数据不能被弄脏');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('补录层接线：app:// 协议口和 ensureQuestTasks 都要合并', () => {
  const main = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
  assert.match(main, /rel === 'data\/quests-dump\.json'/, 'app://data/quests-dump.json 要走合并后的响应');
  assert.match(main, /mergedQuests\(\)/, '协议口要用 mergedQuests()');
  assert.match(main, /mergedQuestsBuffer = null/, '任务快照每日重抓后要作废缓存');
  assert.ok(/function ensureQuestTasks\(\)[\s\S]*?applyQuestsOverlay/.test(main), '主进程任务表懒加载也要合补录');
  const qd = fs.readFileSync(path.join(ROOT, 'src', 'quests-data.js'), 'utf8');
  assert.match(qd, /function applyQuestsOverlay\(/, '合并函数应在 src/quests-data.js');
  // mergedQuests 与 mergedDump 同款：渲染层 app://data/quests-dump.json 拿到的必须是合并结果
  const mapJs = fs.readFileSync(path.join(ROOT, 'renderer', 'map.js'), 'utf8');
  assert.ok(mapJs.includes("fetch('app://data/quests-dump.json')"), '渲染层确实从协议口拿任务数据（口径变了这里要跟着改）');
});

test('补录数据体检：zones 的地图都有底图、坐标落在 bounds 内', () => {
  const mapById = new Map(mapsDump.maps.map((m) => [m.id, m]));
  let zones = 0;
  const problems = [];
  for (const t of overlay.tasks) {
    assert.ok(t.name && Array.isArray(t.objectives), `${t.name} 结构不对`);
    for (const m of t.maps || []) {
      assert.ok(mapById.has(m), `${t.name} 引用了没有底图的地图 ${m}`);
    }
    for (const o of t.objectives) {
      for (const z of o.zones || []) {
        zones++;
        const entry = mapById.get(z.map);
        if (!entry) { problems.push(`${t.name}: 未知地图 ${z.map}`); continue; }
        const d = entry.detail;
        const [[c1x, c1z], [c2x, c2z]] = d.bounds;
        const lo = Math.min(c1x, c2x), hi = Math.max(c1x, c2x);
        const zlo = Math.min(c1z, c2z), zhi = Math.max(c1z, c2z);
        if (z.x < lo - 50 || z.x > hi + 50 || z.z < zlo - 50 || z.z > zhi + 50) {
          problems.push(`${t.name} / ${o.text.slice(0, 16)}: (${z.x}, ${z.z}) 出界`);
        }
        for (const p of z.outline || []) {
          if (!Array.isArray(p) || p.length !== 2 || ![p[0], p[1]].every(Number.isFinite)) {
            problems.push(`${t.name} / ${o.text.slice(0, 16)}: outline 坏点 ${JSON.stringify(p)}`);
            break;
          }
        }
      }
    }
  }
  assert.ok(zones > 20, `落点数量异常（${zones}），抓取可能坏了`);
  assert.deepStrictEqual(problems, [], problems.join('\n'));
});

test('补录数据体检：用户点名的任务落点要落在正确地图上', () => {
  const t = overlay.tasks.find((x) => x.name === '圈地行动');
  assert.ok(t, '没有圈地行动');
  const lighthouse = '5704e4dad2720bb55b8b4567';
  assert.ok(t.maps.includes(lighthouse), '圈地行动应在灯塔');
  const withZones = t.objectives.filter((o) => o.zones.length);
  assert.strictEqual(withZones.length, 3, '三个装摄像头目标都要有落点');
  assert.ok(
    withZones.every((o) => o.zones.every((z) => z.map === lighthouse)),
    '落点必须都在灯塔'
  );
  // 物品：WIFI摄像头（5b4391a586f7745321235ab2），数量 3
  const cam = t.objectives.find((o) => o.itemIds.length);
  assert.ok(cam, '装摄像头目标要挂上物品 id');
  assert.strictEqual(cam.itemIds[0], '5b4391a586f7745321235ab2', '物品 id 应是 WIFI摄像头');
  assert.strictEqual(cam.itemTotal, 3, '数量应为 3');
  // 类型：plantItem 让「本图要带」能统计到
  assert.strictEqual(cam.type, 'plantItem', '带物品目标要用 plantItem 类型');
});
