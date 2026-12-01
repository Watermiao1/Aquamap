'use strict';

/**
 * 三狗（Goon Squad）追踪：抓 eftarkov 的上报页，判断"你正要打的地图最近有没有人报三狗"。
 *
 * 数据来源：https://www.eftarkov.com/goon?mode=pve&report_scope=pve_local（本地）/ pve_online（线上）
 * 服务端渲染的 HTML，行长这样：
 *   <div class="goon-report-row"><strong>海关</strong><span>线上</span><span>上报人</span><time>11 分钟前</time>
 *
 * **只做 PVE**（用户 2026-11-22：「PVP 和 PVPS 不做这个功能」）。
 * 注意站点自己的提示：1.3 之后 PVE **在线**模式因为预创建房间，三狗会同时刷在所有图；
 * 只有 PVE **本地**（离线）才是轮换地图。所以提示文案里必须把"本地/线上"标出来，别误导。
 */

/** 三狗会刷的四张图：站点上的中文名 -> 我们内部的 mapKey */
const GOON_MAPS = {
  海关: 'customs',
  森林: 'woods',
  灯塔: 'lighthouse',
  海岸线: 'shoreline',
};

const GOON_MAP_KEYS = Object.values(GOON_MAPS);

/** 两个上报范围（都在 PVE 下） */
const GOON_SCOPES = [
  {
    scope: 'pve_local',
    label: '本地',
    url: 'https://www.eftarkov.com/goon?mode=pve&report_scope=pve_local',
  },
  {
    scope: 'pve_online',
    label: '线上',
    url: 'https://www.eftarkov.com/goon?mode=pve&report_scope=pve_online',
  },
];

/** 一行报告：地图 / 环境 / 上报人 / 相对时间 */
const ROW_RE = /class="goon-report-row"><strong>([^<]*)<\/strong><span>([^<]*)<\/span><span>([^<]*)<\/span><time>([^<]*)<\/time>/g;

/**
 * 相对时间 -> 分钟数（"11 分钟前" = 11）。认不出来给 null（排序时排到最后）。
 * 站点只用这几种写法，多认几个单位不吃亏。
 */
function parseAgoMinutes(text) {
  const s = String(text || '').trim();
  if (!s) return null;
  if (/刚刚|刚才/.test(s)) return 0;
  const m = s.match(/(\d+(?:\.\d+)?)\s*(秒|分钟|分|小时|时|天|周)/);
  if (!m) return null;
  const n = Number(m[1]);
  if (!Number.isFinite(n)) return null;
  switch (m[2]) {
    case '秒': return n / 60;
    case '分钟':
    case '分': return n;
    case '小时':
    case '时': return n * 60;
    case '天': return n * 1440;
    case '周': return n * 10080;
    default: return null;
  }
}

/**
 * 解析一个上报页。
 * @param {string} html
 * @param {{scope?:string,label?:string}} [meta] 这一页属于哪个范围（本地/线上）
 * @returns {Array<{map:string, mapKey:string|null, env:string, reporter:string, agoText:string, minutes:number|null, scope:string}>}
 */
function parseReports(html, meta = {}) {
  const out = [];
  const text = String(html || '');
  ROW_RE.lastIndex = 0;
  let m;
  while ((m = ROW_RE.exec(text))) {
    const map = m[1].trim();
    out.push({
      map,
      mapKey: GOON_MAPS[map] || null,
      env: m[2].trim(),
      reporter: m[3].trim(),
      agoText: m[4].trim(),
      minutes: parseAgoMinutes(m[4]),
      scope: meta.label || meta.scope || '',
    });
  }
  return out;
}

/** PVE 线上：这张图 2 小时内有上报就算（刷新机制和本地不一样，用户 2026-11-22） */
// 用户 2026-11-26：只认「本图 + 一小时内」的三狗报告（本地/线上都算）
const ALERT_WINDOW_MIN = 60;

/** 报告属于哪个范围（兼容 label 与 scope 两种写法） */
function scopeOf(r) {
  const s = String((r && (r.scope || r.env)) || '');
  if (s === '本地' || s === 'pve_local') return 'local';
  if (s === '线上' || s === 'pve_online') return 'online';
  return 'other';
}

/**
 * 判断要不要提醒。
 *
 * 两条规则**分开算**（用户 2026-11-22）：
 *   - **本地**：三狗只轮换一张图，所以看"最近 3 条本地上报"里有没有这张图；
 *   - **线上**：因为预创建房间三狗会同时刷在多张图，所以只要这张图 **2 小时内**有人报过就算。
 * 日志里分不清玩家开的是本地还是线上（`Session mode` 两边都是 Pve，`Local game matching`
 * 这种行时有时无），所以两条都判、命中任意一条就提醒，文案里写明是哪条规则命中的。
 *
 * @param {Array} reports 合并后的报告
 * @param {string} mapKey 玩家要打的图
 * @param {{latest?:number, show?:number}} [opts] latest=本地看最近几条（默认 3），show=弹窗里列几条（默认 7）
 */
function pickGoonAlert(reports, mapKey, opts = {}) {
  const latest = Number(opts.latest) > 0 ? Number(opts.latest) : 3;
  const show = Number(opts.show) > 0 ? Number(opts.show) : 7;
  const all = (Array.isArray(reports) ? reports : [])
    .filter((r) => r && r.map)
    // 时间越近越靠前；认不出时间的排最后
    .sort((a, b) => (a.minutes == null ? Infinity : a.minutes) - (b.minutes == null ? Infinity : b.minutes));

  const local = all.filter((r) => scopeOf(r) === 'local');
  const online = all.filter((r) => scopeOf(r) === 'online');

  // **只认「本图 + 一小时内」的报告**（用户 2026-11-26）：
  // 原来的口径是「本地只看最近 3 条、线上看 120 分钟」—— 两套尺子，
  // 本地那 3 条里可能有几小时前的旧报告。现在统一成 ALERT_WINDOW_MIN。
  const inWindow = (r) => r.mapKey === mapKey && r.minutes != null && r.minutes <= ALERT_WINDOW_MIN;
  const localHits = local.filter(inWindow);
  const onlineHits = online.filter(inWindow);
  const localCount = localHits.length;
  const onlineCount = onlineHits.length;

  const reason = localCount && onlineCount ? 'both'
    : localCount ? 'local'
      : onlineCount ? 'online' : null;

  return {
    hit: !!reason,
    mapKey,
    reason,
    localCount,
    onlineCount,
    recent: all.slice(0, latest),
    list: all.slice(0, show),
    // 弹窗左右两栏：本地在左、线上在右，各列最新 show 条（用户 2026-11-22）
    localList: local.slice(0, show),
    onlineList: online.slice(0, show),
    count: localCount + onlineCount,
    scopes: [...new Set([...localHits, ...onlineHits]
      .filter((r) => r.mapKey === mapKey)
      .map((r) => r.scope || r.env || '')
      .filter(Boolean))],
  };
}

/**
 * 拉两个 PVE 上报页并合并。任何一页失败就用另一页；两页都失败就抛。
 * @param {{fetchImpl?:Function, timeoutMs?:number}} [opts] 测试时可注入假 fetch
 */
async function fetchGoonReports(opts = {}) {
  const doFetch = typeof opts.fetchImpl === 'function' ? opts.fetchImpl : globalThis.fetch;
  const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : 8000;
  if (typeof doFetch !== 'function') throw new Error('当前环境没有 fetch');

  const tasks = GOON_SCOPES.map(async (s) => {
    const ctl = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = ctl ? setTimeout(() => { try { ctl.abort(); } catch {} }, timeoutMs) : null;
    try {
      const res = await doFetch(s.url, {
        headers: { 'User-Agent': 'Mozilla/5.0 (tarkov-offline-map goon-alert)' },
        signal: ctl ? ctl.signal : undefined,
      });
      if (!res || !res.ok) throw new Error(`HTTP ${res ? res.status : '?'}`);
      const html = await res.text();
      return parseReports(html, s);
    } finally {
      if (timer) clearTimeout(timer);
    }
  });

  const settled = await Promise.allSettled(tasks);
  const reports = [];
  const errors = [];
  for (const r of settled) {
    if (r.status === 'fulfilled') reports.push(...r.value);
    else errors.push((r.reason && r.reason.message) || String(r.reason));
  }
  if (!reports.length) throw new Error(errors.join(' / ') || '没抓到任何上报');
  return reports;
}

module.exports = {
  GOON_MAPS,
  GOON_MAP_KEYS,
  GOON_SCOPES,
  parseAgoMinutes,
  parseReports,
  pickGoonAlert,
  fetchGoonReports,
};
