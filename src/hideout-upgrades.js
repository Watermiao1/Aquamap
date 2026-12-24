'use strict';

/**
 * 藏身处升级清单（任务栏「藏身处」筛选用，用户 2026-12-17）。
 *
 * 把 market-dump 的 hideout.modules 整理成"像任务一样"能展示的结构：
 *   设施 -> 等级 -> 需求物品（带中文名/图标/数量/是否需战局内找到）+ 前置设施等级。
 *
 * 放在 src/ 里是为了能单测（main.js 只负责读文件 + 调这个纯函数 + 补 econById）。
 */

const { hideoutName } = require('./hideout-names');

// 卢布是升级费用不是物品，但升级确实要花它 —— 在藏身处需求里保留，并给个兜底中文名
const RUB_ID = '5449016a4bdc2d6f028b456f';

/**
 * @param {Array} modules market-dump.hideout.modules
 * @param {Map<string,{name?:string,icon?:string}>|null} econById 物品表（id -> {name, icon}），可为空
 * @returns {Array<{key:string,name:string,maxLevel:number,levels:Array<{level:number,requirements:Array<{id:string,name:string,icon:string,count:number,fir:boolean}>,stations:Array<{name:string,level:number}>}>}>}
 */
function buildHideoutUpgrades(modules, econById) {
  const mods = Array.isArray(modules) ? modules : [];
  const nameById = new Map();
  for (const m of mods) {
    if (!m || !m.id || !m.normalizedName) continue;
    nameById.set(String(m.id), hideoutName(m.normalizedName));
  }
  const out = [];
  for (const m of mods) {
    if (!m || !m.normalizedName) continue;
    const key = String(m.normalizedName);
    const levels = (Array.isArray(m.levels) ? m.levels : [])
      .map((lv) => {
        const requirements = (Array.isArray(lv && lv.requirements) ? lv.requirements : [])
          .map((r) => {
            const id = String((r && r.item) || '');
            const it = id && econById && typeof econById.get === 'function' ? econById.get(id) : null;
            return {
              id,
              name: it && it.name ? String(it.name) : (id === RUB_ID ? '卢布' : id),
              icon: it && it.icon ? String(it.icon) : '',
              count: Math.max(0, Number(r && r.count) || 0),
              fir: Boolean(r && r.fir === true),
            };
          })
          .filter((r) => r.id && r.count > 0);
        const stations = (Array.isArray(lv && lv.stationLevels) ? lv.stationLevels : [])
          .map((s) => ({
            name: nameById.get(String((s && s.station) || '')) || String((s && s.station) || ''),
            level: Math.max(0, Number(s && s.level) || 0),
          }))
          .filter((s) => s.name && s.level > 0);
        return { level: Math.max(0, Number(lv && lv.level) || 0), requirements, stations };
      })
      .filter((lv) => lv.level > 0)
      .sort((a, b) => a.level - b.level);
    if (!levels.length) continue;
    out.push({
      key,
      name: hideoutName(key),
      maxLevel: levels[levels.length - 1].level,
      levels,
    });
  }
  return out;
}

module.exports = { buildHideoutUpgrades };
