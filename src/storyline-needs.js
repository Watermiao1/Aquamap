'use strict';

/**
 * 剧情（storyline）物品需求 —— 给 OCR 查价浮窗用（纯函数，便于单测）。
 *
 * 用户 2026-12-08：
 *   「把剧情中需要的东西，ocr信息窗口也要同步（仅限三种货币与必须战局内带出的物品）」
 *   「完成了该剧情的某个部分，也要取消需要」
 *
 * 数据来源：
 *   - data/storylines.json      剧情线 -> 步骤 -> items[{id, name, count}]
 *                               （**每一步要什么、要几个**，这是唯一准确的口径）
 *   - data/collection-needs.json eftarkov.com/collection 抓的"剧情要不要 FIR"标记
 *                               （`fir: true` = 剧情要求必须战局内带出）
 *
 * 为什么只用这两类物品：浮窗很小，剧情要的东西有 189 种（文档、录音带、钥匙、海报…），
 * 全塞进去等于把价格区挤没了。真正"卖错了就白跑一趟"的只有两类：
 *   1. **三种货币**（卢布 / 美元 / 欧元）—— 交现金的步骤，钱不能卖；
 *   2. **必须战局内带出（FIR）的物品** —— 卖了就再也拿不到，只能重新进图找。
 * 其它剧情物品（比如"某个文件""某把钥匙"）OCR 认到了也没有"该卖该留"的意义。
 */

/** 三种货币的 itemId（卢布 / 美元 / 欧元）。剧情里"交现金"的步骤认这三个 */
const CURRENCY_IDS = new Set([
  '5449016a4bdc2d6f028b456f', // 卢布 RUB
  '5696686a4bdc2da3298b456a', // 美元 USD
  '569668774bdc2da2298b4568', // 欧元 EUR
]);

function isCurrencyItem(itemId) {
  return CURRENCY_IDS.has(String(itemId || ''));
}

/**
 * 建索引：itemId -> [{storyId, story, step, objId, title, count, fir}]
 *
 * 只收「三种货币」与「剧情要求 FIR」的物品，其余一律跳过（见文件头）。
 * 同一样东西可能被好几步要（海关 5 块电路板 + 无名者 3 块），全部保留 ——
 * 玩家要的是"总共还得留几个"，不是"只告诉我第一步"。
 *
 * @param {object} storylines data/storylines.json
 * @param {object} collection data/collection-needs.json
 * @returns {Map<string, Array<object>>}
 */
function buildStorylineIndex(storylines, collection) {
  const idx = new Map();
  const firSet = new Set();
  const items = (collection && collection.items) || {};
  for (const [id, v] of Object.entries(items)) {
    if (v && v.fir) firSet.add(id);
  }
  for (const sl of (storylines && storylines.storylines) || []) {
    if (!sl) continue;
    const storyId = String(sl.id || '');
    const storyName = String(sl.name || '剧情');
    for (const st of sl.steps || []) {
      if (!st) continue;
      const objId = String(st.objId || '');
      if (!objId) continue;
      for (const it of st.items || []) {
        const id = String((it && it.id) || '');
        if (!id) continue;
        const fir = firSet.has(id);
        if (!fir && !CURRENCY_IDS.has(id)) continue;   // 两类之外不要
        // 数量 0 的条目没有意义（实测「门票」第 24 步把三种货币都列了出来，
        // count 全是 0 —— 那是"三选一交现金"，具体数额写在步骤说明里）。
        // 浮窗上写「×0」比不写更误导，直接跳过。
        const count = Number(it.count) || 0;
        if (count <= 0) continue;
        const entry = {
          storyId,
          story: storyName,
          step: Number(st.index) || 0,
          objId,
          title: String(st.title || ''),
          count,
          fir,
        };
        const arr = idx.get(id);
        if (arr) arr.push(entry);
        else idx.set(id, [entry]);
      }
    }
  }
  // 要得多的排前面（"这件东西缺口最大"是第一眼要看的），同数量按剧情/步骤排
  for (const arr of idx.values()) {
    arr.sort((a, b) => b.count - a.count
      || a.story.localeCompare(b.story, 'zh')
      || a.step - b.step);
  }
  return idx;
}

/** 某件物品的剧情需求（索引里没有就是空数组） */
function storylineNeedsFor(index, itemId) {
  if (!index || !itemId) return [];
  return index.get(String(itemId)) || [];
}

/**
 * 去掉已经完成的步骤 —— 用户 2026-12-08：「完成了该剧情的某个部分，也要取消需要」。
 *
 * 进度来自设置里的 `story.byMode[mode].checked`，元素是 `${storyId}:${objId}`
 * （渲染层剧情面板打勾时写进去的，和面板共用一份）。
 *
 * @param {Array<object>} list storylineNeedsFor 的结果
 * @param {Set<string>} doneKeys 已完成的 `${storyId}:${objId}`
 */
function filterCompletedStoryline(list, doneKeys) {
  const arr = Array.isArray(list) ? list : [];
  if (!doneKeys || !doneKeys.size) return arr;
  return arr.filter((x) => x && !doneKeys.has(`${x.storyId}:${x.objId}`));
}

/** 把设置里的剧情进度摊平成 Set（`${storyId}:${objId}`） */
function doneKeysOf(storyCfg, mode) {
  const c = storyCfg && typeof storyCfg === 'object' ? storyCfg : {};
  const byMode = c.byMode && typeof c.byMode === 'object' ? c.byMode : null;
  const slice = (byMode && byMode[mode]) || (byMode ? null : c);
  const list = (slice && Array.isArray(slice.checked)) ? slice.checked : [];
  return new Set(list.map(String));
}

module.exports = {
  CURRENCY_IDS,
  isCurrencyItem,
  buildStorylineIndex,
  storylineNeedsFor,
  filterCompletedStoryline,
  doneKeysOf,
};
