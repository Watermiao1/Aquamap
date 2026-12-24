'use strict';

/**
 * 顶栏「更多」布局（用户 2026-12-21）：
 * 这 9 个按钮可以在主界面和「更多」小窗之间拖动切换，顺序也由用户自己排。
 * 只存 localStorage —— 只影响主窗口顶栏，不写主进程配置。
 */
export const TOOL_IDS = [
  'btn-collect', 'btn-legend', 'btn-quests', 'btn-library',
  'btn-import', 'btn-bigmap', 'btn-mini', 'btn-mobile', 'btn-goon', 'btn-prestige',
];
export const TOOLBAR_STORAGE_KEY = 'aq.toolbar.layout';
const DEFAULT_PINNED = ['btn-collect', 'btn-legend', 'btn-quests', 'btn-library'];
const DEFAULT_MORE = ['btn-import', 'btn-bigmap', 'btn-mini', 'btn-mobile', 'btn-goon', 'btn-prestige'];

/** 默认：收集/图例/任务栏/资料库留在主界面；其余 5 个收进「更多」 */
export function defaultLayout() {
  return { pinned: DEFAULT_PINNED.slice(), more: DEFAULT_MORE.slice() };
}

/** 校验并补齐：只认已知 id、每个 id 恰好出现一次；缺的按默认归属补回（旧版只存了 5 个的存档也能平滑升级） */
export function normalizeLayout(raw) {
  if (!raw || typeof raw !== 'object') return defaultLayout();
  const seen = new Set();
  const take = (arr) => {
    const out = [];
    for (const id of Array.isArray(arr) ? arr : []) {
      if (!TOOL_IDS.includes(id) || seen.has(id)) continue;
      seen.add(id);
      out.push(id);
    }
    return out;
  };
  const pinned = take(raw.pinned);
  const more = take(raw.more);
  if (!pinned.length && !more.length) return defaultLayout();
  for (const id of TOOL_IDS) {
    if (seen.has(id)) continue;
    (DEFAULT_PINNED.includes(id) ? pinned : more).push(id);
  }
  return { pinned, more };
}

export function loadLayout(storage) {
  try {
    return normalizeLayout(JSON.parse((storage && storage.getItem(TOOLBAR_STORAGE_KEY)) || 'null'));
  } catch {
    return defaultLayout();
  }
}

export function saveLayout(storage, layout) {
  try {
    storage.setItem(TOOLBAR_STORAGE_KEY, JSON.stringify(normalizeLayout(layout)));
  } catch {}
}

/** 把某个工具移到 pinned / more 的第 index 个位置（不原地改传入对象） */
export function moveTool(layout, id, to, index) {
  const cur = normalizeLayout(layout);
  if (!TOOL_IDS.includes(id)) return cur;
  const next = {
    pinned: cur.pinned.filter((x) => x !== id),
    more: cur.more.filter((x) => x !== id),
  };
  const list = next[to === 'pinned' ? 'pinned' : 'more'];
  const at = Number.isInteger(index) ? Math.max(0, Math.min(list.length, index)) : list.length;
  list.splice(at, 0, id);
  return next;
}
