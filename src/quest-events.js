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
// 会话目录的时间口径必须和实时监听一致（见 sessionDirTime 的注释：按字符串排会选错会话）
const { sessionDirTime } = require('./log-watcher');

const QUEST_ID_RE = /^([0-9a-f]{24})\b/i;
const STATUS_BY_TYPE = { 10: 'started', 12: 'completed', 11: 'failed' };

/**
 * 日志文件读取上限（**必须有限制**）。
 *
 * 2026-12-01 用户反馈：离线整合包（SPT + 一堆 mod）玩家，一录日志路径就闪退，
 * 提交商人任务也闪退，删掉数据目录才能再启动。根因就在这几行 ——
 * `application_*.log` / `backend_*.log` 原来是**整个 readFileSync 成字符串再 split**，
 * 而整合包会话动辄几百 MB 到 GB：字符串 + split 出来的行数组，两三次就把内存顶爆，
 * 进程直接被系统杀掉，表现就是"闪退"且 app.log 里一行都来不及写。
 * 删数据目录能好，是因为 `logsPath` 被清空后启动时不再扫日志。
 *
 * 现在一律**定量读取**：头部读够找网关域名，尾部读够找任务通知，
 * 内存与文件大小无关。
 *
 * 但"不崩"不能靠"少读"换 —— 漏读的表现是任务进度悄悄少一截，用户查都查不出来。
 * 所以位置不确定的关键行（`Session mode:`）走 readLogHeadTail() 头尾都看，
 * 历史扫描的尾部上限也单独放到 32MB，见下面 MAX_HISTORY_TAIL_BYTES。
 */
const MAX_HEAD_BYTES = 2 * 1024 * 1024;   // 每个日志文件头部最多读 2MB
const MAX_TAIL_BYTES = 4 * 1024 * 1024;   // 每个通知日志尾部最多读 4MB（和实时监听一致）

/**
 * 启动时**历史扫描**用的尾部上限，比实时监听的 4MB 大得多。
 *
 * 为什么不能直接用 4MB：实时监听只需要"上次轮询之后新写的那点内容"，4MB 绰绰有余；
 * 而启动时的历史扫描要**从零重建**最近十几个会话的任务状态，一个会话里通知日志
 * 超过 4MB 时老的事件会被静默丢掉 —— 表现就是"上次做完的任务这次启动又变成没做"。
 *
 * 别以为这是整合包才有的问题：**零售版玩家的 Logs 目录一样能涨到几个 G**
 * （长会话 + 连续几十局，output/application 日志都在涨）。所以这里的数字
 * 描述的是"我们愿意读多少"，不是"玩家日志有多大" ——
 * 配合下面的 scanLogTailChunked()，4MB 的文件和 4GB 的文件占用同一量级内存。
 */
const MAX_HISTORY_TAIL_BYTES = 32 * 1024 * 1024;

/** 历史扫描每次向后读多大一块（内存峰值 ≈ 这个数 + overlap，与日志大小无关） */
const HISTORY_CHUNK_BYTES = 1024 * 1024;
/** 块间重叠：跨块的那条 JSON 至少有一块能完整读到，不会被两边都切成半截 */
const HISTORY_CHUNK_OVERLAP = 64 * 1024;
/**
 * 一次启动所有会话加起来最多读多少。
 *
 * 单个文件 32MB × 12 个会话 = 384MB，全读一遍在机械盘上就是好几秒的主进程同步 I/O，
 * 表现是"刚开软件卡住不动"。这里给个总预算，按会话从新到旧分配，
 * 新的数据优先拿到额度，超了会写 app.log。
 */
const MAX_HISTORY_TOTAL_BYTES = 96 * 1024 * 1024;

/** 从文件头部读最多 maxBytes（超长文件只读开头，末行可能是半截，调用方自己按行切） */
function readLogHead(file, maxBytes = MAX_HEAD_BYTES) {
  let fd = -1;
  try {
    fd = fs.openSync(file, 'r');
    const st = fs.fstatSync(fd);
    const want = Math.min(maxBytes, Math.max(0, st.size));
    if (!want) return '';
    const buf = Buffer.alloc(want);
    const got = fs.readSync(fd, buf, 0, want, 0);
    return buf.toString('utf8', 0, got);
  } catch { return ''; } finally { if (fd >= 0) { try { fs.closeSync(fd); } catch {} } }
}

/** 从文件尾部读最多 maxBytes；返回从**第一个换行之后**开始的部分，避免半条记录 */
function readLogTail(file, maxBytes = MAX_TAIL_BYTES) {
  let fd = -1;
  try {
    fd = fs.openSync(file, 'r');
    const st = fs.fstatSync(fd);
    const want = Math.min(maxBytes, Math.max(0, st.size));
    if (!want) return '';
    const buf = Buffer.alloc(want);
    const got = fs.readSync(fd, buf, 0, want, st.size - want);
    let text = buf.toString('utf8', 0, got);
    if (st.size > want) {
      const nl = text.indexOf('\n');
      if (nl > 0) text = text.slice(nl + 1);
    }
    return text;
  } catch { return ''; } finally { if (fd >= 0) { try { fs.closeSync(fd); } catch {} } }
}

/**
 * 头 + 尾一起读，用来扫 `Session mode:` 这类"位置不确定但一定会有"的行。
 *
 * 只读头部是不够的：玩家在游戏里从 PVE 切到 PVP（或赛季）时，会话目录不变，
 * 新的一条 `Session mode:` 写在中后段。只看头部就会拿**旧模式**去标注后面的事件，
 * 把 PVP 的进度灌进 PVE。文件小（≤ 头+尾上限）时整份读完，内存也就 6MB。
 */
function readLogHeadTail(file) {
  let fd = -1;
  try {
    fd = fs.openSync(file, 'r');
    const st = fs.fstatSync(fd);
    if (!st.size) return '';
    if (st.size <= MAX_HEAD_BYTES + MAX_TAIL_BYTES) {
      const buf = Buffer.alloc(st.size);
      const got = fs.readSync(fd, buf, 0, st.size, 0);
      return buf.toString('utf8', 0, got);
    }
  } catch { return ''; } finally { if (fd >= 0) { try { fs.closeSync(fd); } catch {} } }
  const head = readLogHead(file);
  const tail = readLogTail(file);
  return head && tail ? `${head}\n${tail}` : head || tail;
}

/**
 * 从文件尾部往前**分块**扫描，收集任务事件。
 *
 * 为什么不是一次性 `readLogTail(file, 32MB)`：那样会同时存在一个 32MB 的 Buffer
 * 和一个 32MB+ 的字符串，12 个会话连着读、V8 还没回收，峰值能叠到几百 MB ——
 * 对一个"日志几个 G"的零售版玩家来说，这跟原来的 OOM 只是程度差别。
 * 分块之后内存峰值 ≈ 1MB，**和日志是 4MB 还是 4GB 完全无关**。
 *
 * 块之间留 64KB 重叠：通知 JSON 大约 1~2KB，跨块的那条必然在某一整块里完整出现，
 * 不会被两边都切成半截。重叠带来的重复靠 eventId 去重。
 *
 * @param {string} file
 * @param {{maxBytes?:number, chunkBytes?:number, overlapBytes?:number}} [opts]
 * @returns {{events:Array<object>, size:number, readBytes:number, truncated:boolean}}
 */
function scanLogTailChunked(file, opts = {}) {
  const maxBytes = Number(opts.maxBytes) > 0 ? Number(opts.maxBytes) : MAX_HISTORY_TAIL_BYTES;
  const chunk = Math.max(4096, Number(opts.chunkBytes) > 0 ? Number(opts.chunkBytes) : HISTORY_CHUNK_BYTES);
  const overlap = Math.max(0, Number(opts.overlapBytes) >= 0 ? Number(opts.overlapBytes) : HISTORY_CHUNK_OVERLAP);

  let size = 0;
  try { size = fs.statSync(file).size; } catch { return { events: [], size: 0, readBytes: 0, truncated: false }; }
  const start = Math.max(0, size - maxBytes);
  const events = [];
  const seen = new Set();
  let readBytes = 0;

  let fd = -1;
  try {
    fd = fs.openSync(file, 'r');
    let end = size;
    while (end > start) {
      const from = Math.max(start, end - chunk);
      // 往后再借一点重叠区，保证跨块的 JSON 完整
      const readFrom = Math.max(start, from - overlap);
      const want = end - readFrom;
      if (want <= 0) break;
      const buf = Buffer.alloc(want);
      const got = fs.readSync(fd, buf, 0, want, readFrom);
      if (got <= 0) break;
      readBytes += got;
      const text = buf.toString('utf8', 0, got);
      for (const ev of parseQuestEvents(text)) {
        const key = ev.eventId || `${ev.questId}|${ev.status}|${ev.dt}`;
        if (seen.has(key)) continue;
        seen.add(key);
        events.push(ev);
      }
      end = from;
    }
  } catch { /* 读不了就当没读到，调用方按空处理 */ } finally {
    if (fd >= 0) { try { fs.closeSync(fd); } catch {} }
  }

  // 从后往前扫出来的顺序是反的；按 dt 排回去，下游（mergeQuestProgress）也按 dt 归并
  events.sort((a, b) => (Number(a.dt) || 0) - (Number(b.dt) || 0));
  return { events, size, readBytes, truncated: size > maxBytes };
}

/**
 * 从 `start` 处的 `{` 开始做括号配平，返回对象结尾的下标（找不到返回 -1）。
 * 字符串里的括号不算（`"text": "a{b"` 这种），转义符也跳过。
 */
function objectEndAt(text, start) {
  let depth = 0;
  let inStr = false;
  let esc = false;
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
      if (depth === 0) return i + 1;
    }
  }
  return -1;
}

/**
 * 从一段文本里抠出所有含 `"type": "new_message"` 的 JSON 对象（JSON 可以跨行）。
 *
 * **踩过的坑（2026-12-01，离线整合包日志）**：
 * 原来只往前找**最近的**一个 `{` 当对象开头。零售版日志里 `"type"` 排在对象最前面，
 * 最近的那个 `{` 恰好就是外层对象，所以一直没事。但 SPT 服务端序列化顺序不同，
 * 对象长这样：
 *   { "dialogId": ..., "message": { ... "items": [ { "upd": { ... } } ] }, "type": "new_message" }
 * `"type"` 在**最后**，往前最近的那个 `{` 是 `"upd": {`，它早在 `"type"` 之前就闭合了。
 * 于是 `end` 落到了 `m.index` 前面，`needle.lastIndex = end` **往回跳** →
 * 同一个匹配被反复取出 → 死循环 → `out` 数组一路涨到 4GB 被 OOM 杀掉。
 * 那份日志只有 16KB，却把进程 84 秒撑到内存上限，表现就是"闪退"。
 *
 * 现在两点保证：
 *   1. 往前找 `{` 时，只认**真正包住**这个匹配的那个（它的 `}` 必须在匹配之后）；
 *   2. `lastIndex` 绝不回退，杜绝任何形式的死循环。
 */
function extractNewMessageObjects(text, stats) {
  const out = [];
  const needle = /"type"\s*:\s*"new_message"/g;
  // 防御：日志被污染/格式怪时，别让 out 无限增长
  const MAX_OBJECTS = 200000;
  let m;
  while ((m = needle.exec(text))) {
    if (out.length >= MAX_OBJECTS) break;
    const at = m.index;
    // 往前找**包住**这个匹配的 `{`：最近的几个可能都是已经闭合的嵌套对象
    let start = text.lastIndexOf('{', at);
    let end = -1;
    let tries = 0;
    while (start >= 0 && tries++ < 256) {
      end = objectEndAt(text, start);
      if (end > at) break;             // 找到了：这个 { 一直包到 "type" 之后
      end = -1;
      start = text.lastIndexOf('{', start - 1);
    }
    // 找不到结尾 = 这条 JSON 在日志里是半截的（文件正在写、或者会话被切断了）。
    // 原来直接 continue，用户看到的就是"这条任务没识别到"，而且日志里一个字都没有。
    if (end < 0 || start < 0) {
      if (stats) stats.truncated += 1;
      // 不要动 lastIndex：正则自己会往前走一格，保证有进展
      if (needle.lastIndex <= at) needle.lastIndex = at + 1;
      continue;
    }
    const raw = text.slice(start, end);
    try { out.push(JSON.parse(raw)); } catch {
      // 括号配平了但 JSON 还是坏的（转义字符/编码问题）—— 记下来，别静默吞掉
      if (stats) stats.badJson += 1;
    }
    // 只许前进，不许后退 —— 退一格就是死循环
    needle.lastIndex = Math.max(needle.lastIndex, end);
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
    opts.log(`[任务] 日志解析警告：不完整的记录 ${stats.truncated} 条，损坏的记录 ${stats.badJson} 条（这段文本 ${String(text || '').length} 字节）`);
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
 *
 * 带缓存：实时监听每来一条通知都会问一次（quest-log-watcher），
 * 而这里要读每个 application/backend 日志的头尾，不缓存就是每 800ms 重复几 MB 磁盘读。
 * 键是"文件名 + 大小 + mtime"，日志一追加键就变，缓存自动失效。
 */
const modeTimelineCache = new Map();   // sessionDir -> { key, timeline }
const MODE_TIMELINE_CACHE_MAX = 16;

function sessionModeCacheKey(sessionDir) {
  const parts = [];
  for (const prefix of ['application', 'backend']) {
    let list = [];
    try {
      const re = new RegExp(`^${prefix}_\\d+\\.log$`, 'i');
      list = fs.readdirSync(sessionDir).filter((n) => re.test(n)).sort();
    } catch { list = []; }
    for (const n of list) {
      try {
        const st = fs.statSync(path.join(sessionDir, n));
        parts.push(`${n}:${st.size}:${st.mtimeMs}`);
      } catch {}
    }
  }
  return parts.join('|');
}

function sessionModeTimeline(sessionDir) {
  const key = sessionModeCacheKey(sessionDir);
  const hit = modeTimelineCache.get(sessionDir);
  if (hit && hit.key === key) return [...hit.timeline];

  const entries = [];
  // 逐文件读**头 + 尾**（不拼接成一个大字符串）：整合包日志单文件就能上 GB，
  // 原来 `appText += readFileSync(...)` 是内存爆掉的主因，见 MAX_HEAD_BYTES 那段注释。
  // 之所以还要读尾部：模式切换（PVE -> PVP / 赛季）写在中后段，只看头会标错模式。
  let list = [];
  try { list = fs.readdirSync(sessionDir).filter((n) => /application_\d+\.log$/i.test(n)).sort(); } catch {}
  for (const n of list) {
    const text = readLogHeadTail(path.join(sessionDir, n));
    if (!text) continue;
    for (const line of text.split(/\r?\n/)) {
      const mm = line.match(/Session mode:\s*([A-Za-z0-9_-]+)/);
      if (!mm) continue;
      const ts = logLineEpoch(line);
      const mode = modeFromSessionToken(mm[1]);
      if (ts != null && mode) entries.push({ ts, mode });
    }
  }
  if (entries.length) {
    // 头尾两段可能有重叠（文件刚好在头尾之间被改写），同一 (ts, mode) 只留一条
    const seen = new Set();
    const timeline = entries
      .filter((e) => { const k = `${e.ts}|${e.mode}`; if (seen.has(k)) return false; seen.add(k); return true; })
      .sort((a, b) => a.ts - b.ts);
    return cacheModeTimeline(sessionDir, key, timeline);
  }

  // 老日志没有 Session mode：用网关域名兜底（取出现次数最多的那个）。
  const hosts = new Map();
  try { list = fs.readdirSync(sessionDir).filter((n) => /backend_\d+\.log$/i.test(n)).sort(); } catch { list = []; }
  for (const n of list) {
    const text = readLogHead(path.join(sessionDir, n));
    if (!text) continue;
    for (const m of text.matchAll(/https:\/\/(gw-[a-z0-9-]+)\.escapefromtarkov\.com/gi)) {
      const host = m[1].toLowerCase();
      hosts.set(host, (hosts.get(host) || 0) + 1);
    }
  }
  const top = [...hosts.entries()].sort((a, b) => b[1] - a[1])[0];
  const fallback = top ? modeFromGatewayHost(top[0]) : null;
  return cacheModeTimeline(sessionDir, key, fallback ? [{ ts: 0, mode: fallback }] : []);
}

function cacheModeTimeline(sessionDir, key, timeline) {
  if (modeTimelineCache.size >= MODE_TIMELINE_CACHE_MAX) {
    const oldest = modeTimelineCache.keys().next().value;
    if (oldest !== undefined) modeTimelineCache.delete(oldest);
  }
  modeTimelineCache.set(sessionDir, { key, timeline });
  return [...timeline];
}

/** 测试用：清掉模式时间线缓存 */
function clearModeTimelineCache() { modeTimelineCache.clear(); }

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
 * @param {{maxSessions?:number, all?:boolean, log?:Function, maxTailBytes?:number,
 *          totalBytes?:number, chunkBytes?:number, overlapBytes?:number}} [opts]
 *   默认最近 40 个会话；`all: true` = **不限会话数，整个目录都扫**（设置页「重新读取」用，
 *   用户 2026-12-11 明确要求）；`maxTailBytes`/`totalBytes`/`chunkBytes` 一般不用传（留给测试压小）
 */
function scanLogRoot(root, opts = {}) {
  // **`all` 与 `maxSessions` 是两种语义，别混**：`all` 是"用户手动重读，整个目录都要"，
  // 启动扫描仍然靠 `maxSessions` 限制（只读最近 12 个，见 main.js#scanQuestLogHistory）。
  const all = opts.all === true;
  const maxSessions = all ? Infinity : (Number(opts.maxSessions) > 0 ? Number(opts.maxSessions) : 40);
  const log = typeof opts.log === 'function' ? opts.log : null;
  const maxTail = Number(opts.maxTailBytes) > 0 ? Number(opts.maxTailBytes) : MAX_HISTORY_TAIL_BYTES;
  const totalBytes = Number(opts.totalBytes) > 0 ? Number(opts.totalBytes) : MAX_HISTORY_TOTAL_BYTES;
  let dirs = [];
  let found = 0;
  try {
    dirs = fs.readdirSync(root)
      .filter((n) => /^log_/i.test(n))
      .map((n) => {
        const full = path.join(root, n);
        // **按时间排，不按字符串**（和实时监听同一个口径，见 sessionDirTime）：
        // `log_2026.11.20_9-27-38` 的字符串比 `log_2026.11.20_10-24-50` 大（'9' > '1'），
        // 按字符串降序会把早上 9 点那场当成最新的。后果不只是顺序错 ——
        // 下面 96MB 的总预算是"从新到旧"花的，排错就等于把额度花在旧会话上，
        // 真正的新进度反而读不到。
        const t = sessionDirTime(n, full);
        return { name: n, full, ts: t ? t.timestamp : 0 };
      })
      .filter((d) => { try { return fs.statSync(d.full).isDirectory(); } catch { return false; } })
      .sort((a, b) => b.ts - a.ts || b.name.localeCompare(a.name));
    found = dirs.length;
    // 只保留要扫的那一段（`all` 时整份保留）。slice 传 Infinity 也等价于"全部"，
    // 但这里显式分支更好读，省得以后有人以为 Infinity 会被 toInteger 截掉。
    if (!all && dirs.length > maxSessions) dirs = dirs.slice(0, maxSessions);
  } catch { return { root, modes: {}, events: [], sessions: 0, totalSessions: 0 }; }

  const events = [];
  // 总预算按"从新到旧"花：新的会话先拿额度，最老的那几个可能读不到，但那是可以接受的取舍
  let budget = totalBytes;
  let warnedBudget = false;
  outer:
  for (const d of dirs) {
    const timeline = sessionModeTimeline(d.full);
    for (const file of notificationFiles(d.full)) {
      // 只读尾部：历史扫描关心的是"最近发生了什么"，几个月前的通知没有意义。
      // 读法是**分块从后往前**（scanLogTailChunked），内存和日志大小无关 ——
      // 零售版玩家的 Logs 一样能到几个 G，一次性 alloc 32MB 的缓冲没必要。
      if (budget <= 0) {
        if (log && !warnedBudget) {
          warnedBudget = true;
          log(`[任务] 历史日志读取上限 ${(totalBytes / 1048576).toFixed(0)} MB 已用完，`
            + `更早的会话（${d.name} 及之前）没有扫描，任务进度可能少一截`);
        }
        break outer;
      }
      const cap = Math.min(maxTail, budget);
      const r = scanLogTailChunked(file, {
        maxBytes: cap,
        chunkBytes: opts.chunkBytes,
        overlapBytes: opts.overlapBytes,
      });
      budget -= r.readBytes;
      // 真被截断了要说出来：不然用户看到的就是"任务进度莫名其妙少了一截"，
      // app.log 里却一个字都没有（和半截 JSON 静默跳过是同一类坑）。
      if (log && r.truncated) {
        log(`[任务] 日志 ${path.basename(file)} 共 ${(r.size / 1048576).toFixed(1)} MB，`
          + `超过本次读取上限 ${(cap / 1048576).toFixed(1)} MB，只读了末尾部分，更早的任务事件被跳过`);
      }
      for (const ev of r.events) {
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
  return { root, modes, events, sessions: dirs.length, totalSessions: found };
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
  readLogHead,
  readLogTail,
  readLogHeadTail,
  scanLogTailChunked,
  MAX_HEAD_BYTES,
  MAX_TAIL_BYTES,
  MAX_HISTORY_TAIL_BYTES,
  MAX_HISTORY_TOTAL_BYTES,
  HISTORY_CHUNK_BYTES,
  HISTORY_CHUNK_OVERLAP,
  clearModeTimelineCache,
};
