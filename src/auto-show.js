'use strict';

/**
 * 「开始匹配自动打开地图 / 打完自动收起」的纯决策逻辑（不碰窗口、不碰定时器，方便单测）。
 *
 * 用户要求：识别到开始匹配就把地图弹出来，一局结束再收回去，并且设置里给个开关。
 *
 * 日志依据（1.1.5.1 实测见 test/auto-show-map.test.js 里的时间线；1.3.0.1 起有变化）：
 *   开始匹配   |application|Matching with group id: N        -> parsers: 'matching-start'
 *              —— 1.3.0.1 的日志里这一行**不再出现**（翻遍多个会话确认），
 *                 一局的开头直接是 MatchingCompleted:0。所以它也要当开图信号。
 *   已经进图   |application|GameStarted:...                  -> 'game-started'
 *   一局结束   |application|CompleteSelectedProfile ProfileId:...
 *              —— 打完（撤离/阵亡）回到菜单时，游戏会重新加载一次档案。
 *              进图那一刻**不会**有这一行（只有启动游戏和回菜单时有），所以拿它当"结束"最干净。
 *              日志里没有 GameEnded / EndOfRaid 这类明确的结束行（已翻遍 134 个会话确认）。
 *
 * 两个必须处理的坑：
 *  1) 启动时日志监听器会回补一大段历史，里面可能有上一次的"开始匹配"——
 *     不按时间过滤的话，一开程序就会莫名其妙把地图弹出来（用 staleMs 挡掉）。
 *  2) 同一局里 matching-start / matching-completed 可能重复出现（重连/换节点），
 *     不能每次都抢焦点（用 phase 去重：只要不在 idle，就不再触发）。
 */

const DEFAULT_STALE_MS = 60_000;

/**
 * @param {object} [opts]
 * @param {boolean} [opts.enabled] 开关初值（设置里的 autoShowMap）
 * @param {() => number} [opts.now] 当前时间（测试塞假时钟）
 * @param {number} [opts.staleMs] 比这更旧的日志事件直接忽略
 * @param {(msg: string) => void} [opts.log] 诊断日志
 */
function createAutoShow(opts = {}) {
  const now = typeof opts.now === 'function' ? opts.now : () => Date.now();
  const staleMs = Number.isFinite(opts.staleMs) ? opts.staleMs : DEFAULT_STALE_MS;
  const log = typeof opts.log === 'function' ? opts.log : () => {};

  let enabled = Boolean(opts.enabled);
  let phase = 'idle'; // idle | matching | in-raid
  let inTransit = false;   // 刚收到 transit，紧接着的 profile-selected 不算局末

  return {
    get enabled() { return enabled; },
    get phase() { return phase; },

    setEnabled(v) {
      const next = Boolean(v);
      if (next === enabled) return;
      enabled = next;
      log(`自动开图：${next ? '开' : '关'}`);
      // 关掉时把状态复位，重新打开后仍能从下一条日志正常触发
      if (!next) phase = 'idle';
    },

    /** 用户手动开/关了窗口：状态复位，别拿旧状态去替他做下一个决定 */
    reset() { phase = 'idle'; },

    /**
     * 喂一条日志事件。
     * @param {{type:string, ts?:number}} ev
     * @returns {'show'|'minimize'|null} 需要主进程做的事
     */
    feed(ev) {
      if (!enabled || !ev || !ev.type) return null;
      if (Number.isFinite(ev.ts) && ev.ts > 0 && now() - ev.ts > staleMs) return null; // 历史回放，不理会

      // 1.3.0.1 起日志里没有 "Matching with group id" 了，一局的开头直接是
      // MatchingCompleted —— 两个都当开图信号，phase 去重保证同局只弹一次
      if (ev.type === 'matching-start' || ev.type === 'matching-completed') {
        if (phase !== 'idle') return null; // 同一局的重复行 / 已经在局内
        phase = 'matching';
        log(`自动开图：识别到${ev.type === 'matching-start' ? '开始匹配' : '匹配完成（1.3.0.1 无开始匹配行）'}`);
        return 'show';
      }
      if (ev.type === 'game-started') {
        phase = 'in-raid';
        return null;
      }
      // **转移（transit）不是局末**（用户 2026-11-27：转移时小地图自己关了）：
      // 转移后游戏回大厅加载再进新图，中间必然有一条 profile-selected ——
      // 那行平时代表"本局结束"，转移时它只是过场。打个标记让它别收地图。
      if (ev.type === 'transit') {
        inTransit = true;
        phase = 'matching';   // 新图马上要来
        log('自动开图：识别到转移（transit），保持地图打开');
        return 'show';
      }
      if (ev.type === 'profile-selected') {
        if (inTransit) {
          inTransit = false;
          phase = 'matching';
          log('自动开图：转移途中的 profile-selected，忽略（不收地图）');
          return null;
        }
        // 只有"本来在局内/在匹配"才算结束；启动游戏、换档案时的这一行不能当成打完
        if (phase === 'idle') return null;
        phase = 'idle';
        log('自动开图：识别到本局结束，收起地图');
        return 'minimize';
      }
      return null;
    },
  };
}

module.exports = { createAutoShow, DEFAULT_STALE_MS };
