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
    this.signature = '';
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
    this.signature = '';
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
      this.signature = '';
      this.seen.clear();
      this.onStatus({ state: 'watching', session: ses.name });
    }
    let file = null;
    try {
      file = fs.readdirSync(ses.full).filter((n) => /push-notifications_\d+\.log$/i.test(n)).sort()[0] || null;
    } catch { return; }
    if (!file) return;
    const full = path.join(ses.full, file);
    let st;
    try { st = fs.statSync(full); } catch { return; }
    const sig = `${full}:${st.size}:${st.mtimeMs}`;
    if (sig === this.signature) return;
    this.signature = sig;
    // **只读文件尾部**（用户 2026-11-23：整合包/模组的日志能到几百 MB，
    // 整个 readFileSync + 全量解析会把内存吃到 4500MB，直接起不来）。
    // 任务通知只关心最近的，尾部 4MB 足够覆盖一局甚至几局。
    let text = '';
    try {
      if (st.size > MAX_READ_BYTES) {
        const fd = fs.openSync(full, 'r');
        try {
          const buf = Buffer.alloc(MAX_READ_BYTES);
          fs.readSync(fd, buf, 0, MAX_READ_BYTES, st.size - MAX_READ_BYTES);
          text = buf.toString('utf8');
        } finally { try { fs.closeSync(fd); } catch {} }
        // 第一行多半被截断了：从第一个换行之后开始，免得解析出半条记录
        const nl = text.indexOf('\n');
        if (nl > 0) text = text.slice(nl + 1);
      } else {
        text = fs.readFileSync(full, 'utf8');
      }
    } catch { return; }
    const timeline = sessionModeTimeline(ses.full);
    const events = [];
    for (const ev of parseQuestEvents(text, { log: (m) => this.log(m) })) {
      if (ev.eventId && this.seen.has(ev.eventId)) continue;
      if (ev.eventId) this.seen.add(ev.eventId);
      if (this.seen.size > 100000) this.seen.clear();   // 防无限增长
      events.push({ ...ev, mode: normalizeMode(modeAt(timeline, ev.dt)), session: ses.name });
    }
    if (events.length) this.onEvents(events);
  }
}

module.exports = { QuestLogWatcher, POLL_MS };
