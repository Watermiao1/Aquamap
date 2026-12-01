#!/usr/bin/env node
/**
 * 「开始匹配自动打开小地图、一局结束自动关闭」端到端验收（假日志走真实管线）。
 *
 * 用户原话（2026-11-12）："开始匹配自动打开小地图、一局结束自动关闭没起效"。
 *
 * 排查结论（2026-11-12）：链路本身是通的，真正的 bug 是上一局异常退出
 * （没走到 CompleteSelectedProfile）时状态机 phase 卡在 in-raid，下一局的
 * MatchingCompleted 被"同一局去重"挡掉 —— 第一局有效、后面都没了。
 * 现在换会话会 reset() 兜住。
 *
 * **"用户本来就常开小地图"按接管处理**（2026-11-22 用户第三次反馈「自动开关不起效」）：
 * 只要「开始匹配自动打开、一局结束自动关闭」开着，本来就开着的雷达也登记为自动托管、
 * 局末照样收起。2026-11-15 曾因「按原本设计办事」回滚过，这次按最新反馈恢复。
 *
 * 这里起一个**隔离实例**（TAKOV_USER_DATA 指到临时目录），往临时日志目录按真实格式
 * 追加 `MatchingCompleted` / `GameStarted` / `CompleteSelectedProfile`，
 * 用 `api.miniStatus()` 验雷达窗口真的开/关，并核对 app.log 里的 [autoshow] 痕迹。
 * 全程不碰系统光标、不读写用户日常那份配置。
 *
 * 用法: node tools/verify-auto-show.js [--port=9394] [--keep]
 */
const fs = require('fs');
const path = require('path');
const { cdp, evaluate, waitFor, sleep } = require('./lib/cdp');
const { createReport, makeProfile: isolatedProfile } = require('./lib/suite');
const { launchReady } = require('./lib/spawn-electron');

const ROOT = path.join(__dirname, '..');
const arg = (n, d) => {
  const a = process.argv.find((x) => x.startsWith(`--${n}`));
  return a && a.includes('=') ? a.split('=')[1] : d;
};
const PORT = Number(arg('port', 9394));
const KEEP = process.argv.includes('--keep');
const report = createReport('开始匹配自动开小地图 / 一局结束自动关');

const SESSION = 'log_2026.11.12_13-00-00_1.3.0.1.48558';
const APP_LOG_NAME = `${SESSION.replace('log_', '')} application_000.log`;

function makeProfile() {
  const prof = isolatedProfile('takov-autoshow-', {
    autoShowMap: true,
    miniVisible: false,
    sound: false,
  }, { keep: KEEP });
  const session = path.join(prof.logs, SESSION);
  fs.mkdirSync(session, { recursive: true });
  prof.logFile = path.join(session, APP_LOG_NAME);
  fs.writeFileSync(prof.logFile, '');
  return prof;
}

const pad = (n, w = 2) => String(n).padStart(w, '0');
/** 游戏日志写的是本机本地时间，格式 `YYYY-MM-DD HH:mm:ss.SSS` */
const stamp = () => {
  const d = new Date();
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
};
const line = (msg, level = 'Info') => `${stamp()}|1.3.0.1.48558|${level}|application|${msg}\n`;
const append = (prof, msg, level) => fs.appendFileSync(prof.logFile, line(msg, level));

async function main() {
  const prof = makeProfile();
  const launcher = await launchReady({
    port: PORT, userData: prof.userData, cwd: ROOT,
    match: (t) => t.url.endsWith('/map.html'), timeoutMs: 60000,
  });
  const { app, target } = launcher;
  const ev = (expr) => evaluate(target.webSocketDebuggerUrl, expr);
  const status = () => ev('window.api.miniStatus()');
  const logLines = () => (prof.read('app.log').split('\n').filter((x) => /\[autoshow\]/.test(x)));

  try {
    // 日志监听先认到假会话，否则追加的行不会被读
    const watching = await waitFor(async () => {
      const st = await ev('window.api.getState().then((s) => s.logWatcherStatus || null)').catch(() => null);
      return st && st.state === 'watching' && st.session ? true : false;
    }, 30000, 300);
    report.check('日志监听已挂上假会话', watching === true, watching ? 'watching' : '没等到 logWatcherStatus');
    // 用户 2026-11-12："测试的时候别再弹出来了，别干扰我聚焦的窗口"
    // 静默实例由 runner / launchReady 注入 TAKOV_VERIFY_QUIET，主进程在 app.log 留证据
    const quiet = prof.read('app.log').includes('[verify] 静默实例');
    report.check('验收实例是静默的（窗口透明/不可聚焦，不抢用户焦点）', quiet,
      quiet ? 'TAKOV_VERIFY_QUIET 生效' : 'app.log 里没有静默模式的痕迹');
    const s0 = await status();
    report.check('初始状态：小地图是关的', !!s0 && !s0.visible, s0 && JSON.stringify({ enabled: s0.enabled, visible: s0.visible }));

    // ---------------- ① 1.3.0.1：一局从 MatchingCompleted 开始（没有 "Matching with group id"）
    append(prof, 'MatchingCompleted:0 real:0 diff:0');
    const shown = await waitFor(async () => {
      const s = await status();
      return s && s.alive && s.visible ? s : null;
    }, 10000, 250);
    report.check('① 开始匹配（MatchingCompleted）-> 小地图真的弹出来了', !!shown,
      shown ? `visible=${shown.visible} bounds=${JSON.stringify(shown.bounds)}` : JSON.stringify(await status()));
    report.check('① app.log 里有 [autoshow] 痕迹', logLines().some((x) => /开始匹配/.test(x)), logLines().slice(-2).join(' | '));

    // ---------------- ② 一局结束
    append(prof, 'GameStarted:21.93(0) real:28.72(0) diff:6.78');
    await sleep(400);
    append(prof, 'CompleteSelectedProfile ProfileId:6af54eced880f93da60eb609 AccountId:15108314');
    const hidden = await waitFor(async () => {
      const s = await status();
      return s && !s.visible ? s : null;
    }, 10000, 250);
    report.check('② 一局结束（CompleteSelectedProfile）-> 小地图收起来', !!hidden,
      hidden ? `visible=${hidden.visible} enabled=${hidden.enabled}` : JSON.stringify(await status()));
    report.check('② app.log 里有收起痕迹', logLines().some((x) => /本局结束/.test(x)), logLines().slice(-2).join(' | '));

    // ---------------- ③ 第二局要照常再弹（phase 不能卡住）
    append(prof, 'MatchingCompleted:0 real:0 diff:0');
    const shown2 = await waitFor(async () => {
      const s = await status();
      return s && s.visible ? s : null;
    }, 10000, 250);
    report.check('③ 第二局 MatchingCompleted -> 又弹出来（状态机没卡在 in-raid）', !!shown2,
      shown2 ? 'visible=true' : JSON.stringify(await status()));
    append(prof, 'CompleteSelectedProfile ProfileId:6af54eced880f93da60eb609 AccountId:15108314');
    await waitFor(async () => {
      const s = await status();
      return s && !s.visible ? true : false;
    }, 10000, 250);

    // ---------------- ④ 用户本来就常开雷达：接管语义，局末要收起
    // 手动把雷达打开（等价于用户勾了「启用小地图雷达」且窗口真的开着）
    await ev(`window.api.setConfig({ miniVisible: true })`);
    await waitFor(async () => {
      const s = await status();
      return s && s.visible ? true : false;
    }, 10000, 250);
    append(prof, 'MatchingCompleted:0 real:0 diff:0');
    await sleep(900);
    const kept = logLines().slice(-1).join('');
    report.check('④ 本来就常开时：仍由自动开关接管（局末会收起）', /本来就开着[\s\S]*接管/.test(kept), kept);
    append(prof, 'CompleteSelectedProfile ProfileId:6af54eced880f93da60eb609 AccountId:15108314');
    await sleep(1200);
    const stillOn = await status();
    report.check('④ 用户常开的雷达，局末也要被收起（接管语义）', !!stillOn && stillOn.visible === false,
      stillOn ? `visible=${stillOn.visible}` : JSON.stringify(stillOn));

    // ---------------- ⑤ 开关关掉后不许再动窗口
    await ev(`window.api.setConfig({ autoShowMap: false })`);
    await sleep(400);
    const before = await status();
    append(prof, 'MatchingCompleted:0 real:0 diff:0');
    await sleep(900);
    const after = await status();
    report.check('⑤ 设置里关掉开关后，开始匹配不再动小地图',
      !!before && !!after && before.visible === after.visible,
      `${before && before.visible} -> ${after && after.visible}`);
  } finally {
    try { app.kill(); } catch {}
    prof.cleanup();
  }
  report.finish();
}

main().catch((e) => {
  console.error('套件失败：' + (e && e.message));
  process.exitCode = 1;
});
