'use strict';

/**
 * 实时任务通知监听：轮询最新会话的 push-notifications_*.log。
 *
 * 不跟 output_*.log：那是同一批通知的重复副本，读它只会把事件翻倍。
 * 文件本身很小（几十 KB），变化时整份重读 + eventId 去重，比维护半行 JSON 偏移稳。
 */
const fs = require('fs');
const path = require('path');
const {
  parseQuestEvents,
  sessionModeTimeline,
  modeAt,
  normalizeMode,
} = require('./quest-events');
// 会话目录的时间口径必须和地图监听一致（见 sessionDirTime 的注释：按字符串排会选错会话）
const { sessionDirTime } = require('./log-watcher');

/** 单次最多读日志尾部这么多字节（模组日志可能几百 MB，全读会 OOM） */
const MAX_READ_BYTES = 4 * 1024 * 1024;

/**
 * 上一轮末尾留这么多字符，下一轮拼回去再解析。
 *
 * 增量读的代价是"读到半条"：日志是一段段写进去的，正好在两条通知中间切断时，
 * 这一轮只能看到前半截。留一截重叠区，下一轮就能把整条拼出来；
 * 重复的那部分靠 eventId 去重，不会重复计数。
 */
const CARRY_CHARS = 8 * 1024;

const POLL_MS = 800;

class QuestLogWatcher {
  constructor(root, onEvents, onStatus, log) {
    this.root = root;
    this.onEvents = onEvents || (() => {});
    this.onStatus = onStatus || (() => {});
    // 解析告警出口（半截 JSON / 坏 JSON）—— 用户 2026-11-28 报「任务识别有时候不识别」
    this.log = typeof log === 'function' ? log : (() => {});
    this.timer = null;
    this.session = null;
    this.file = null;
    this.offset = 0;      // 已经读到文件的哪个字节
    this.mtimeMs = 0;     // 上次读的时候文件多大年纪（判断原地重写）
    this.carry = '';      // 上一轮末尾的重叠区
    this.seen = new Set();
  }

  start() {
    if (this.timer) return;
    this.scan();
    this.timer = setInterval(() => this.scan(), POLL_MS);
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  setRoot(root) {
    this.stop();
    this.root = root;
    this.session = null;
    this.file = null;
    this.offset = 0;
    this.mtimeMs = 0;
    this.carry = '';
    this.seen.clear();
    this.start();
  }

  /**
   * 最新的会话目录。
   *
   * **按时间排，不按字符串**：`log_2026.11.20_9-27-38` 的字符串比 `log_2026.11.20_10-24-50`
   * 大（'9' > '1'），按字符串降序会把早上 9 点那场当成最新的 —— 2026-11-22 就是这么
   * 盯着一个旧会话、任务一直不同步的。口径和地图监听共用 sessionDirTime()。
   */
  latestSession() {
    let names = [];
    try {
      names = fs.readdirSync(this.root).filter((n) => /^log_/i.test(n));
    } catch { return null; }
    let rootMtime = null;
    try { rootMtime = fs.statSync(this.root).mtimeMs; } catch { this.dirCache = null; return null; }
    if (this.dirCache && this.dirCache.mtimeMs === rootMtime) return this.dirCache.top;

    const dirs = [];
    let hasFallback = false;
    for (const n of names) {
      const full = path.join(this.root, n);
      try { if (!fs.statSync(full).isDirectory()) continue; } catch { continue; }
      const t = sessionDirTime(n, full);
      if (!t) continue;
      if (!t.version) hasFallback = true;   // 兜底口径靠文件 mtime，根目录 mtime 不跟着变
      dirs.push({ name: n, full, ts: t.timestamp });
    }
    dirs.sort((a, b) => b.ts - a.ts || b.name.localeCompare(a.name));
    const top = dirs[0] ? { name: dirs[0].name, full: dirs[0].full } : null;
    this.dirCache = hasFallback ? null : { mtimeMs: rootMtime, top };
    return top;
  }

  scan() {
    const ses = this.latestSession();
    if (!ses) return;
    if (ses.name !== this.session) {
      this.session = ses.name;
      this.file = null;
      this.offset = 0;
      this.mtimeMs = 0;
      this.carry = '';
      this.seen.clear();
      this.onStatus({ state: 'watching', session: ses.name });
    }
    let file = null;
    try {
      file = fs.readdirSync(ses.full).filter((n) => /push-notifications_\d+\.log$/i.test(n)).sort()[0] || null;
    } catch { return; }
    if (!file) return;
    const full = path.join(ses.full, file);
    if (full !== this.file) {   // 换文件了：从头（或尾部，见下）重新跟
      this.file = full;
      this.offset = 0;
      this.mtimeMs = 0;
      this.carry = '';
    }
    let st;
    try { st = fs.statSync(full); } catch { return; }

    /**
     * **没有新内容就一个字节都不读。**
     *
     * 用户 2026-12-01：「日志识别任务不要一直读取，只在接取或完成任务的时候才读」。
     * 原来只要 size/mtime 变了就把整个尾部 4MB 重读一遍再全量重解析 —— 一局打下来
     * 几十条通知就是几十次 4MB 读 + 几十次全量正则，纯属白烧。
     * 现在记住读到哪了，只读**新增的那一段**（通常几十~几百字节）；
     * 文件没长就 return，连 open 都不做。statSync 仍然每轮一次，但那是纯元数据，不读盘内容。
     */
    const sameSize = st.size === this.offset;
    if (sameSize && st.mtimeMs === this.mtimeMs) return;
    // 变短 = 被轮转/清空；长度没变但 mtime 变了 = 原地重写。两种都得从头再来
    if (st.size < this.offset || sameSize) {
      this.offset = 0;
      this.carry = '';
    }

    let from = this.offset;
    if (st.size - from > MAX_READ_BYTES) {
      // 积压太多（软件关了很久 / 日志疯长）：只追最后 4MB，前面的交给历史扫描
      from = st.size - MAX_READ_BYTES;
      this.carry = '';
      this.log(`[任务] 新增日志积压 ${((st.size - this.offset) / 1048576).toFixed(1)} MB 超过上限，`
        + `只读最后 ${MAX_READ_BYTES / 1048576} MB`);
    }
    const want = st.size - from;
    let chunk = '';
    try {
      const fd = fs.openSync(full, 'r');
      try {
        const buf = Buffer.alloc(want);
        const got = fs.readSync(fd, buf, 0, want, from);
        chunk = buf.toString('utf8', 0, got);
      } finally { try { fs.closeSync(fd); } catch {} }
    } catch { return; }
    // 先把偏移推上去：解析炸了也不能卡在原地每轮重读同一段
    this.offset = st.size;
    this.mtimeMs = st.mtimeMs;

    const text = this.carry + chunk;
    this.carry = text.length > CARRY_CHARS ? text.slice(-CARRY_CHARS) : text;

    const timeline = sessionModeTimeline(ses.full);
    const events = [];
    try {
      for (const ev of parseQuestEvents(text, { log: (m) => this.log(m) })) {
        if (ev.eventId && this.seen.has(ev.eventId)) continue;
        if (ev.eventId) this.seen.add(ev.eventId);
        if (this.seen.size > 100000) this.seen.clear();   // 防无限增长
        events.push({ ...ev, mode: normalizeMode(modeAt(timeline, ev.dt)), session: ses.name });
      }
    } catch (e) {
      this.log(`[任务] 解析新增日志失败，这段跳过：${(e && e.message) || e}`);
      return;
    }
    if (events.length) {
      // 回调（主进程里的合并/广播）出问题不能把这一轮扫描炸掉 —— scan() 是跑在
      // setInterval 里的，异常会一路冒到定时器回调外面。主进程虽然挂了全局兜底，
      // 但"每 1 秒炸一次"会把日志刷爆、界面卡死，表现和闪退差不多。
      // 2026-12-01 整合包用户反馈的崩溃链就从这类没隔离的路径开始。
      try {
        this.onEvents(events);
      } catch (e) {
        this.log(`[任务] 事件处理失败，本轮跳过：${(e && e.message) || e}`);
      }
    }
  }
}

module.exports = { QuestLogWatcher, POLL_MS };
