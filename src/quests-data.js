'use strict';

/**
 * 任务数据加载（主进程侧）。
 *
 * data/quests-dump.json 由 tools/fetch-quests.js 生成（构建期快照，运行时完全离线）：
 *   { fetchedAt, source, attribution, traders[], maps{}, tasks[] }
 * 结构说明见 tools/fetch-quests.js 顶部注释。
 *
 * 渲染层的搜索/分组/筛选逻辑在 renderer/common/quest-filter.js（纯函数，可单测），
 * 这里只负责读取与基本校验，避免把纯逻辑塞进主进程。
 */
const fs = require('fs');
const path = require('path');

let DATA = null;
/** getTask() 的 id 索引（按 tasks 数组引用 + 长度失效，见 getTask 注释） */
let ID_INDEX = null;
/** 重名任务里被去掉的 id -> 保留下来的 id（旧勾选靠它折回来，不会凭空消失） */
let ID_ALIAS = {};

/**
 * 同一任务在数据里偶尔会有两个 id（实测 9 组：纺织业 - 1/2、人靠衣装 - 1/2、
 * 新起点 ×4 等），任务栏就会出现两行一模一样的。按**任务名**保留第一条，
 * 其余 id 记进 alias —— getTask 和渲染层的旧勾选都能折回主任务。
 *
 * 不去改 data/quests-dump.json：那是 fetch-quests.js 的生成物，重抓一遍就回来了；
 * 在加载处去重，源数据和玩家存档都不用动。
 */
function dedupTasks(tasks) {
  const seen = new Map();
  const alias = {};
  const out = [];
  for (const t of Array.isArray(tasks) ? tasks : []) {
    if (!t || typeof t !== 'object') continue;
    const key = String(t.name || '').trim() || ('#' + String(t.id || ''));
    const first = seen.get(key);
    if (first) {
      if (t.id) alias[String(t.id)] = first.id;
      continue;
    }
    seen.set(key, t);
    out.push(t);
  }
  return { tasks: out, alias };
}

function load(dumpPath) {
  return loadFrom(JSON.parse(fs.readFileSync(dumpPath, 'utf-8')));
}

/**
 * 用**已经解析好**的 dump 对象建立数据。
 *
 * 为什么要这个入口：main.js 有两处（`ensureQuestTasks` / `mergedQuests`）自己
 * `JSON.parse` 一份再合并补录，如果这里再 `load(path)` 读一遍盘，就变成读两次、
 * 而且两份数据各自带一份补录 —— 按 id 查得到查不到全看运气。
 * 直接灌同一份对象，`questsData` 和主进程看到的任务库才是同一个。
 */
function loadFrom(raw) {
  const dedup = dedupTasks(raw && raw.tasks);
  const tasks = dedup.tasks;
  ID_ALIAS = dedup.alias;
  const traders = Array.isArray(raw && raw.traders) ? raw.traders : [];
  DATA = {
    fetchedAt: (raw && raw.fetchedAt) || null,
    source: (raw && raw.source) || null,
    attribution: (raw && raw.attribution) || null,
    traders,
    maps: (raw && raw.maps) || {},
    tasks,
    stats: stats(tasks),
  };
  ID_INDEX = null;   // 换了一份数据，id 索引作废（getTask 也会自查，这里图个明确）
  return DATA;
}

function stats(tasks) {
  let zones = 0;
  let spots = 0;
  let withZones = 0;
  let withSpots = 0;
  for (const t of tasks) {
    let z = 0;
    let s = 0;
    for (const o of t.objectives || []) {
      z += (o.zones || []).length;
      s += (o.spots || []).length;
    }
    zones += z;
    spots += s;
    if (z) withZones++;
    if (s) withSpots++;
  }
  return { tasks: tasks.length, zones, spots, withZones, withSpots };
}

function get() {
  if (!DATA) throw new Error('quests data not loaded');
  return DATA;
}

/**
 * 按 id 查单个任务。
 *
 * **为什么单独加这个**（2026-12-11 查出来的）：`get()` 是"取整份数据"，不收参数。
 * 但 main.js 里有两处写成了 `questsData.get(id)` 当作按 id 查：
 *   - `questNameOf()` → 拿到的是整份数据，`DATA.name` 恒为 undefined，**任务名永远是空串**
 *     （转生检测按任务名找新手任务，于是一直找不到）；
 *   - `known = !!questsData.get(id)` → 整份数据恒为真，**「未收录的任务 id」这条诊断永远不打**。
 * 后者最要命：游戏发了新任务的通知、我们库里没有，事件被渲染层的 `known` 集合静默丢掉，
 * 而本该指出原因的日志一个字都没有 —— 用户只能问"为什么没有读取任务"。
 *
 * 索引按 `tasks` 数组引用做失效判断：load() 换数组、applyQuestsOverlay() 往同一个数组里
 * 追加/修改，都能自动重建，不用调用方记得手动刷新。
 */
function getTask(id) {
  if (!DATA || !id) return null;
  id = ID_ALIAS[String(id)] || id;   // 被去掉的重复 id 折到主任务
  const tasks = DATA.tasks || [];
  if (!ID_INDEX || ID_INDEX.tasks !== tasks || ID_INDEX.size !== tasks.length) {
    const m = new Map();
    for (const t of tasks) if (t && t.id) m.set(String(t.id).toLowerCase(), t);
    ID_INDEX = { tasks, size: tasks.length, map: m };
  }
  return ID_INDEX.map.get(String(id).toLowerCase()) || null;
}

function isLoaded() {
  return Boolean(DATA);
}

/** 任务数据是否"够用"：没有任何任务时侧边栏应给出提示而不是空白 */
function summary() {
  const d = get();
  return { ...d.stats, fetchedAt: d.fetchedAt, traders: d.traders.length, maps: Object.keys(d.maps).length };
}

/**
 * 任务补录（data/quests-overlay.json，由 tools/fetch-quests-overlay.js 生成）。
 *
 * tarkov.dev 快照缺新版本任务（BTR 司机线/万圣节/逐光而行/破镜重圆…），eftarkov
 * 网站页面收录得快，补录层专门装这些。按 **任务名 + 任务 id** 去重：上游哪天自己也收录了
 * （每日重抓 quests-dump.json），同名/同 id 的任务以 dump 为准，补录条目自动让位。
 *
 * **为什么还要按 id 去重**（2026-11-12 查出来的）：只按名字去重会漏。补录里有几条是
 * "同一个任务换了个写法"，名字对不上就进来了，于是同一个 id 在任务列表里出现两行：
 *   - `67e993b1ac26bf29380a320b`：dump「天降大礼 [PVP ZONE]」(lv35) + 补录「天降大礼（PVP）」(lv1)
 *   - `5d25e29d86f7740a22516326`：dump「生存者之路 -  雕鸮」(两个空格) + 补录「生存者之路 - 雕鸮」
 *   - `5d25e44f86f77443e625e385`：dump「猎人之路 - 蒸发密令 - 1」+ 补录「猎人之路 - 蒸发密令」
 * 后果不只是"列表里多一行"：`quest.checked` 是 `Set<id>`，勾一下两条一起变；
 * `tasks.find(t => t.id === id)` 永远只返回第一条（按等级排序时看着像"没排序"）。
 * 名字比较也顺手做了去空白归一（上面第二条就是空格差异）。
 *
 * 必须在任务数据的所有消费口调用（见交接文档"overlay 必须合并两次"）：
 *   - main.js#registerAppProtocol 里 app://data/quests-dump.json 的响应
 *   - main.js#ensureQuestTasks（主进程 OCR 匹配用的任务表）
 * 文件缺失/损坏一律静默跳过 —— 补录挂了不能拖死主数据。
 *
 * @param {{tasks:object[]}} dump 已解析的 quests-dump.json（原地追加）
 * @param {string} dataDir 数据目录（含 quests-overlay.json）
 * @returns {{applied:number, skipped:number, total:number}}
 */
function applyQuestsOverlay(dump, dataDir) {
  let applied = 0;
  let patched = 0;
  let skipped = 0;
  try {
    const file = path.join(dataDir, 'quests-overlay.json');
    if (!fs.existsSync(file)) return { applied, patched, skipped, total: 0 };
    const overlay = JSON.parse(fs.readFileSync(file, 'utf-8'));
    const tasks = Array.isArray(overlay.tasks) ? overlay.tasks : [];
    dump.tasks = dump.tasks || [];
    const ids = new Set();
    const names = new Set();
    for (const t of dump.tasks) {
      if (!t) continue;
      if (t.id) ids.add(t.id);
      names.add(nameKey(t.name));
    }
    for (const t of tasks) {
      if (!t || !t.name) { skipped++; continue; }
      if ((t.id && ids.has(t.id)) || names.has(nameKey(t.name))) { skipped++; continue; }
      if (t.id) ids.add(t.id);
      names.add(nameKey(t.name));
      dump.tasks.push(t);
      applied++;
    }

    // 补丁层：按 id 改**已有**任务（上游漏字段 / 数值不对时用，改完不怕重新抓取覆盖）。
    // 例：恶意环伺的两个 mark 目标上游压根没给 items，wiki 上写着要「信号干扰器 ×2」。
    const patches = overlay.patches && typeof overlay.patches === 'object' ? overlay.patches : null;
    if (patches) {
      const byId = new Map();
      for (const t of dump.tasks) if (t && t.id) byId.set(t.id, t);
      for (const [tid, patch] of Object.entries(patches)) {
        const t = byId.get(tid);
        if (!t || !patch || typeof patch !== 'object') continue;
        const objPatch = patch.objectives && typeof patch.objectives === 'object' ? patch.objectives : null;
        if (objPatch && Array.isArray(t.objectives)) {
          for (const o of t.objectives) {
            const p = o && objPatch[o.id];
            if (!p || typeof p !== 'object') continue;
            Object.assign(o, p);
            patched++;
          }
        }
        // objectives 之外的顶层字段也允许覆盖（name / maps / requires …）
        for (const [k, v] of Object.entries(patch)) {
          if (k === 'objectives' || k.startsWith('_')) continue;   // _note 之类是给人看的，别塞进任务对象
          t[k] = v;
          patched++;
        }
      }
    }
  } catch {
    // 补录数据坏了就当没有，别影响主任务库
  }
  // loadFrom 去重时会复制 tasks 数组，所以这里 push 到 dump.tasks 的补录任务
  // 不会自动出现在已经建好的 DATA / ID_INDEX 里 —— 手动同步一次。
  // （ensureQuestsLoaded 的顺序是 overlay 在前、loadFrom 在后，正常运行不受影响；
  //   但调用方顺序反过来时就靠这里兜住，别让补录任务变成"未收录"。）
  if (DATA && DATA.tasks !== dump.tasks && applied > 0) {
    const d = dedupTasks(dump.tasks);
    ID_ALIAS = d.alias;
    DATA.tasks = d.tasks;
    ID_INDEX = null;
  }

  return { applied, patched, skipped, total: (dump.tasks || []).length };
}

/** 任务名的比较口径：去掉所有空白（上游改过一次「生存者之路 -  雕鸮」多了个空格） */
function nameKey(name) {
  return String(name == null ? '' : name).replace(/\s+/g, '');
}

module.exports = { load, loadFrom, get, getTask, isLoaded, summary, applyQuestsOverlay, dedupTasks };
