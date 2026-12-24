'use strict';

/**
 * 在本机跑房间服务端（Electron 主进程内嵌）。
 *
 * 为什么要内嵌，而不是"再让用户开一个终端跑 npm run room"：
 *  - 打包成 portable 之后既没有 node 也没有 npm，用户根本敲不了那条命令；
 *  - 另带一个服务端 exe（Node SEA，约 110MB）太重，而且 portable 是单文件交付；
 *  - `server/server.js` 本来就是可 require 的（`require.main !== module` 时不自动监听），
 *    直接 createRoomServer() 起一个监听就行，跟着应用一起生灭。
 *
 * 这里只做三件事：起/停、把状态整理成一份可以塞进 IPC 的纯对象、接住服务端日志。
 * 端口/人数之类的策略仍旧由 server/server.js 决定，不在这里重复实现。
 */

const os = require('os');
const path = require('path');

// 手机投影的静态资源根。放在仓库根下（不是 src/ 里），因为 data/ 本来就在那儿，
// 打包进 asar 之后 fs 照样能读（Electron 对 asar 的 fs 是透明的）。
// 目录不存在也不该让服务端起不来 —— serveWeb 会一路 404，应用照常跑。
const ROOT = path.join(__dirname, '..');
const WEB = {
  dir: path.join(ROOT, 'web', 'm'),
  mapsDir: path.join(ROOT, 'data', 'maps'),
  tilesDir: path.join(ROOT, 'data', 'tiles'),
  dumpPath: path.join(ROOT, 'data', 'maps-dump.json'),
};

// 服务端本体是"延迟可用"的：万一打包时漏了 server/（或者 asar 里少了 package.json），
// 也要让应用能正常启动 —— 只是设置页那个按钮报错，而不是整个 app 起不来。
let createRoomServer = null;
let loadError = '';
try {
  ({ createRoomServer } = require('../server/server.js'));
} catch (e) {
  // 只取第一行：Node 的 require 失败会附带一大段 "Require stack"，塞进设置页没法看
  const msg = String((e && e.message) || e).split('\n')[0];
  loadError = `服务端模块加载失败：${msg}（打包时是不是漏了 server/？）`;
}

const DEFAULT_PORT = 8787;

/**
 * 单 IP 并发上限的默认值（服务端自己的默认是 8）。
 * 走内网穿透时所有客户端在服务端眼里都是 127.0.0.1，8 个人一起用就会互相挤掉，
 * 所以内嵌模式直接放宽到 64 —— 房间本身还有单房间人数上限（16）兜着。
 */
const DEFAULT_MAX_CONN_PER_IP = 64;

/** 设置页最多显示几行日志（再多也没人看，还会把卡片撑爆） */
const LOG_SHOWN = 8;
const LOG_KEEP = 60;

/** @type {null | ReturnType<typeof createRoomServer>} */
let srv = null;
let port = DEFAULT_PORT;
let lastError = '';
let logLines = [];

function clampPort(v, def = DEFAULT_PORT) {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0 || n > 65535) return def;
  return n;
}

/** 本机内网 IPv4（设置页要告诉朋友"填这个地址"）。可能是空数组：只有回环网卡的环境 */
function lanAddresses() {
  const out = [];
  try {
    for (const list of Object.values(os.networkInterfaces())) {
      for (const ni of list || []) {
        if (ni && ni.family === 'IPv4' && !ni.internal) out.push(ni.address);
      }
    }
  } catch {}
  return out;
}

function pushLog(line) {
  logLines.push(String(line));
  if (logLines.length > LOG_KEEP) logLines.splice(0, logLines.length - LOG_KEEP);
}

/** 错误码 -> 人话（设置页直接显示这句） */
function errText(e, wantPort) {
  const code = e && e.code;
  if (code === 'EADDRINUSE') return `端口 ${wantPort} 已被占用（是不是已经开着一个服务端？换个端口再试）`;
  if (code === 'EACCES') return `没有权限监听端口 ${wantPort}（换个大一点的端口，或换个用户）`;
  return (e && e.message) || String(e);
}

/** 供 IPC 用的状态快照（纯数据，不含函数/服务端对象） */
function state() {
  const running = !!srv;
  let health = null;
  let bound = null;
  if (running) {
    try { health = srv.health(); } catch {}
    try { bound = srv.server.address(); } catch {}
  }
  return {
    running,
    port,
    host: (bound && bound.address) || (running && srv.cfg && srv.cfg.host) || '',
    lan: lanAddresses(),
    maxConnPerIp: (running && srv.cfg && srv.cfg.maxConnPerIp) || DEFAULT_MAX_CONN_PER_IP,
    error: lastError || loadError,
    uptime: health ? health.uptime : 0,
    rooms: health ? health.rooms : 0,
    peers: health ? health.peers : 0,
    ver: health ? health.ver : '',
    log: logLines.slice(-LOG_SHOWN),
  };
}

/**
 * 起服务端。已在跑就直接返回当前状态（幂等：设置页连点两下不该报错）。
 * @param {{port?:number, host?:string, maxConnPerIp?:number, logLevel?:string, onLog?:Function}} [opts]
 * @returns {Promise<{ok:boolean, error?:string, state:object}>}
 */
async function start(opts = {}) {
  if (srv) return { ok: true, state: state() };
  const wantPort = clampPort(opts.port);
  port = wantPort; // 失败时状态里显示的也是"你想用的那个端口"，不是上一次的
  lastError = '';
  if (!createRoomServer) {
    lastError = loadError || '服务端模块不可用';
    return { ok: false, error: lastError, state: state() };
  }
  logLines = [];
  const onLog = typeof opts.onLog === 'function' ? opts.onLog : null;
  const s = createRoomServer({
    host: opts.host || '0.0.0.0',
    port: wantPort,
    maxConnPerIp: opts.maxConnPerIp || DEFAULT_MAX_CONN_PER_IP,
    logLevel: opts.logLevel || 'info',
    // 手机投影：把 web/m + 地图资源挂到 /m/ 下。不传的话服务端只认 /healthz /ws，
    // 独立部署的联机服务器就是这么跑的（那边没有这些文件，也不该有）。
    web: WEB,
    logger: (line) => {
      pushLog(line);
      if (onLog) { try { onLog(line); } catch {} }
    },
  });
  try {
    const actual = await new Promise((resolve, reject) => {
      const onErr = (e) => reject(e);
      s.server.once('error', onErr);
      s.start((p) => {
        s.server.removeListener('error', onErr);
        resolve(p);
      });
    });
    srv = s;
    port = Number(actual) || wantPort;
    // 起起来之后的错误（比如被系统回收端口）只记下来，不把应用搞崩
    s.server.on('error', (e) => {
      lastError = errText(e, port);
      pushLog(`[联机] 服务端错误：${lastError}`);
    });
    return { ok: true, state: state() };
  } catch (e) {
    lastError = errText(e, wantPort);
    try { s.close(() => {}); } catch {}
    return { ok: false, error: lastError, state: state() };
  }
}

/** 停服务端。没在跑就原样返回状态（幂等） */
function stop() {
  const s = srv;
  srv = null;
  if (!s) return Promise.resolve(state());
  return new Promise((resolve) => {
    let done = false;
    const fin = () => {
      if (done) return;
      done = true;
      resolve(state());
    };
    try { s.close(fin); } catch { fin(); }
    setTimeout(fin, 2500).unref(); // close() 自己也有兜底，这里再兜一层
  });
}

/** 当前是否在跑（主进程退出时用得上，同步判断） */
function running() {
  return !!srv;
}

/**
 * 手机端标记（任务点 / 右键标点）：主进程塞进来，手机端轮询 /m/api/marks 取。
 * 服务端没在跑就静默丢弃 —— 这是纯展示数据，丢了下次任务变化会再推一遍。
 */
function setMarks(data) {
  if (!srv) return false;
  try { return srv.setMarks(data); } catch { return false; }
}

module.exports = {
  start,
  stop,
  state,
  running,
  setMarks,
  lanAddresses,
  DEFAULT_PORT,
  DEFAULT_MAX_CONN_PER_IP,
};
