'use strict';

/**
 * 「赛季（战斗通行证）文件」整类剔除。
 *
 * ## 背景（用户 2026-12-09：「赛季文件没用了，删除」）
 *
 * 塔科夫的战斗通行证（Battle Pass）赛季里有一套收集品：PMC 个人档案 / 财务文件 /
 * 项目文件 / 蓝图与技术文档 / 测试文档 / 员工文档 / 医疗文件 / 技术文档 / 秘密文件，
 * 共 9 件，图鉴分类叫 `Battle Pass Document`（handbook 里还有个带 `[!]` 前缀的
 * `[!] Battle Pass 文件`，`[!]` 是上游给"活动/特殊"类内容打的标记，全库只有 2 个分类带它）。
 *
 * 赛季结束后这些文件对玩家已经没用（`noFlea`，跳蚤买不到卖不掉，没有市场价值），
 * 但上游战利品池里**现在仍然挂着**它们 —— 实测全图 42 个点位能刷到
 * （迷宫 15 / 实验室 8 / 实验室疫区 8 / 灯塔 6 / 街区 2 / 森林 2 / 储备站 1），
 * 于是图例里多出一行「通行证文件」，纯噪音。
 *
 * ## 为什么在合并层过滤，而不是改 data/maps-dump.json
 *
 * `data/maps-dump.json` 每天自动更新（`DAILY_FILES` 里的 `fetch-all.js`），改磁盘等于白改；
 * 而且它同时是"上游原始数据"的存档，删了以后想查都查不回来。
 * 所以只在 `main.js mergedDump()` 拼装给渲染层的那一份里剔除 —— 主进程和渲染层
 * 看到的是同一个结果（渲染层 `fetch('app://data/maps-dump.json')` 拿的就是它）。
 *
 * 想恢复：把 `seasonCatIdsOf()` 的匹配关掉（或让 main.js 传空集合），一行都不用改回来。
 *
 * ## 判据为什么按分类名
 *
 * 分类 id 是 BSG 的 handbook id，换赛季/重做内容有可能变；分类名 `Battle Pass` 稳定得多。
 * 两套 id 都收：主分类 `cat` 和 handbook 分类数组 `cats` 都要认，否则会漏。
 */

/** 分类名里出现这个就算赛季/通行证内容 */
const SEASON_CAT_RE = /battle\s*pass/i;

/**
 * 从 economy-dump 的分类表里挑出「赛季文件」那几类的 id。
 * @param {Array<{id:string,name:string}>|null|undefined} categories
 * @returns {Set<string>} 分类 id 集合（匹配不到就是空集，调用方据此整段跳过）
 */
function seasonCatIdsOf(categories) {
  const out = new Set();
  if (!Array.isArray(categories)) return out;
  for (const c of categories) {
    if (!c || !c.id) continue;
    if (SEASON_CAT_RE.test(String(c.name || ''))) out.add(String(c.id));
  }
  return out;
}

/**
 * 这件物品是不是赛季文件。
 *
 * `cat` 是主分类（item 类），`cats` 是 handbook 分类数组 —— 这批物品**两个字段都命中**
 * （`cat` = `Battle Pass Document`，`cats` = `[!] Battle Pass 文件`），但只认一个字段
 * 就够把它挑出来；两个都查是为了上游哪天改结构时不至于漏。
 *
 * @param {object|null|undefined} item economy-dump 的 items 条目
 * @param {Set<string>} catIds `seasonCatIdsOf()` 的结果
 * @returns {boolean}
 */
function isSeasonDoc(item, catIds) {
  if (!item || !catIds || !catIds.size) return false;
  if (item.cat && catIds.has(String(item.cat))) return true;
  return Array.isArray(item.cats) && item.cats.some((c) => catIds.has(String(c)));
}

/**
 * 把一个地图的 `detail.lootLoose` 里的赛季文件摘掉。
 *
 * 返回新的数组，**不改入参**（`maps-dump` 的对象是复用的，就地改会污染原始数据）。
 * 只有真的删了东西的点位才新建对象；没动的点位原样返回，省一次浅拷贝。
 *
 * 实测（2026-12-09，873 个散落点）：**没有一个点位**会因为这一刀变成空点位，
 * 也没有一个点位会因此失去分类 —— 所以图例少一行，地图上一个点都不少。
 *
 * @param {Array<{items?: Array<{id:string}>, position?: object}>} lootLoose
 * @param {Map<string,object>} byId 物品 id -> economy-dump 条目
 * @param {Set<string>} catIds
 * @returns {{kept: Array, removedPoints: number, removedRefs: number}}
 */
function stripSeasonDocs(lootLoose, byId, catIds) {
  const src = Array.isArray(lootLoose) ? lootLoose : [];
  const kept = [];
  let removedPoints = 0;
  let removedRefs = 0;
  for (const l of src) {
    const all = (l && l.items) || [];
    const rest = all.filter((ref) => !isSeasonDoc(ref && byId.get(ref.id), catIds));
    if (rest.length === all.length) {
      kept.push(l);
      continue;
    }
    removedRefs += all.length - rest.length;
    // 整条只剩赛季文件 -> 这个点位不再画（目前实测为 0 例，但逻辑要留着）
    if (!rest.length) { removedPoints += 1; continue; }
    kept.push({ ...l, items: rest });
  }
  return { kept, removedPoints, removedRefs };
}

module.exports = { SEASON_CAT_RE, seasonCatIdsOf, isSeasonDoc, stripSeasonDocs };
