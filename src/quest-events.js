'use strict';

/**
 * 从游戏日志的 push-notifications JSON 里还原任务状态。
 *
 * 关键坑：`message.text` 对任务通知恒为 "quest started"，完成/失败也是这句，
 * 不能拿 text 判断。真正状态在：
 *   message.type = 10 + templateId 后缀 description       -> 接取
 *   message.type = 12 + templateId 后缀 successMessageText -> 完成
 *   message.type = 11 + templateId 后缀 failMessageText    -> 失败
 *
 * templateId 前 24 位是 questId，后面可能跟 "successMessageText <traderId> 0"。
 * 同一事件在 output_*.log 里会重复一份，所以优先只读 push-notifications_*.log，
 * 并按 eventId 去重。
 */

const fs = require('fs');
const path = require('path');
const { modeFromSessionToken, modeFromGatewayHost } = require('./game-mode');

const QUEST_ID_RE = /^([0-9a-f]{24})\b/i;
const STATUS_BY_TYPE = { 10: 'started', 12: 'completed', 11: 'failed' };

/** 从一段文本里抠出所有以 `{"type":"new_message"` 开头的 JSON（JSON 可以跨行） */
function extractNewMessageObjects(text, stats) {
  const out = [];
  const needle = /"type"\s*:\s*"new_message"/g;
  let m;
  while ((m = needle.exec(text))) {
    // 往前找这个对象开头的 {
    let start = text.lastIndexOf('{', m.index);
    if (start < 0) continue;
    // 用括号计数找对象结尾，跳过字符串里的括号
    let depth = 0;
    let inStr = false;
    let esc = false;
    let end = -1;
    for (let i = start; i < text.length; i++) {
      const ch = text[i];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === '\\') esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') { inStr = true; continue; }
      if (ch === '{') depth++;
      else if (ch === '}') {
        depth--;
        if (depth === 0) { end = i + 1; break; }
      }
    }
    // 找不到结尾 = 这条 JSON 在日志里是半截的（文件正在写、或者会话被切断了）。
    // 原来直接 continue，用户看到的就是"这条任务没识别到"，而且日志里一个字都没有。
    if (end < 0) { if (stats) stats.truncated += 1; continue; }
    const raw = text.slice(start, end);
    try { out.push(JSON.parse(raw)); } catch {
      // 括号配平了但 JSON 还是坏的（转义字符/编码问题）—— 记下来，别静默吞掉
      if (stats) stats.badJson += 1;
    }
    needle.lastIndex = end;
  }
  return out;
}

/** 单条通知 -> 任务事件；不是任务通知返回 null */
function questEventFromNotification(obj) {
  if (!obj || obj.type !== 'new_message') return null;
  const msg = obj.message || {};
  const type = Number(msg.type);
  const status = STATUS_BY_TYPE[type];
  if (!status) return null;
  const templateId = String(msg.templateId || '');
  const qm = templateId.match(QUEST_ID_RE);
  if (!qm) return null;
  // 只认任务模板后缀；type 10 的 description 可能带起始物品，也算接取
  const suffix = templateId.slice(qm[0].length).trim();
  if (status === 'started' && !/^description\b/i.test(suffix)) return null;
  if (status === 'completed' && !/^successMessageText\b/i.test(suffix)) return null;
  if (status === 'failed' && !/^failMessageText\b/i.test(suffix)) return null;
  return {
    eventId: String(obj.eventId || ''),
    questId: qm[1].toLowerCase(),
    status,
    type,
    templateId,
    traderId: obj.dialogId ? String(obj.dialogId) : null,
    dt: Number(msg.dt) || null,
    hasRewards: !!msg.hasRewards,
    items: msg.items || null,
    messageId: msg._id ? String(msg._id) : null,
  };
}

/**
 * 解析一段日志文本里的任务事件（已按 eventId 去重）。
 * @returns {Array<object>}
 */
function parseQuestEvents(text, opts = {}) {
  const seen = new Set();
  const out = [];
  const stats = { truncated: 0, badJson: 0 };
  for (const obj of extractNewMessageObjects(String(text || ''), stats)) {
    const ev = questEventFromNotification(obj);
    if (!ev) continue;
    if (ev.eventId && seen.has(ev.eventId)) continue;
    if (ev.eventId) seen.add(ev.eventId);
    out.push(ev);
  }
  // 把"看到过但解析不出来"的情况报出去（用户 2026-11-28：任务识别有时候不识别，
  // 但日志里什么都查不到 —— 因为半截 JSON 和坏 JSON 原来是静默跳过的）
  if (typeof opts.log === 'function' && (stats.truncated || stats.badJson)) {
    opts.log(`[questlog] 解析告警：半截 ${stats.truncated} 条 / 坏 JSON ${stats.badJson} 条（这段文本 ${String(text || '').length} 字节）`);
  }
  return out;
}

/**
 * 合并事件为当前状态。
 * 同一任务按事件顺序（dt 优先，缺失按输入顺序）应用：
 *   started -> checked
 *   completed -> done，并从 checked/failed 移除
 *   failed -> failed，并从 checked 移除
 *
 * @param {Array<object>} events
 * @returns {{checked:Set<string>, done:Set<string>, failed:Set<string>, lastAt:number, byId:Map<string,object>}}
 */
function mergeQuestProgress(events) {
  const checked = new Set();
  const done = new Set();
  const failed = new Set();
  const byId = new Map();
  let lastAt = 0;
  const sorted = [...(events || [])].sort((a, b) => (Number(a.dt) || 0) - (Number(b.dt) || 0));
  for (const ev of sorted) {
    const id = ev && ev.questId;
    if (!id) continue;
    if (ev.dt && ev.dt > lastAt) lastAt = ev.dt;
    if (ev.status === 'started') {
      if (!done.has(id) && !failed.has(id)) checked.add(id);
    } else if (ev.status === 'completed') {
      checked.delete(id);
      failed.delete(id);
      done.add(id);
    } else if (ev.status === 'failed') {
      checked.delete(id);
      failed.add(id);
    }
    byId.set(id, ev);
  }
  return { checked, done, failed, lastAt, byId };
}

/** 找会话目录里的通知日志（优先 push-notifications，避免 output 重复） */
function notificationFiles(sessionDir) {
  try {
    const files = fs.readdirSync(sessionDir)
      .filter((n) => /push-notifications_\d+\.log$/i.test(n))
      .sort();
    if (files.length) return files.map((n) => path.join(sessionDir, n));
  } catch {}
  try {
    const files = fs.readdirSync(sessionDir)
      .filter((n) => /output_\d+\.log$/i.test(n))
      .sort();
    return files.map((n) => path.join(sessionDir, n));
  } catch { return []; }
}

/** 日志行开头的时间（本地时间）-> Unix 秒 */
function logLineEpoch(line) {
  const m = String(line).match(/^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?)\|/);
  if (!m) return null;
  const t = new Date(m[1].replace(' ', 'T')).getTime();
  return Number.isFinite(t) ? Math.floor(t / 1000) : null;
}

/**
 * 会话目录里的模式时间线：一个会话里可能切 PVE / PVP / 赛季，
 * **不能拿最后一条 Session mode 代表整个会话**（这正是把 PVE 进度灌进 PVP 的坑）。
 * 返回 [{ts, mode}]，按时间升序。
 */
function sessionModeTimeline(sessionDir) {
  const entries = [];
  let appText = '';
  try {
    const files = fs.readdirSync(sessionDir).filter((n) => /application_\d+\.log$/i.test(n)).sort();
    for (const n of files) {
      try { appText += '\n' + fs.readFileSync(path.join(sessionDir, n), 'utf8'); } catch {}
    }
  } catch {}
  for (const line of appText.split(/\r?\n/)) {
    const mm = line.match(/Session mode:\s*([A-Za-z0-9_-]+)/);
    if (!mm) continue;
    const ts = logLineEpoch(line);
    const mode = modeFromSessionToken(mm[1]);
    if (ts != null && mode) entries.push({ ts, mode });
  }
  if (entries.length) return entries.sort((a, b) => a.ts - b.ts);

  // 老日志没有 Session mode：用网关域名兜底（取出现次数最多的那个）。
  let allText = appText;
  try {
    const files = fs.readdirSync(sessionDir).filter((n) => /backend_\d+\.log$/i.test(n)).sort();
    for (const n of files) {
      try { allText += '\n' + fs.readFileSync(path.join(sessionDir, n), 'utf8'); } catch {}
    }
  } catch {}
  const hosts = new Map();
  for (const m of allText.matchAll(/https:\/\/(gw-[a-z0-9-]+)\.escapefromtarkov\.com/gi)) {
    const host = m[1].toLowerCase();
    hosts.set(host, (hosts.get(host) || 0) + 1);
  }
  const top = [...hosts.entries()].sort((a, b) => b[1] - a[1])[0];
  const fallback = top ? modeFromGatewayHost(top[0]) : null;
  return fallback ? [{ ts: 0, mode: fallback }] : [];
}

/** 某个事件时间点处于哪个模式（时间线里最后一条不晚于它的记录） */
function modeAt(timeline, dt) {
  if (!Array.isArray(timeline) || !timeline.length) return 'unknown';
  let mode = timeline[0].mode;
  for (const e of timeline) {
    if (dt != null && e.ts > dt) break;
    mode = e.mode;
  }
  return mode || 'unknown';
}

/**
 * 扫描 Logs 根目录，返回按模式分组的事件与状态。
 * @param {string} root
 * @param {{maxSessions?:number}} [opts] 默认最近 40 个会话
 */
function scanLogRoot(root, opts = {}) {
  const maxSessions = Number(opts.maxSessions) > 0 ? Number(opts.maxSessions) : 40;
  let dirs = [];
  try {
    dirs = fs.readdirSync(root)
      .filter((n) => /^log_/i.test(n))
      .map((n) => ({ name: n, full: path.join(root, n) }))
      .filter((d) => { try { return fs.statSync(d.full).isDirectory(); } catch { return false; } })
      .sort((a, b) => b.name.localeCompare(a.name))
      .slice(0, maxSessions);
  } catch { return { root, modes: {}, events: [] }; }

  const events = [];
  for (const d of dirs) {
    const timeline = sessionModeTimeline(d.full);
    for (const file of notificationFiles(d.full)) {
      let text = '';
      try { text = fs.readFileSync(file, 'utf8'); } catch { continue; }
      for (const ev of parseQuestEvents(text)) {
        // 按事件发生时间取模式，不拿会话最后一条 Session mode 代表整段。
        events.push({ ...ev, mode: normalizeMode(modeAt(timeline, ev.dt)), session: d.name });
      }
    }
  }
  const modes = {};
  for (const ev of events) {
    const m = ev.mode || 'unknown';
    if (!modes[m]) modes[m] = [];
    modes[m].push(ev);
  }
  return { root, modes, events };
}

function normalizeMode(raw) {
  const s = String(raw || '').toLowerCase();
  if (s === 'pve') return 'pve';
  if (s === 'pvps') return 'pvps';
  if (s === 'pvp' || s === 'regular') return 'regular';
  return 'unknown';
}

module.exports = {
  parseQuestEvents,
  mergeQuestProgress,
  extractNewMessageObjects,
  questEventFromNotification,
  scanLogRoot,
  normalizeMode,
  sessionModeTimeline,
  modeAt,
  logLineEpoch,
};
