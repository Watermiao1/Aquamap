'use strict';

/**
 * 收集窗口「大类目标」的展示名 + 转生筛选匹配（用户 2026-12-17）。
 *
 * 1) 大类目标在任务数据里是一整句目标文本（「上交在战局中找到的 LBT 品牌装备」），
 *    收集窗口里要像 eftarkov 收集页那样只写短分类名（「LBT 品牌装备」）。
 * 2) 转生等级数据来自 data/prestige-levels.json 的 groups：本地大类只有 itemIds，
 *    按物品 id 集合的重合度去匹配 eftarkov 的大类卡片，取它的 levels / fir。
 */

/** 把大类目标文本削成短分类名（削不出来就原样返回） */
function groupShortName(text) {
  const orig = String(text || '').trim();
  let s = orig;
  const rules = [
    /^上交(任意)?(在)?战局中找到(的)?物品[：:]\s*/,
    /^上交(任意)?(在)?战局中找到(的)?\s*/,
    /^在?战局中找到(的)?物品[：:]\s*/,
    /^在?战局中找到(并获取)?(任意)?\s*/,
    /^在军械室内找到并获取(任意)?\s*/,
    /^上交物品[：:]\s*/,
    /^取得物品[：:]\s*/,
    /^上交(任意)?(样式|型号|类型)?(的)?\s*/,
    /^任意(类型|样式|型号)?(的)?\s*/,
    /^在.+?藏匿(任意)?\s*/,
    /^在.+?安放(一枚)?\s*/,
    /^将(任意类型的)?\s*/,
    /^向\s*.+?\s*出售任意\s*/,
    /^在这些房间内找到的\s*/,
    /埋藏在指定地点$/,
  ];
  for (let i = 0; i < 8; i++) {
    let changed = false;
    for (const re of rules) {
      const next = s.replace(re, '').trim();
      if (next !== s) { s = next; changed = true; }
    }
    if (!changed) break;
  }
  s = s.trim();
  // 削过头（比如「上交物品」→「物品」）就退回原文；「饮料」「工具」这种两字分类名要保留
  if (!s || s === '物品') return orig;
  return s;
}

/**
 * 本地大类目标（itemIds）→ eftarkov 大类卡片的 { levels, fir }。
 * 物品集合重合度 >= 0.5 才算命中（两边数据版本可能差一两个物品）；
 * 同一组物品在 eftarkov 上按转生等级各有一张卡（玩偶 1/2/3/4 转各一张），要合并 levels。
 */
function matchPrestigeGroup(itemIds, groups) {
  const arr = Array.isArray(itemIds) ? itemIds.map(String) : [];
  if (!arr.length || !Array.isArray(groups) || !groups.length) return null;
  const set = new Set(arr);
  const levels = new Set();
  let fir = false;
  let matched = false;
  for (const g of groups) {
    if (!g || !Array.isArray(g.ids) || !g.ids.length) continue;
    let overlap = 0;
    for (const id of g.ids) if (set.has(String(id))) overlap++;
    const denom = Math.min(arr.length, g.ids.length);
    const score = denom ? overlap / denom : 0;
    if (score < 0.5) continue;
    matched = true;
    for (const lv of g.levels || []) {
      const n = Number(lv);
      if (Number.isFinite(n) && n > 0) levels.add(n);
    }
    if (g.fir) fir = true;
  }
  if (!matched) return null;
  return { levels: [...levels].sort((a, b) => a - b), fir };
}

module.exports = { groupShortName, matchPrestigeGroup };
