'use strict';

/**
 * 任务物品需求的两处修正（用户 2026-11-21）。
 *
 *  1. 「恶意环伺」没写物品需求：两个 mark 目标要拿信号干扰器去标记信号源，
 *     上游 objectives[].items 是空的（wiki 写着「信号干扰器 × 2」）。
 *     -> mark 类型纳入「本图要带」+ 补丁层给这两个目标补上物品。
 *  2. 「愿者上钩」金项链数量不对：每个目标要埋 3 条、合计 6 条，
 *     上游 items 只是 id 数组，数量在 count 上，以前按"几种物品"算成了 2 条。
 *     -> itemTotal = items.length × count。
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf-8');

test('真实数据：两个任务的物品需求数量都对', async () => {
  const { questBringList } = await import('../renderer/common/quest-filter.js');
  // 注意：quests-dump.json 会被自动更新覆盖（恶意环伺上游就是缺物品），
  // 所以要看**合并补录之后**的任务库 —— 那才是界面/OCR 实际用的那份。
  const { applyQuestsOverlay } = require('../src/quests-data');
  const dump = JSON.parse(read('data/quests-dump.json'));
  applyQuestsOverlay(dump, path.join(ROOT, 'data'));
  const econ = JSON.parse(read('data/economy-dump.json'));
  const nameOf = (id) => {
    const it = econ.items.find((x) => x.id === id);
    return it ? it.name : id;
  };
  const find = (id) => dump.tasks.find((t) => t.id === id);

  // 恶意环伺：信号干扰器 × 2（两个信号源各一个）
  const ill = questBringList(find('5ac3467986f7741d6224abc2'), nameOf);
  const sig = ill.items.find((i) => i.name === '信号干扰器');
  assert.ok(sig, '恶意环伺还是没有物品需求');
  assert.strictEqual(sig.count, 2, `恶意环伺的信号干扰器应该是 2 个，实际 ${sig.count}`);

  // 愿者上钩：金项链 × 6（海关 3 + 森林 3）
  const chum = questBringList(find('5b4795fb86f7745876267770'), nameOf);
  const gold = chum.items.find((i) => i.name === '金项链');
  assert.ok(gold, '愿者上钩没有金项链需求');
  assert.strictEqual(gold.count, 6, `愿者上钩的金项链应该是 6 条，实际 ${gold.count}`);
});

test('mark 类型纳入「本图要带」，且不会误伤其它标记目标', async () => {
  const { questBringList } = await import('../renderer/common/quest-filter.js');
  const { applyQuestsOverlay } = require('../src/quests-data');
  const dump = JSON.parse(read('data/quests-dump.json'));
  applyQuestsOverlay(dump, path.join(ROOT, 'data'));
  const econ = JSON.parse(read('data/economy-dump.json'));
  const nameOf = (id) => {
    const it = econ.items.find((x) => x.id === id);
    return it ? it.name : id;
  };
  // 现存 73 个 mark 目标里绝大多数没有 items：它们只能靠文案补 MS2000，不能凭空多出物品
  let markCount = 0;
  let withItems = 0;
  for (const t of dump.tasks) {
    for (const o of t.objectives || []) {
      if (o.type !== 'mark') continue;
      markCount++;
      if ((o.itemIds || []).length) withItems++;
      const list = questBringList({ objectives: [o] }, nameOf);
      // 没有结构化物品的 mark 目标，最多只会补 MS2000 / 摄像头，绝不能冒出别的货物
      for (const it of list.items) {
        assert.ok(/MS2000|指示器|标记器|摄像头|信号干扰器/.test(it.name),
          `mark 目标凭空多了物品：${t.name} / ${it.name}`);
      }
    }
  }
  assert.ok(markCount > 60, `mark 目标数异常：${markCount}`);
  assert.ok(withItems >= 2, '恶意环伺的两个 mark 目标没有物品');
});

test('抓取脚本：itemTotal 按「物品数 × 数量」算，不是「几种物品」', () => {
  const js = read('tools/fetch-quests.js');
  assert.match(js, /itemTotal: \(o\.items \|\| \[\]\)\.length \* \(Number\(o\.count\) \|\| 1\)/,
    'itemTotal 又按数组长度算了（愿者上钩会退回 2 条）');
});

test('补丁层：能按 id 改已有任务的字段，且不把 _note 塞进任务', async () => {
  const { applyQuestsOverlay } = require('../src/quests-data');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qpatch-'));
  fs.writeFileSync(path.join(dir, 'quests-overlay.json'), JSON.stringify({
    tasks: [],
    patches: {
      T1: {
        _note: '给人看的说明',
        objectives: { O1: { itemIds: ['X'], itemTotal: 3 } },
      },
    },
  }));
  const dump = { tasks: [{ id: 'T1', name: '任务一', objectives: [{ id: 'O1', type: 'plantItem', itemIds: [], itemTotal: 0 }] }] };
  const r = applyQuestsOverlay(dump, dir);
  assert.strictEqual(r.patched, 1, '补丁没生效');
  assert.deepStrictEqual(dump.tasks[0].objectives[0].itemIds, ['X']);
  assert.strictEqual(dump.tasks[0].objectives[0].itemTotal, 3);
  assert.ok(!('_note' in dump.tasks[0]), '_note 被塞进任务对象了');
});

test('仓库里的补丁数据：两个任务都在，且指向真实物品 id', () => {
  const ov = JSON.parse(read('data/quests-overlay.json'));
  const econ = JSON.parse(read('data/economy-dump.json'));
  const ids = new Set(econ.items.map((i) => i.id));
  assert.ok(ov.patches && ov.patches['5ac3467986f7741d6224abc2'], '恶意环伺的补丁没了');
  assert.ok(ov.patches['5b4795fb86f7745876267770'], '愿者上钩的补丁没了');
  for (const [tid, p] of Object.entries(ov.patches)) {
    for (const [oid, patch] of Object.entries(p.objectives || {})) {
      for (const id of patch.itemIds || []) {
        assert.ok(ids.has(id), `${tid}/${oid} 指向了不存在的物品 ${id}`);
      }
    }
  }
});
