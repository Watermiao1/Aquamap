'use strict';

/**
 * 任务 id 别名表：把「同一个任务的另一个 id」折回任务库里那条。
 *
 * ## 为什么需要（用户 2026-12-09：「结尾带着 (PVP) 的任务不会日志自动识别接取与完成」）
 *
 * 塔科夫从 0.16 起把一部分任务**按游戏模式拆成了两套独立任务**：PVP 一套、PVE 一套，
 * **名字一样、内容一样，但 BSG 给了两个完全不同的 24 位 id**。实测（2026-12-09 对比
 * `json.tarkov.dev/regular/tasks` 与 `/pve/tasks`，按 wikiLink 配对）：
 *
 *   配对成功 494 条：其中 471 条两边 id 相同，**23 条 id 分叉**。
 *   例子：
 *     Create_a_Distraction_-_Part_2
 *       regular(PVP) 66058cbf2f19c31a5a1337ec  ← data/quests-dump.json 里只有这个
 *       pve          68341d7d7559f4e6d50bc0db  ← 玩家在 PVE 里接/完成时，日志里是这个
 *
 * `tools/fetch-quests.js` 只抓 `/regular`，所以任务库里**只有 PVP 那套 id**。
 * 玩家在 PVE 模式做同名任务时，日志里的 id 在库里查不到 →
 * `renderer/map.js#applyQuestLogProgress` 的 `known` 集合把它**静默丢掉** →
 * 界面既不勾「已接取」也不标「已完成」，而且 app.log 里一个字都没有。
 * 用户看到的表象就是「带（PVP）后缀的任务不识别」—— 其实不是后缀的锅，
 * 是这批任务恰好就是 id 分叉的那 23 个。
 *
 * ## 数据从哪来
 *
 * `tools/fetch-quest-alias.js` 生成 `data/quest-id-alias.json`，
 * 形如 `{ "alias": { "<pveId>": "<regularId>" } }`，跟着任务库每天自动刷新。
 * 只写「分叉」的那些，471 条同 id 的没必要占地方。
 *
 * ## 为什么不在 dump 里加 PVE 副本
 *
 * 那会让任务列表凭空多出 502 条重复项（471 条完全同名），筛选/计数/剧情连线全乱。
 * 折成别名对界面零影响：PVE 的事件直接落到已有那条任务上。
 */

/** 别名文件名（在 data/ 下） */
const ALIAS_FILE = 'quest-id-alias.json';

/**
 * 把 `data/quest-id-alias.json` 的内容编成查找表。
 *
 * 容忍各种脏数据：文件不存在 / 是 null / `alias` 不是对象 / 值是空串 —— 一律当没有别名，
 * 让调用方退化成"原样返回"。**绝不能因为别名表坏了就不识别任务。**
 *
 * @param {object|null|undefined} doc
 * @returns {Map<string,string>} 小写 id -> 小写 id
 */
function aliasIndexOf(doc) {
  const out = new Map();
  const src = doc && typeof doc === 'object' ? doc.alias : null;
  if (!src || typeof src !== 'object') return out;
  for (const from of Object.keys(src)) {
    const a = String(from || '').trim().toLowerCase();
    const b = String(src[from] || '').trim().toLowerCase();
    // 自指（a === b）没必要存；空的也跳过
    if (!a || !b || a === b) continue;
    out.set(a, b);
  }
  return out;
}

/**
 * 把日志里的任务 id 折成任务库里的 id。
 *
 * 只做**一层**映射，不递归 —— 别名表是由"PVE id -> regular id"生成的单向表，
 * 递归反而可能在表被写坏（A->B, B->A）时死循环。
 *
 * @param {Map<string,string>|null|undefined} index `aliasIndexOf()` 的结果
 * @param {string} id 日志里的任务 id
 * @returns {string} 任务库里的 id（没有别名时原样返回，统一小写）
 */
function resolveQuestId(index, id) {
  const key = String(id || '').trim().toLowerCase();
  if (!key || !index || typeof index.get !== 'function') return key;
  return index.get(key) || key;
}

module.exports = { ALIAS_FILE, aliasIndexOf, resolveQuestId };
