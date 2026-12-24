'use strict';

/**
 * 「这件东西现在还缺不缺」—— 任务需求 / 藏身处需求（纯函数，便于单测）。
 *
 * 用途：OCR 查价浮窗里，识别出物品后除了价格，还要告诉玩家
 *   - 哪个任务要它、要几个、是不是必须"战局中找到"（FIR，卖商店就废了）
 *   - 哪个藏身处模块的哪一级要它、要几个
 * 这两个信息决定了"这件东西是该卖还是该留"。
 *
 * 数据来源（都是离线 dump）：
 *   - requirements-dump.json：modes.{regular|pve}[itemId] = [{name, traderName, count, foundInRaid}]
 *     （任务物品需求，带 FIR 标记；PVP/PVE 分开）
 *   - market-dump.json 的 hideout.modules：模块 -> 等级 -> requirements[{item, count, fir?}]
 *     （藏身处**也有**需要"战局中找到"的材料，dump 里带 fir:true，别当成不需要）
 */

const { foldText } = require('./search-fold');

/** 任务需求：返回 [{name, trader, count, fir}]（按需要数量降序，重的先说） */
function taskNeedsFor(dump, mode, itemId) {
  const modes = (dump && dump.modes) || {};
  const table = modes[mode] || modes.regular || {};
  const list = table[itemId];
  if (!Array.isArray(list)) return [];
  return list
    .filter((x) => x && x.name)
    .map((x) => ({
      name: String(x.name),
      // 带上物品 id：取消勾选某个次级目标时，要靠 (任务名, 物品 id) 精确干掉那一条需求，
      // 否则「酒瘾」里只取消了桶装纯净水，整个任务的四条需求都会跟着消失。
      itemId: String(itemId),
      trader: x.traderName ? String(x.traderName) : '',
      count: Number(x.count) || 0,
      fir: x.foundInRaid === true,
    }))
    .sort((a, b) => b.count - a.count);
}

/** 藏身处需求索引：itemId -> [{module, level, count, fir}]（启动时建一次，之后 O(1) 查） */
function buildHideoutIndex(modules) {
  const idx = new Map();
  for (const mod of modules || []) {
    const modName = String((mod && mod.normalizedName) || '');
    for (const lv of (mod && mod.levels) || []) {
      for (const req of (lv && lv.requirements) || []) {
        if (!req || !req.item) continue;
        const arr = idx.get(req.item);
        const entry = {
          module: modName,
          level: Number(lv.level) || 0,
          count: Number(req.count) || 0,
          // 藏身处升级材料也有"战局中找到"的要求（317 条需求里有 76 条），
          // 不带出来就等于把"必须带出"的东西当成"随便买一个就行"。
          fir: req.fir === true,
        };
        if (arr) arr.push(entry);
        else idx.set(req.item, [entry]);
      }
    }
  }
  // 每个物品内部按等级升序（先修低级的，玩家更容易用上）
  for (const arr of idx.values()) arr.sort((a, b) => a.level - b.level);
  return idx;
}

/** 藏身处需求：从索引里取（索引可能没有这个物品） */
function hideoutNeedsFor(index, itemId) {
  if (!index || !itemId) return [];
  return index.get(itemId) || [];
}

/**
 * 把三类需求压成"最多几条"的展示行 —— 浮窗很小，不能刷屏。
 *
 * `fir` 是**按全部需求**统计的「必须战局内带出」条数（不是只算列出来的那 3 条）：
 * 浮窗顶部要单独挂一条红色横幅（用户 2026-12-06：「需要战局内带出的需求条」）——
 * 埋在每行行尾的那四个小红字太小，一行里挤三条需求时基本看不见，
 * 而这恰恰是"卖错了就白跑一趟"的那种信息。
 *
 * `storyline` 是第三类（用户 2026-12-08）：剧情里要交的三种货币 + 必须战局内带出的物品。
 * 它和任务/藏身处是**两套进度**（剧情步骤打勾在剧情面板里），所以单独成一类，
 * 行首标签写「剧情」，免得和任务需求混在一起看。
 *
 * @returns {{rows: {kind:'task'|'hideout'|'storyline', text:string, fir:boolean}[], more: {tasks:number, hideout:number, storyline:number}, fir: {tasks:number, hideout:number, storyline:number, total:number}}}
 */
function summarizeNeeds(tasks, hideout, maxPerKind = 3, storyline = []) {
  const list = Array.isArray(tasks) ? tasks : [];
  const hlist = Array.isArray(hideout) ? hideout : [];
  const slist = Array.isArray(storyline) ? storyline : [];
  const rows = [];
  for (const t of list.slice(0, maxPerKind)) {
    rows.push({ kind: 'task', text: `${t.name} ×${t.count}`, fir: !!t.fir, name: t.name });
  }
  for (const h of hlist.slice(0, maxPerKind)) {
    rows.push({
      kind: 'hideout',
      text: `${h.name || h.module || '藏身处'} Lv${h.level} ×${h.count}`,
      fir: !!h.fir,
      // 收集页识物窗口点藏身处行要能定位到任务栏「藏身处」里的那一级（用户 2026-12-17）：
      // key 是模块的 normalizedName（medstation），level 是等级；显示名走 name（中文）。
      key: String(h.key || h.module || ''),
      level: Number(h.level) || 0,
    });
  }
  for (const s of slist.slice(0, maxPerKind)) {
    // 步骤标题太长会挤掉后面的数量，浮窗里只留「剧情名 · 第几步 ×几个」
    rows.push({ kind: 'storyline', text: `${s.story || '剧情'} · 第${s.step || 1}步 ×${s.count}`, fir: !!s.fir });
  }
  const firTasks = list.filter((t) => t && t.fir).length;
  const firHideout = hlist.filter((h) => h && h.fir).length;
  const firStory = slist.filter((s) => s && s.fir).length;
  return {
    rows,
    more: {
      tasks: Math.max(0, list.length - maxPerKind),
      hideout: Math.max(0, hlist.length - maxPerKind),
      storyline: Math.max(0, slist.length - maxPerKind),
    },
    fir: {
      tasks: firTasks,
      hideout: firHideout,
      storyline: firStory,
      total: firTasks + firHideout + firStory,
    },
  };
}

/**
 * 藏身处需求按"玩家当前建到的等级"过滤：**已经建好的等级不再提示**。
 *
 * @param {Array<{module:string, level:number, count:number}>} list hideoutNeedsFor 的结果
 *        （module 必须是 normalizedName，比如 medstation —— 不是中文名）
 * @param {object} levels 设置里的 `hideoutLevels`：{ medstation: 2, workbench: 3 }
 *        0 / 缺省 = 没建（这个模块的所有等级都还缺，全列出来 = 老行为）
 * @returns {Array} 过滤后的列表（原数组不动）
 */
function filterHideoutNeeds(list, levels) {
  const arr = Array.isArray(list) ? list : [];
  const lv = levels && typeof levels === 'object' ? levels : {};
  return arr.filter((h) => {
    if (!h) return false;
    const cur = Number(lv[h.module]);
    // 没设置过 / 设成 0：保持"全都提示"的老行为，别因为没填就一片空白
    if (!Number.isFinite(cur) || cur <= 0) return true;
    return Number(h.level) > cur;
  });
}

/**
 * `再创新高！- 4（PVE）` -> `再创新高！- 4`。
 * requirements-dump 的 PVE 表里有 4 条任务名带「（PVE）」后缀，而任务库里不带 ——
 * 不做这一步，这 4 个任务做完了还会在浮窗里挂着"该留还是该卖"。
 */
function stripModeSuffix(name) {
  return String(name == null ? '' : name).replace(/[(（]\s*PVE\s*[)）]\s*$/i, '').trim();
}

/**
 * 任务需求按"已完成的任务"过滤：做完的任务不该再提醒"该留还是该卖"，
 * 更不该在浮窗里挂一句「需战局内带出」（那个 FIR 标记就是给还在做的任务看的）。
 *
 * @param {Array<{name:string}>} list taskNeedsFor 的结果
 * @param {Set<string>} doneNames 已完成任务的**折叠后**名字（foldText）
 * @returns {Array} 过滤后的列表（原数组不动）
 */
function filterTaskNeeds(list, doneNames) {
  const arr = Array.isArray(list) ? list : [];
  if (!doneNames || !doneNames.size) return arr;
  return arr.filter((t) => {
    if (!t) return false;
    if (doneNames.has(foldText(t.name))) return false;
    // 名字带模式后缀时去掉再比一次（同一个任务在 PVE 需求表里多一个「（PVE）」）
    const bare = stripModeSuffix(t.name);
    if (bare && bare !== t.name && doneNames.has(foldText(bare))) return false;
    return true;
  });
}

/**
 * 干掉"用户取消勾选的次级目标"对应的需求。
 * pairs 是 `${foldText(任务名)}|${物品id}` 的集合，由主进程从 hiddenObjectives 反查出来。
 * 只按任务名过滤会误伤同任务的其它物品（酒瘾里取消水 ≠ 取消伏特加）。
 */
function filterHiddenObjectiveNeeds(list, pairs) {
  const arr = Array.isArray(list) ? list : [];
  if (!pairs || !pairs.size) return arr;
  return arr.filter((t) => {
    if (!t) return false;
    return !pairs.has(foldText(t.name) + '|' + String(t.itemId || ''));
  });
}

module.exports = {
  taskNeedsFor,
  filterHiddenObjectiveNeeds,
  buildHideoutIndex,
  hideoutNeedsFor,
  summarizeNeeds,
  filterHideoutNeeds,
  filterTaskNeeds,
};
