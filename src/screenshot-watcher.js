'use strict';

/**
 * 截图目录监听器（沿用原客户端思路：fs.watch + 文件名解析）
 * 新截图（文件名携带位置/朝向）→ onPosition({x,y,z,quaternion,file,at})
 */
const fs = require('fs');
const path = require('path');
const { parseScreenshotFilename } = require('./parsers');

/**
 * `seen` 最多记多少条基线。
 *
 * 游戏截图文件名带时间戳、不会原地改写，所以"见过的名字"以后基本不用再 stat ——
 * 但 `seen` 本身会随着截图越攒越多（一次开黑几十张，几百次启动就是上千条）。
 * 超过这个数就把最旧的裁掉，并记下裁剪时的最大 mtime 当"历史线"：
 * 之后 rescan 遇到不在 seen 里、mtime 又早于历史线的文件，只补 sig、不当作新截图。
 */
const MAX_SEEN = 2000;

class ScreenshotWatcher {
  /**
   * @param {string} dir 截图目录（默认 文档\Escape from Tarkov\Screenshots）
   * @param {(pos) => void} onPosition
   * @param {(info) => void} [onStatus]
   * @param {(file: {file: string, at: number}) => void} [onAny] 任意新 PNG（不管文件名能不能解析出坐标）
   */
  constructor(dir, onPosition, onStatus, onAny) {
    this.dir = dir;
    this.onPosition = onPosition;
    this.onStatus = onStatus || (() => {});
    // 「截图添加任务」要的是**所有**新截图：任务界面截出来的图不一定带坐标，
    // 文件名解析失败也得收（否则用户在任务页按 Print Screen 会一张都收不到）。
    this.onAny = onAny || null;
    this.seen = new Map(); // name -> "size:mtimeMs"
    // 被 MAX_SEEN 裁掉的条目的最大 mtime：早于它的文件算历史文件，不再触发事件
    this.floorMtimeMs = 0;
    this.watcher = null;
    this.rescanTimer = null;
    this.state = 'idle';
    // 最近一张截图的文件 mtime（主界面状态栏显示「截图: HH:MM」；0 = 还没截过图）
    this.latestAt = 0;
  }

  start() {
    if (!this.dir && !fs.existsSync(this.dir)) {
      this.state = 'missing';
      this.onStatus({ state: 'missing', dir: this.dir, lastShotAt: 0 });
      return;
    }
    this.rescan(true);
    try {
      this.watcher = fs.watch(this.dir, (event, filename) => {
        if (!filename) return;
        // 部分环境 rename/change 事件不稳定，节流 + 延迟再确认
        if (this.rescanTimer) clearTimeout(this.rescanTimer);
        this.rescanTimer = setTimeout(() => this.rescan(false), 80);
      });
      this.state = 'watching';
      this.onStatus({ state: 'watching', dir: this.dir, lastShotAt: this.latestAt });
    } catch (e) {
      // FS 事件不可用时退化为轮询
      this.state = 'polling';
      this.onStatus({ state: 'polling', dir: this.dir, error: e.message, lastShotAt: this.latestAt });
      // 第一次 rescan(true) 已经建好基线，轮询必须用 false 才会真的通知新截图
      this.rescanTimer = setInterval(() => this.rescan(false), 1000);
    }
  }

  stop() {
    if (this.watcher) { this.watcher.close(); this.watcher = null; }
    if (this.rescanTimer) { clearInterval(this.rescanTimer); this.rescanTimer = null; }
  }

  setDir(dir) {
    this.stop();
    this.dir = dir;
    this.seen.clear();
    this.floorMtimeMs = 0;
    this.latestAt = 0;
    this.state = 'idle';
    this.start();
  }

  /** 基线超上限时裁到最新 MAX_SEEN 条，并抬高历史线 */
  #trimSeen() {
    if (this.seen.size <= MAX_SEEN) return;
    const rows = [];
    for (const [name, sig] of this.seen) {
      const mt = Number(String(sig).split(':')[1]) || 0;
      rows.push([name, mt]);
    }
    rows.sort((a, b) => a[1] - b[1]);            // 旧的在前
    const drop = rows.length - MAX_SEEN;
    for (let i = 0; i < drop; i += 1) {
      if (rows[i][1] > this.floorMtimeMs) this.floorMtimeMs = rows[i][1];
      this.seen.delete(rows[i][0]);
    }
  }

  rescan(initial) {
    let names;
    try {
      names = fs.readdirSync(this.dir);
    } catch {
      return;
    }
    let latestChanged = false;
    for (const name of names) {
      if (!name.toLowerCase().endsWith('.png')) continue;
      // 见过的文件名不再 stat：游戏截图名带时间戳、不会被原地改写。
      // 原来每次 fs.watch 事件都要对整目录每张 PNG statSync，截图攒到几百张时
      // 每次事件（80ms 节流后）就是几百次同步 IO，全钉在主进程上。
      if (!initial && this.seen.has(name)) continue;
      const full = path.join(this.dir, name);
      let st;
      try { st = fs.statSync(full); } catch { continue; }
      const prev = this.seen.get(name);
      const sig = `${st.size}:${st.mtimeMs}`;
      if (prev && prev === sig) continue;
      // 「最近一次截图时间」：目录里最新的 PNG（启动时先扫历史，之后每次新截图更新）。
      // 用 mtime 而不是 Date.now()：游戏写盘时间和事件到达时间可能差几百毫秒。
      if (st.mtimeMs > this.latestAt) {
        this.latestAt = st.mtimeMs;
        latestChanged = true;
      }
      // 历史文件（早于被裁掉的基线）：只补 sig，不通知 —— 否则每次启动都会把
      // 几百张老截图重新当成新截图塞进「截图添任务」。
      const stale = !prev && !initial && st.mtimeMs <= this.floorMtimeMs;
      this.seen.set(name, sig);
      if (stale) continue;
      // 先通知"有新截图"（调用方可能要复制文件），再走定位解析 ——
      // 开了"自动删除截图"时 applyPosition 会把原图删掉，顺序反了就没得复制了。
      if (!initial && this.onAny) {
        try { this.onAny({ file: name, at: Date.now() }); } catch {}
      }
      const parsed = parseScreenshotFilename(name);
      if (!parsed) continue;
      if (!initial) this.onPosition({ ...parsed, at: Date.now() });
    }
    if (!initial && latestChanged && (this.state === 'watching' || this.state === 'polling')) {
      // 新截图进来立刻广播一次状态，主界面状态栏的「截图: HH:MM」才会实时变
      this.onStatus({ state: this.state, dir: this.dir, lastShotAt: this.latestAt });
    }
    this.#trimSeen();
  }

  /** 手动导入一张截图（最近一次） */
  latest() {
    let names;
    try { names = fs.readdirSync(this.dir); } catch { return null; }
    const pngs = names.filter((n) => n.toLowerCase().endsWith('.png')).sort();
    for (let i = pngs.length - 1; i >= 0; i--) {
      const parsed = parseScreenshotFilename(pngs[i]);
      if (parsed) return parsed;
    }
    return null;
  }
}

module.exports = { ScreenshotWatcher };
