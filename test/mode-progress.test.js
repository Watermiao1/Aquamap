'use strict';

/**
 * 任务进度 / 藏身处等级按模式分开存（PVP / PVE / PVPS 三份独立存档）。
 *
 * 用户原话（2026-11-12）："还有，PVPS，PVP，PVE的任务和藏身处等级分开处理"。
 *
 * 为什么值得一个专门的测试文件：这不是"多存一个字段"，而是**一条数据边界**。
 * 混在一起的表现很隐蔽 —— 在 PVE 里做完的任务，切回 PVP 也画成已完成；
 * 在 PVP 取消勾选，PVE 那边一起没了。数据形状一旦回退，界面不会报错，只会"看着不对"。
 *
 * 两边各一套实现，必须逐条对齐：
 *   主进程  src/game-mode.js        （CJS，只读：questSlice / hideoutSlice / migrateLegacyProgress）
 *   渲染层  renderer/common/quest-progress.js（ESM，读写：progressOf / serializeByMode / checkedOf）
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf-8');
const gm = require('../src/game-mode');

const MODES = ['regular', 'pve', 'pvps'];

test('主进程：questSlice 按模式取，缺字段兜成空数组', () => {
  const settings = {
    quests: {
      byMode: {
        regular: { checked: ['a'], done: ['b'], doneSkip: [], ignored: ['c'] },
        pve: { checked: ['x'], done: ['y'], doneSkip: ['z'], ignored: [] },
      },
    },
  };
  assert.deepStrictEqual(gm.questSlice(settings, 'regular'), { checked: ['a'], done: ['b'], doneSkip: [], ignored: ['c'] });
  assert.deepStrictEqual(gm.questSlice(settings, 'pve'), { checked: ['x'], done: ['y'], doneSkip: ['z'], ignored: [] });
  // pvps 没存过：四个字段都得是空数组（不然下游 .length / forEach 会炸）
  assert.deepStrictEqual(gm.questSlice(settings, 'pvps'), { checked: [], done: [], doneSkip: [], ignored: [] });
  // 认不出的模式 -> regular
  assert.deepStrictEqual(gm.questSlice(settings, 'nope'), gm.questSlice(settings, 'regular'));
  // 完全没有配置
  assert.deepStrictEqual(gm.questSlice(null, 'pve'), { checked: [], done: [], doneSkip: [], ignored: [] });
});

test('主进程：hideoutSlice 按模式取，只留 1~n 的正整数等级', () => {
  const settings = { hideoutLevelsByMode: { regular: { medstation: 2, workbench: 0 }, pve: { medstation: 5 } } };
  assert.deepStrictEqual(gm.hideoutSlice(settings, 'regular'), { medstation: 2 });
  assert.deepStrictEqual(gm.hideoutSlice(settings, 'pve'), { medstation: 5 });
  assert.deepStrictEqual(gm.hideoutSlice(settings, 'pvps'), {});
  // 坏数据（字符串 / 负数 / null）一律不进
  assert.deepStrictEqual(gm.hideoutSlice({ hideoutLevelsByMode: { pve: { a: 'x', b: -3, c: null, d: '4' } } }, 'pve'), { d: 4 });
});

test('老存档迁移：顶层进度挂到"当前模式"名下，老字段删掉，别的模式不动', () => {
  const settings = {
    quests: {
      checked: ['old1'],
      done: ['old2'],
      doneSkip: [],
      ignored: ['old3'],
      // 用户可能已经用过新模式（两个字段并存）：已有的那份不能被覆盖
      byMode: { pve: { checked: ['pve-keep'], done: [], doneSkip: [], ignored: [] } },
      opacity: 0.48,
    },
    hideoutLevels: { medstation: 3 },
    hideoutLevelsByMode: { pve: { medstation: 1 } },
  };
  assert.strictEqual(gm.migrateLegacyProgress(settings, 'pve'), true, '有老数据就该报告改动过');

  // 老字段清掉
  assert.ok(!('checked' in settings.quests), '顶层 checked 没删');
  assert.ok(!('done' in settings.quests), '顶层 done 没删');
  assert.ok(!('ignored' in settings.quests), '顶层 ignored 没删');
  assert.ok(!('hideoutLevels' in settings), '顶层 hideoutLevels 没删');

  // 挂到 pve，但**已有的非空字段优先**（pve-keep 不能被 old1 顶掉）
  assert.deepStrictEqual(settings.quests.byMode.pve.checked, ['pve-keep'], '已经存在的 pve 勾选被老数据覆盖了');
  assert.deepStrictEqual(settings.quests.byMode.pve.done, ['old2'], '空着的字段应该接住老数据');
  assert.deepStrictEqual(settings.quests.byMode.pve.ignored, ['old3']);
  assert.deepStrictEqual(settings.hideoutLevelsByMode.pve, { medstation: 1 }, '已有的 pve 等级被覆盖了');

  // UI 偏好不能丢
  assert.strictEqual(settings.quests.opacity, 0.48);

  // 幂等：再跑一次什么都不做
  assert.strictEqual(gm.migrateLegacyProgress(settings, 'pve'), false, '第二次迁移不该再有改动');
});

test('老存档迁移：PVE 玩家不会被挂到 PVP 名下', () => {
  const settings = { quests: { checked: ['q1'], done: [], doneSkip: [], ignored: [] } };
  gm.migrateLegacyProgress(settings, 'pvps');
  assert.deepStrictEqual(gm.questSlice(settings, 'pvps').checked, ['q1']);
  assert.deepStrictEqual(gm.questSlice(settings, 'regular').checked, [], 'PVP 那份被污染了');
  assert.deepStrictEqual(gm.questSlice(settings, 'pve').checked, []);
});

test('渲染层：三份进度互不串味（Set 读写 + 序列化往返）', async () => {
  const P = await import('../renderer/common/quest-progress.js');
  const cfg = {
    byMode: {
      regular: { checked: ['a'], done: [], doneSkip: [], ignored: [] },
      pve: { checked: ['b'], done: ['b2'], doneSkip: [], ignored: [] },
    },
  };
  const all = P.loadProgressByMode(cfg);
  assert.deepStrictEqual([...all.regular.checked], ['a']);
  assert.deepStrictEqual([...all.pve.checked], ['b']);
  assert.deepStrictEqual([...all.pvps.checked], [], '没存过的模式必须是空的，不能继承别的模式');

  // 在 pve 里勾一个：只有 pve 变
  all.pve.checked.add('new');
  const out = P.serializeByMode(all);
  assert.deepStrictEqual(out.pve.checked, ['b', 'new']);
  assert.deepStrictEqual(out.regular.checked, ['a'], 'pve 的改动漏到 regular 了');
  assert.deepStrictEqual(out.pvps.checked, []);
  // 四个字段都要写（少一个就丢一类状态）
  for (const m of MODES) {
    assert.deepStrictEqual(Object.keys(out[m]).sort(), ['checked', 'done', 'doneSkip', 'ignored']);
  }
});

test('渲染层：缺字段 / 坏数据 / 未知模式都兜住', async () => {
  const P = await import('../renderer/common/quest-progress.js');
  for (const bad of [null, undefined, {}, { byMode: null }, { byMode: { pve: 'oops' } }]) {
    const p = P.progressOf(bad, 'pve');
    assert.ok(p.checked instanceof Set && p.checked.size === 0, `坏配置 ${JSON.stringify(bad)} 没兜成空集合`);
  }
  assert.strictEqual(P.normMode('PVPS'), 'regular', '大小写不同就当认不出 -> regular（和 modeLabel 一致）');
  assert.strictEqual(P.normMode('pvps'), 'pvps');
  assert.deepStrictEqual(P.checkedOf({ byMode: { pve: { checked: ['x'] } } }, 'pve'), ['x']);
  assert.deepStrictEqual(P.checkedOf({ byMode: {} }, 'pve'), []);
});

test('接线：主进程各消费口都按"当前模式"取进度', () => {
  const main = read('main.js');
  // 只认 state.gameMode，别再各写一份兜底（三处不一致 = 三处不同步）
  assert.match(main, /function currentGameMode\(\) \{\s*return isMode\(state\.gameMode\) \? state\.gameMode : 'regular';/,
    '没有 currentGameMode()');
  assert.match(main, /const ids = questSlice\(settings, currentGameMode\(\)\)\.done;/, 'doneTaskNames 没按模式取');
  assert.match(main, /filterHideoutNeeds\(hideoutRaw, hideoutSlice\(settings, currentGameMode\(\)\)\)/, 'needsOfItem 没按模式取藏身处等级');
  assert.match(main, /room\.sendQuests\(questSlice\(settings, currentGameMode\(\)\)\.checked\)/, 'pushQuests 没按模式取勾选');
  // 判定出模式之后要迁移老存档（不然老用户升级后进度全丢）
  assert.match(main, /if \(migrateLegacyProgress\(settings, r\.mode\)\)/, 'refreshGameMode 没有迁移老存档');
});

test('接线：渲染层切模式会换集合并重画（列表/任务线/藏身处下拉）', () => {
  const js = read('renderer/map.js');
  assert.match(js, /function applyQuestProgress\(mode\)/, '没有 applyQuestProgress');
  assert.match(js, /quest\.checked = p\.checked;/, 'applyQuestProgress 没换 checked');
  assert.match(js, /questLine\.done = p\.done;/, 'applyQuestProgress 没换 done');
  assert.match(js, /questLine\.skip = p\.doneSkip;/, 'applyQuestProgress 没换 doneSkip');
  assert.match(js, /questLine\.ignored = p\.ignored;/, 'applyQuestProgress 没换 ignored');
  // 切模式要把地图上的任务点/图例/底栏一起重画 —— 只换集合的话界面还停在旧模式
  const body = js.slice(js.indexOf('function applyQuestMode'), js.indexOf('function initQuests'));
  assert.match(body, /refreshQuests\(\)/, '切模式没重画任务列表与地图标记');
  assert.match(body, /qlRender\(\)/, '切模式没重画任务线弹窗');
  assert.match(body, /renderHideoutLevels\(\)/, '切模式没重画藏身处等级下拉');
  // 藏身处按模式分片
  assert.match(js, /function hideoutMode\(\)/, '没有 hideoutMode()');
  assert.match(js, /const mode = hideoutMode\(\);/, 'saveHideoutLevel 没按模式分片');
});

test('接线：雷达读当前模式的勾选（否则主图和雷达画的不是同一批任务）', () => {
  const mm = read('renderer/minimap.js');
  assert.match(mm, /import \{ checkedOf \} from '\.\/common\/quest-progress\.js'/, '雷达没引入 checkedOf');
  assert.match(mm, /checked: checkedOf\(q, s\.gameMode\)/, '雷达没按模式取勾选');
});
