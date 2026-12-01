'use strict';

/**
 * 藏身处设施等级 + OCR 浮窗需求过滤。
 *
 * 用户要的两件事：
 *   1. 能设置藏身处各设施的等级 —— 已经建好的等级不该再在查价浮窗里提示要什么材料；
 *   2. 做完的任务不该再提示「需战局内带出」（那一行整体消失，因为任务已经不需要这件东西了）。
 *
 * 这一层的错法非常隐蔽：浮窗照常弹、价格照常显示，只是多/少一行提示，
 * 而玩家正是靠那一行决定"这件 FIR 物品卖不卖"。所以既验纯函数，也拿真 dump 冒烟。
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const {
  buildHideoutIndex, hideoutNeedsFor, filterHideoutNeeds, filterTaskNeeds, summarizeNeeds,
} = require('../src/ocr-needs');
// doneNames 是主进程用 foldText 折叠过的集合，测试里也必须走同一条路，
// 否则手写 '！' 这种全角字符会和折叠后的 '!' 对不上（我第一版就是这么写错的）。
const { foldText } = require('../src/search-fold');
const foldAll = (arr) => new Set(arr.map(foldText));

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf-8');
const readJson = (p) => JSON.parse(read(p));

/** 抠出一个顶层函数的源码（到下一个行首 `}` 为止）—— 用来把断言限定在函数体内 */
function fnBody(src, name) {
  const start = src.indexOf(`function ${name}(`);
  if (start < 0) return '';
  const end = src.indexOf('\n}', start);
  return end < 0 ? src.slice(start) : src.slice(start, end);
}

test('藏身处需求按当前等级过滤：只留还没建到的那几级', () => {
  const list = [
    { module: 'medstation', level: 1, count: 1 },
    { module: 'medstation', level: 2, count: 2 },
    { module: 'medstation', level: 3, count: 5 },
    { module: 'workbench', level: 2, count: 4 },
  ];
  // 医疗站建到 2 级：只剩 3 级要的材料；工作台没填 -> 照常提示
  const out = filterHideoutNeeds(list, { medstation: 2 });
  assert.deepStrictEqual(out.map((h) => `${h.module}@${h.level}`), ['medstation@3', 'workbench@2']);
  // 全部建满：什么都不提示
  assert.deepStrictEqual(filterHideoutNeeds(list, { medstation: 3, workbench: 2 }), []);
  // 没设置过 / 设成 0 / 传了垃圾：保持"全都提示"的老行为（别因为没填就一片空白）
  assert.strictEqual(filterHideoutNeeds(list, {}).length, 4);
  assert.strictEqual(filterHideoutNeeds(list, { medstation: 0 }).length, 4);
  assert.strictEqual(filterHideoutNeeds(list, null).length, 4);
  assert.strictEqual(filterHideoutNeeds(list, 'oops').length, 4);
  // 不改原数组（调用方可能复用）
  assert.strictEqual(list.length, 4);
});

test('任务需求按已完成任务过滤：做完的任务整行消失（连「需战局内带出」一起）', () => {
  const tasks = [
    { name: '惩罚者 - 3', trader: 'Prapor', count: 7, fir: true },
    { name: '卫生标准 - 2', trader: 'Therapist', count: 3, fir: true },
  ];
  // 名字比较用折叠后的文本：全角括号/空格/大小写都不影响
  const done = foldAll(['惩罚者 - 3']);
  const out = filterTaskNeeds(tasks, done);
  assert.deepStrictEqual(out.map((t) => t.name), ['卫生标准 - 2']);
  // 空集合 / 没传：原样返回（老存档没有 quests.done）
  assert.strictEqual(filterTaskNeeds(tasks, new Set()).length, 2);
  assert.strictEqual(filterTaskNeeds(tasks, null).length, 2);
});

test('需求表里带「（PVE）」后缀的任务名，也能被同名（不带后缀）的已完成任务滤掉', () => {
  // requirements-dump 的 PVE 表里有 4 条任务名多了个「（PVE）」后缀，任务库里不带。
  // 只按原名比对，这 4 个任务做完了还会在浮窗里挂着"该留还是该卖"。
  const tasks = [
    { name: '再创新高！- 4（PVE）', trader: 'Prapor', count: 4, fir: true },
    { name: '迟来的奖励（PVE）', trader: 'Therapist', count: 1, fir: false },
    { name: '卫生标准 - 2', trader: 'Therapist', count: 3, fir: true },
  ];
  const done = foldAll(['再创新高！- 4', '迟来的奖励']);
  assert.deepStrictEqual(filterTaskNeeds(tasks, done).map((t) => t.name), ['卫生标准 - 2']);
  // 半角括号也要认（dump 有可能换写法），大小写同样折叠
  assert.deepStrictEqual(
    filterTaskNeeds([{ name: '迟来的奖励 (pve)', count: 1 }], done).map((t) => t.name),
    [],
  );
  // 名字本身就以 PVE 结尾但不是后缀的，不能被误删：'PVE' 前面没有括号
  const keep = [{ name: '测试 PVE', count: 1 }];
  assert.strictEqual(filterTaskNeeds(keep, foldAll(['测试'])).length, 1, '不该把「测试 PVE」当成「测试」');
});

test('真实数据冒烟：PVE 表里那几条带后缀的任务，做完之后需求真的消失了', () => {
  const dump = readJson('data/requirements-dump.json');
  // 从 dump 自己找带后缀的名字，别把名字写死在测试里（数据更新时会失效）
  const suffixed = new Set();
  for (const list of Object.values(dump.modes.pve || {})) {
    for (const t of list || []) if (t && /[(（]\s*PVE\s*[)）]\s*$/i.test(t.name)) suffixed.add(t.name);
  }
  assert.ok(suffixed.size > 0, 'PVE 表里一条带后缀的任务都没有了？数据变了就删掉这条断言');

  for (const name of suffixed) {
    const bare = name.replace(/[(（]\s*PVE\s*[)）]\s*$/i, '').trim();
    const tasks = [{ name, trader: '', count: 1, fir: true }];
    assert.deepStrictEqual(
      filterTaskNeeds(tasks, foldAll([bare])).map((t) => t.name), [],
      `「${name}」做完之后还挂在浮窗里（应为「${bare}」）`,
    );
  }
});

test('过滤后汇总的「还有 N 个任务要它」也要跟着变（否则数字对不上）', () => {
  const tasks = [
    { name: 'A', count: 1, fir: true },
    { name: 'B', count: 1, fir: true },
    { name: 'C', count: 1, fir: true },
    { name: 'D', count: 1, fir: true },
  ];
  const kept = filterTaskNeeds(tasks, new Set(['a', 'b']));
  const s = summarizeNeeds(kept, [], 1);
  assert.strictEqual(s.rows.length, 1);
  assert.strictEqual(s.more.tasks, 1, '剩下 2 条，展示 1 条 -> 还有 1 条');
});

test('真实数据冒烟：某件被多级藏身处需求的物品，建到 N 级后提示会变少', () => {
  const market = readJson('data/market-dump.json');
  const idx = buildHideoutIndex((market.hideout && market.hideout.modules) || []);
  // 找一件"同一个模块有多级需求"的物品（最能体现过滤效果）
  let picked = null;
  for (const [item, list] of idx) {
    const byModule = new Map();
    for (const h of list) byModule.set(h.module, (byModule.get(h.module) || 0) + 1);
    for (const [mod, n] of byModule) {
      if (n >= 2) { picked = { item, mod, list }; break; }
    }
    if (picked) break;
  }
  assert.ok(picked, 'market-dump 里居然没有"同一模块多级需求"的物品？数据变了？');
  const before = filterHideoutNeeds(hideoutNeedsFor(idx, picked.item), {});
  const cur = Math.min(...before.filter((h) => h.module === picked.mod).map((h) => h.level));
  const after = filterHideoutNeeds(hideoutNeedsFor(idx, picked.item), { [picked.mod]: cur });
  assert.ok(after.length < before.length, `建到 Lv${cur} 之后提示应该变少`);
  assert.ok(after.every((h) => h.module !== picked.mod || h.level > cur), '已建好的等级还在提示');
});

test('主进程接线：设置字段有默认值、会被校验、IPC 提供设施清单', () => {
  const main = read('main.js');
  // 等级按模式分开存（用户 2026-11-12："PVP/PVE/PVPS 的…藏身处等级分开处理"）
  assert.match(main, /hideoutLevelsByMode:\s*\{ regular: \{\}, pve: \{\}, pvps: \{\} \}/,
    '默认配置里没有 hideoutLevelsByMode（三个模式各一份）');
  assert.match(main, /merged\.hideoutLevelsByMode = out/, 'loadSettings 没有校验 hideoutLevelsByMode');
  assert.match(main, /filterHideoutNeeds\(hideoutRaw, hideoutSlice\(settings, currentGameMode\(\)\)\)/,
    'needsOfItem 没有按当前模式的设施等级过滤（注意必须先过滤再翻中文名）');
  assert.match(main, /filterTaskNeeds\(taskNeedsFor\(reqDump, mode, itemId\), doneTaskNames\(\)\)/,
    'needsOfItem 没有按已完成任务过滤');
  assert.match(main, /function doneTaskNames\(/, '缺 doneTaskNames');
  // 已完成任务也按模式取（PVP 做完的在 PVE 里可能还没做）
  assert.match(main, /const ids = questSlice\(settings, currentGameMode\(\)\)\.done;/,
    'doneTaskNames 没按当前模式取已完成任务');
  assert.match(main, /ipcMain\.handle\('hideout:facilities'/, '没有给渲染层提供设施清单');
  // 清单要带中文名与最高等级（下拉框按它生成）
  assert.match(main, /function hideoutFacilityList\(/, '缺 hideoutFacilityList');
  assert.match(read('preload.js'), /hideoutFacilities: \(\) => ipcRenderer\.invoke\('hideout:facilities'\)/,
    'preload 没有暴露 hideoutFacilities');
});

test('资料库的钥匙详情也按同一套规则过滤（不能只有浮窗过滤、点进去又劝你留）', () => {
  const main = read('main.js');
  const body = fnBody(main, 'keyInfo');
  assert.ok(body, '找不到 keyInfo');
  // 任务需求：做完的不再提示（需求表只有 regular/pve 两套，PVPS 走 recipeMode，见 src/game-mode.js）
  assert.match(body, /tasks:\s*reqDump \? filterTaskNeeds\(taskNeedsFor\(reqDump, recipeMode\(mode\), id\), doneTaskNames\(\)\)/,
    'keyInfo 的任务需求没按已完成过滤');
  // 藏身处需求：建到的不再提示，且必须是「先过滤（normalizedName）再翻中文名」
  assert.match(body, /filterHideoutNeeds\(hideoutNeedsFor\(hideoutNeedIndex, id\), hideoutSlice\(settings, currentGameMode\(\)\)\)/,
    'keyInfo 的藏身处需求没按当前模式的设施等级过滤');
  assert.match(body, /\.map\(\(h\) => \(\{ \.\.\.h, module: hideoutName\(h\.module\) \}\)\)/,
    'keyInfo 必须在过滤之后再翻中文名（反了就永远匹配不上）');
});

test('渲染层接线：设置页有等级下拉框，改了立刻写进配置（按模式分开存）', () => {
  const html = read('renderer/map.html');
  assert.match(html, /id="set-hideout-levels"/, '设置页没有藏身处设施等级的容器');
  const js = read('renderer/map.js');
  assert.match(js, /async function renderHideoutLevels\(/, '缺 renderHideoutLevels');
  assert.match(js, /api\.setConfig\(\{ hideoutLevelsByMode: all \}\)/, '改等级没有写进配置');
  // 不能走 mergeSettings：它对子对象是合并，删掉的键会留下来，"改成未建"永远生效不了
  assert.match(js, /state\.cfg = \{ \.\.\.\(state\.cfg \|\| \{\}\), hideoutLevelsByMode: all \}/,
    '写 hideoutLevelsByMode 用了合并语义（删掉的设施会残留）');
  // 只改当前模式那一份，另外两个模式必须原样带回去（主进程对它是整体替换）
  assert.match(js, /const mode = hideoutMode\(\);/,
    'saveHideoutLevel 没按模式分片（会把三个模式写成同一份）');
  assert.match(js, /renderHideoutLevels\(\);/, 'openSettings 没有渲染等级下拉框');
});
