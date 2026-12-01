#!/usr/bin/env node
/**
 * 「PVP / PVPS 日志识别」端到端验收（假 Session mode 走真实判定管线）。
 *
 * 用户原话（2026-11-12）："PVP和PVPS日志识别"。
 * 真实日志实测（183 个会话）：`Session mode: Pve`(179) / `Regular`(3) / `PvpSeason`(2)，
 * 网关**不可靠**（赛季会话主网关是 gw-pvp×312，PVE 会话主网关反而是 gw-pvp-season×466），
 * 所以 `Session mode` 才是主证据。
 *
 * 这里起隔离实例，往临时日志目录写一行真实的 `Session mode: PvpSeason`，
 * 验状态栏 / 设置页 / state 广播都判成 PVPS，并且手动锁定优先、切回 auto 又恢复日志判定。
 *
 * 用法: node tools/verify-game-mode.js [--port=9396] [--keep]
 */
const fs = require('fs');
const path = require('path');
const { evaluate, waitFor, sleep } = require('./lib/cdp');
const { createReport, makeProfile: isolatedProfile } = require('./lib/suite');
const { launchReady } = require('./lib/spawn-electron');

const ROOT = path.join(__dirname, '..');
const arg = (n, d) => {
  const a = process.argv.find((x) => x.startsWith(`--${n}`));
  return a && a.includes('=') ? a.split('=')[1] : d;
};
const PORT = Number(arg('port', 9396));
const KEEP = process.argv.includes('--keep');
const report = createReport('PVP / PVPS 日志识别');

const SESSION = 'log_2026.11.12_15-00-00_1.3.0.1.48558';

function makeProfile(sessionMode) {
  const prof = isolatedProfile('takov-gamemode-', {
    miniVisible: false,
    sound: false,
  }, { keep: KEEP });
  const dir = path.join(prof.logs, SESSION);
  fs.mkdirSync(dir, { recursive: true });
  const app = path.join(dir, `${SESSION.replace('log_', '')} application_000.log`);
  fs.writeFileSync(app, `2026-11-12 15:00:01.123|1.3.0.1.48558|Info|application|Session mode: ${sessionMode}\n`);
  // 赛季会话的主网关就是 gw-pvp（真实日志实测），故意不给赛季网关：
  // 只有 Session mode 这一条证据，验它自己就够了
  const backend = path.join(dir, `${SESSION.replace('log_', '')} backend_000.log`);
  fs.writeFileSync(backend, '2026-11-12 15:00:02.123|Info|backend|https://gw-pvp.escapefromtarkov.com/client/game/start\n');
  prof.appLog = app;
  prof.backendLog = backend;
  return prof;
}

async function main() {
  const prof = makeProfile('PvpSeason');
  const { app, target } = await launchReady({
    port: PORT, userData: prof.userData, cwd: ROOT,
    match: (t) => t.url.endsWith('/map.html'), timeoutMs: 60000,
  });
  const ev = (expr) => evaluate(target.webSocketDebuggerUrl, expr);
  const state = () => ev('window.api.getState()');
  const waitMode = (mode, src) => waitFor(async () => {
    const s = await state().catch(() => null);
    return s && s.gameMode === mode && (src == null || s.gameModeSource === src) ? s : null;
  }, 20000, 300);

  try {
    // ① 出厂档位是 auto（没被锁死），日志写着 PvpSeason -> 判成 PVPS。
    // 别读 getState() 里的 config（第一次广播可能还没带），直接等 getConfig()
    const cfgMode = await waitFor(async () => {
      const c = await ev('window.api.getConfig()').catch(() => null);
      return c && c.gameMode === 'auto' ? c.gameMode : null;
    }, 15000, 250) || '';
    report.check('出厂档位 = 自动（没把日志判定锁死）', cfgMode === 'auto', cfgMode || '读不到配置');
    const pvps = await waitMode('pvps', 'logs');
    report.check('① Session mode: PvpSeason -> PVPS（日志判定）', !!pvps,
      pvps ? `gameMode=${pvps.gameMode} source=${pvps.gameModeSource}` : JSON.stringify(await state()));
    const bar = await waitFor(async () => {
      const t = await ev(`document.getElementById('st-mode') ? document.getElementById('st-mode').textContent : ''`).catch(() => '');
      return /模式: PVPS/.test(t || '') ? t : null;
    }, 15000, 250) || '';
    report.check('① 状态栏显示「PVPS（日志）」', /模式: PVPS（日志）/.test(bar), bar || '状态栏一直没刷新');
    const detail = await ev(`window.api.getState().then((s) => s.gameModeDetail || null)`);
    report.check('① 界面保留原始证据（Session mode = PvpSeason）',
      !!detail && /PvpSeason/.test(detail.sessionMode || ''), JSON.stringify(detail));

    // ② 手动锁定优先（用户点 PVP 按钮）
    await ev(`window.api.setConfig({ gameMode: 'regular' })`);
    const locked = await waitMode('regular', 'config');
    report.check('② 手动锁 PVP 优先于日志', !!locked,
      locked ? `gameMode=${locked.gameMode} source=${locked.gameModeSource}` : JSON.stringify(await state()));
    const bar2 = await waitFor(async () => {
      const t = await ev(`document.getElementById('st-mode').textContent`).catch(() => '');
      return /模式: PVP/.test(t || '') ? t : null;
    }, 15000, 250) || '';
    report.check('② 状态栏显示「PVP（锁定）」', /模式: PVP（锁定）/.test(bar2), bar2 || '状态栏一直没刷新');

    // ③ 切回自动：日志判定恢复
    await ev(`window.api.setConfig({ gameMode: 'auto' })`);
    const back = await waitMode('pvps', 'logs');
    report.check('③ 切回「自动」后又按日志判成 PVPS', !!back,
      back ? `gameMode=${back.gameMode} source=${back.gameModeSource}` : JSON.stringify(await state()));

    // ④ 认不出时不沿用旧判定：把日志改成未知 token，重开实例前先确认缓存策略在代码里
    // （跨实例重启成本高，这条由纯函数测试 test/game-mode.test.js 覆盖）
    const autoCfg = await ev(`window.api.getConfig()`);
    report.check('④ 配置没有因为判定被改写（auto 保持 auto）', !!autoCfg && autoCfg.gameMode === 'auto',
      autoCfg && autoCfg.gameMode);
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
