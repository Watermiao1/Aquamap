'use strict';

/**
 * 藏身处模块中文名（主进程用）。
 *
 * dump 里模块的 `name` 是 `hideout_area_5_name` 这种占位符，`normalizedName` 才是
 * 可读的英文标识（medstation / workbench…），所以名字必须在这里映射。
 *
 * 注意：`renderer/library.js` 里有一份同名映射（资料库页面用）。两边必须一致 ——
 * `test/hideout-names.test.js` 会把两份表对着比，改一边忘了另一边会直接测试失败。
 */
const HIDEOUT_NAMES = {
  stash: '仓库',
  security: '安保',
  illumination: '照明',
  'shooting-range': '靶场',
  heating: '供暖',
  vents: '通风',
  'nutrition-unit': '营养部',
  lavatory: '卫生间',
  'rest-space': '休息区',
  medstation: '医疗站',
  generator: '发电机',
  workbench: '工作台',
  'water-collector': '集水器',
  'intelligence-center': '情报中心',
  'defective-wall': '易碎墙',
  gym: '健身区',
  'bitcoin-farm': '比特币矿场',
  'booze-generator': '酿酒处',
  library: '图书馆',
  'solar-power': '太阳能',
  'weapon-rack': '武器架',
  'gear-rack': '装备架',
  'hall-of-fame': '荣耀展柜',
  'air-filtering-unit': '空气过滤单元',
  'scav-case': 'Scav宝箱',
  'cultist-circle': '仪式圈',
  'christmas-tree': '圣诞树',
};

/** normalizedName -> 中文名；认不出来就退回原名（宁可显示英文，也别显示空） */
function hideoutName(normalized) {
  const key = String(normalized == null ? '' : normalized);
  return HIDEOUT_NAMES[key] || key;
}

module.exports = { HIDEOUT_NAMES, hideoutName };
