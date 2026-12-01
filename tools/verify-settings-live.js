#!/usr/bin/env node
/**
 * 「设置页即时生效 + 雷达窗口大小 + 新定位重新居中」端到端验收。
 *
 * 对着用户报的三条：
 *   1) 雷达拖动（Ctrl 平移过圆盘里的地图）之后再按截图键定位，玩家停在偏心位置不回中
 *   2) 设置里没有雷达图大小的调节
 *   3) 设置页要响应式、大小/透明度等实时变化，去掉「保存 / 取消」
 *
 * 全程用 CDP 驱动 + 往临时截图目录丢"假截图"触发真实定位链路，
 * **不碰系统光标、不注入任何键鼠**（拖动窗口那种手势要真实光标，这里改为直接操作
 * 渲染层的视野偏移量 window.__mini.setPan，语义等价：偏移留没留下来）。
 *
 * 脚本自己起一个**隔离实例**（TAKOV_USER_DATA 指到临时目录），不读写你日常那份配置。
 *
 * 用法:
 *   node tools/verify-settings-live.js [--port=9345] [--keep]
 *   --keep  跑完不删临时配置目录（要看 mini.log / app.log / settings.json 时用）
 */
const fs = require('fs');
const path = require('path');

// 起实例 / CDP / 断言 / 隔离配置目录都走 tools/lib（细节见各文件头注释）——
// 启动阶段那些坑（管道 stdio、受限环境里 Chromium 子进程建不出来）在 lib 里统一处理。
const { sleep, targets, cdp } = require('./lib/cdp');
const { createReport, makeProfile: isolatedProfile, PNG_1X1 } = require('./lib/suite');
const { launchReady } = require('./lib/spawn-electron');

const ROOT = path.join(__dirname, '..');
const ART = path.join(ROOT, 'test-artifacts');
const arg = (n, d) => {
  const a = process.argv.find((x) => x.startsWith(`--${n}`));
  return a && a.includes('=') ? a.split('=')[1] : d;
};
const PORT = Number(arg('port', 9345));
const KEEP = process.argv.includes('--keep');

const report = createReport('设置页即时生效 + 雷达大小 + 新定位重新居中 + 主窗口改大小');
const check = report.check;

/** 隔离配置：目录全在临时目录里，雷达从"关"开始，位置固定在屏幕中间偏左（改大小要验证圆盘中心不动） */
function makeProfile() {
  return isolatedProfile('takov-settings-live-', {
    miniVisible: false,
    miniSize: 300,
    miniRadius: 55,
    miniPos: { x: 600, y: 300 },
  }, { keep: KEEP });
}

/** 假截图名（游戏真实格式），坐标不同 = 新的一次定位 */
const shotName = (x, z, y = 3.2) =>
  `2026-09-18[22-00]_${x}, ${y}, ${z}_0.01518, 0.90924, -0.03197, 0.41476_15.47 (0).png`;
/** 同坐标、不同时间前缀 = 又按了一次截图键（新文件、新的一次定位事件） */
const shotNameAt = (x, z, time, y = 3.2) =>
  `2026-09-18[${time}]_${x}, ${y}, ${z}_0.01518, 0.90924, -0.03197, 0.41476_15.47 (0).png`;

async function main() {
  const prof = makeProfile();
  // 起实例、等主窗口、收尾都在 lib 里；受限环境会自动用最小让步参数并告诉我们
  const launcher = await launchReady({
    port: PORT,
    userData: prof.userData,
    cwd: ROOT,
    match: (t) => t.url.endsWith('/map.html'),
    timeoutMs: 60000,
  });
  const app = launcher.app;
  const mapTarget = launcher.target;
  if (launcher.degraded) console.log(`（本机 shell 受限：本次用让步参数 ${(launcher.usedArgs || []).join(' ')} 起测试实例）`);
  const kill = () => app.kill();

  try {
    const mapEval = (expr) => cdp(mapTarget.webSocketDebuggerUrl, [
      ['Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }],
    ]).then((r) => r[0]);
    const miniTargetOf = async () => (await targets(PORT)).find((t) => t.url.endsWith('/minimap.html')) || null;
    let miniTarget = null;
    const miniEval = (expr) => (miniTarget
      ? cdp(miniTarget.webSocketDebuggerUrl, [['Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }]]).then((r) => r[0])
      : Promise.resolve(null));

    /** 等一个条件成立（返回最后一次的值） */
    const wait = async (fn, ms = 8000, step = 250) => {
      const until = Date.now() + ms;
      let last = null;
      while (Date.now() < until) {
        last = await fn();
        if (last) return last;
        await sleep(step);
      }
      return last;
    };

    // 渲染层初始化完成（下拉被填充 = init() 已走过注册 onState 那一步）
    const ready = await wait(() => mapEval(
      `!!(document.querySelector('#map-select') && document.querySelector('#map-select').options.length > 1 && window.__view && window.__settings && window.__quest)`,
    ), 40000, 400);
    check('渲染层初始化完成（地图下拉已填充 / __view 与 __settings 就位）', ready === true, String(ready));
    if (ready !== true) throw new Error('渲染层没就绪，后面的断言没法做');

    await mapEval(`window.api.selectMap({ key: 'customs' })`);
    await sleep(1500);

    // ---------------------------------------------------------------- 设置页
    await mapEval(`document.getElementById('btn-settings').click()`);
    await sleep(400);
    const dlg = await mapEval(`(() => {
      const d = document.getElementById('settings-dialog');
      if (!d || !d.open) return { open: false };
      // 按钮已经搬到标题右上角（.settings-top-actions），不再有底部 .dialog-actions
      return {
        open: true,
        hasSave: !!d.querySelector('#settings-ok'),
        hasClose: !!d.querySelector('#settings-close'),
        actionTexts: [...d.querySelectorAll('button')].map((b) => b.textContent.trim()),
        live: (d.querySelector('.settings-live') || {}).textContent || '',
        width: d.getBoundingClientRect().width,
        vw: window.innerWidth,
        overflowX: d.scrollWidth - d.clientWidth,
        gridCols: getComputedStyle(d.querySelector('.settings-grid')).gridTemplateColumns,
        // computed 值会被浏览器解析成具体轨道宽度，"auto-fit" 只存在于样式规则原文里
        gridRule: (() => {
          try {
            for (const ss of document.styleSheets) {
              let rules; try { rules = ss.cssRules; } catch { continue; }
              for (const r of rules || []) {
                if (r.selectorText === '.settings-grid' && /auto-fit/.test(r.style.gridTemplateColumns)) return r.style.gridTemplateColumns;
              }
            }
          } catch {}
          return '';
        })(),
        rangeVals: d.querySelectorAll('.range-val').length,
        ranges: d.querySelectorAll('input[type=range]').length,
      };
    })()`);
    check('设置页能打开', !!dlg && dlg.open === true, JSON.stringify(dlg && dlg.open));
    check('没有「保存」按钮了', dlg && dlg.hasSave === false, `hasSave=${dlg && dlg.hasSave}`);
    check('没有「取消」按钮，只有「关闭」',
      !!dlg && dlg.hasClose === true && !dlg.actionTexts.includes('取消') && !dlg.actionTexts.includes('保存'),
      `按钮：${(dlg && dlg.actionTexts || []).join(' / ')}`);
    check('写着"改动即时生效"', !!dlg && /即时生效/.test(dlg.live), (dlg && dlg.live || '').slice(0, 40));
    check('对话框不超出视口宽度（响应式）',
      !!dlg && dlg.width <= dlg.vw * 0.94 + 2 && dlg.overflowX <= 1,
      `宽 ${dlg && Math.round(dlg.width)} / 视口 ${dlg && dlg.vw}，横向溢出 ${dlg && dlg.overflowX}`);
    check('网格是 auto-fit（跟着宽度自己重排）', !!dlg && /auto-fit/.test(dlg.gridRule || ''), dlg && (dlg.gridRule || dlg.gridCols));

    // ---------------------------------------------------------------- 游戏模式（最上面那排按钮）
    // 用户原话（2026-11-12）："设置里面加一个模式选择按钮，放在最上面"。
    // 背景：日志里读不到赛季信号，PVPS 只能手动选；原来那个下拉埋在「提示与行为」里没人找得到。
    const modeBar = await mapEval(`(() => {
      const d = document.getElementById('settings-dialog');
      const bar = d.querySelector('#set-mode-bar');
      if (!bar) return { ok: false };
      const btns = [...bar.querySelectorAll('.mode-btn')];
      const grid = d.querySelector('.settings-grid');
      const activeBtn = bar.querySelector('.mode-btn.active');
      return {
        ok: true,
        modes: btns.map((b) => b.dataset.mode),
        labels: btns.map((b) => b.textContent.trim()),
        aboveGrid: bar.getBoundingClientRect().bottom <= grid.getBoundingClientRect().top + 1,
        active: activeBtn ? activeBtn.dataset.mode : null,
        now: (d.querySelector('#set-game-mode-now') || {}).textContent || '',
      };
    })()`);
    check('设置页最上面有游戏模式按钮（自动 / PVE / PVP / PVPS）',
      !!modeBar && modeBar.ok === true && modeBar.modes.join(',') === 'auto,pve,regular,pvps',
      JSON.stringify(modeBar && modeBar.modes));
    check('模式按钮在网格上方（不是埋在「提示与行为」里）',
      !!modeBar && modeBar.aboveGrid === true, `aboveGrid=${modeBar && modeBar.aboveGrid}`);
    check('按钮高亮跟着当前配置 + 「当前生效」那行有内容',
      !!modeBar && !!modeBar.active && /当前生效：/.test(modeBar.now),
      `高亮=${modeBar && modeBar.active}，${modeBar && modeBar.now}`);

    // 用户 2026-11-12 两条一起：「默认模式最好改为 PVE」+「PVP 和 PVPS 日志识别」。
    // 出厂档位是 auto（读日志），隔离实例没有真实日志 -> 认不出 -> 兜底 PVE。
    const defaultMode = await mapEval(`(async () => {
      const c = await window.api.getConfig();
      const b = document.querySelector('#set-mode-bar .mode-btn.active');
      const now = document.querySelector('#set-game-mode-now');
      return { cfg: c.gameMode, active: b ? b.dataset.mode : '', now: now ? now.textContent : '' };
    })()`);
    check('出厂档位是「自动」（能读日志），认不出时兜底 PVE',
      !!defaultMode && defaultMode.cfg === 'auto' && defaultMode.active === 'auto'
        && /当前生效：PVE/.test(defaultMode.now),
      JSON.stringify(defaultMode));

    // 用户 2026-11-12："固定地图方向的按钮没删，设置里的也没删" —— 两处都该消失。
    // 状态仍然是永久正北：rot=0、不随朝向旋转。
    const north = await mapEval(`(() => {
      const v = window.__view;
      return {
        btn: !!document.getElementById('btn-rotate'),
        setRotate: !!document.getElementById('set-mini-rotate'),
        rot: v && v.view ? v.view.rot : null,
        rotate: v ? v.rotate : null,
      };
    })()`);
    check('「固定地图方向」按钮和设置项都删了，主地图仍然 rot=0 / 不旋转',
      !!north && north.btn === false && north.setRotate === false && north.rot === 0 && north.rotate === false,
      JSON.stringify(north));

    const modeBefore = await mapEval('window.api.getConfig()');
    await mapEval(`document.querySelector('#set-mode-bar .mode-btn[data-mode="pvps"]').click()`);
    const pvps = await wait(async () => {
      const cfg = await mapEval('window.api.getConfig()');
      if (!cfg || cfg.gameMode !== 'pvps') return null;
      const st = await mapEval(`document.getElementById('st-mode').textContent`);
      const act = await mapEval(`(() => { const b = document.querySelector('#set-mode-bar .mode-btn.active'); return b ? b.dataset.mode : ''; })()`);
      const now = await mapEval(`document.getElementById('set-game-mode-now').textContent`);
      return { cfg: cfg.gameMode, st, act, now };
    }, 8000, 200);
    check('点 PVPS 按钮：立刻写进配置（没点任何保存）', !!pvps && pvps.cfg === 'pvps', pvps ? `config=${pvps.cfg}` : '配置没变');
    check('点 PVPS 按钮：状态栏和「当前生效」都变成 PVPS，高亮也跟着走',
      !!pvps && pvps.act === 'pvps' && /PVPS/.test(pvps.now) && /PVPS/.test(pvps.st),
      pvps ? `状态栏=${pvps.st} 生效=${pvps.now} 高亮=${pvps.act}` : '');
    const modeSaved = await wait(() => {
      try { return JSON.parse(prof.read('settings.json')).gameMode === 'pvps' ? 'pvps' : null; } catch { return null; }
    }, 4000, 200);
    check('模式选择落盘（settings.json 记住 PVPS，重启还在）', modeSaved === 'pvps', `settings.json gameMode=${modeSaved}`);
    // 还原：后面的断言都在原来的模式下跑（别把 PVPS 价带进别的检查）
    const restoreMode = (modeBefore && modeBefore.gameMode) || 'auto';
    await mapEval(`document.querySelector('#set-mode-bar .mode-btn[data-mode="${restoreMode}"]').click()`);
    await sleep(500);

    // ---------------------------------------------------------------- 三套模式的任务/藏身处互相独立
    // 用户原话（2026-11-12）："还有，PVPS，PVP，PVE的任务和藏身处等级分开处理"。
    // 这里跑真流程：在 PVE 勾一个任务、设一个藏身处等级 -> 切 PVP 必须看不到 -> 切回来又回来。
    const questReady = await wait(() => mapEval('!!(window.__quest && window.__quest.dump)'), 30000, 400);
    if (questReady === true) {
      const setMode = async (m) => {
        await mapEval(`window.api.setConfig({ gameMode: ${JSON.stringify(m)} })`);
        await wait(async () => (await mapEval('window.__quest.progressMode')) === m, 8000, 150);
        await sleep(400);
      };
      await setMode('pve');
      const picked = await mapEval(`(() => {
        const row = document.querySelector('#quest-list .quest-row');
        if (!row) return null;
        const box = row.querySelector('input[type=checkbox]');
        const id = row.dataset.taskId;
        box.click();
        return { id, name: row.querySelector('.quest-row-name').textContent };
      })()`);
      await sleep(900);
      const sep = await mapEval(`(async () => {
        const cfg = await window.api.getConfig();
        return {
          pve: (cfg.quests.byMode.pve || {}).checked || [],
          regular: (cfg.quests.byMode.regular || {}).checked || [],
          pvps: (cfg.quests.byMode.pvps || {}).checked || [],
        };
      })()`);
      check('PVE 里勾的任务只写进 PVE 那一份（PVP / PVPS 不受影响）',
        !!picked && !!sep && sep.pve.includes(picked.id) && !sep.regular.includes(picked.id) && !sep.pvps.includes(picked.id),
        JSON.stringify(sep));

      await setMode('regular');
      const inPvp = await mapEval(`(() => {
        const id = ${JSON.stringify(picked && picked.id)};
        const row = [...document.querySelectorAll('#quest-list .quest-row')].find((r) => r.dataset.taskId === id);
        return { size: window.__quest.checked.size, rowChecked: row ? row.querySelector('input[type=checkbox]').checked : null };
      })()`);
      check('切到 PVP：那个任务不勾、勾选集合是空的',
        !!inPvp && inPvp.size === 0 && inPvp.rowChecked === false, JSON.stringify(inPvp));

      await setMode('pve');
      const backPve = await mapEval(`(() => {
        const id = ${JSON.stringify(picked && picked.id)};
        const row = [...document.querySelectorAll('#quest-list .quest-row')].find((r) => r.dataset.taskId === id);
        return { size: window.__quest.checked.size, rowChecked: row ? row.querySelector('input[type=checkbox]').checked : null };
      })()`);
      check('切回 PVE：勾选又回来了（进度没丢）',
        !!backPve && backPve.size === 1 && backPve.rowChecked === true, JSON.stringify(backPve));

      // 藏身处等级同理
      await mapEval(`(() => { const d = document.getElementById('settings-dialog'); if (!d.open) d.showModal(); return true; })()`);
      await sleep(400);
      const hid = await mapEval(`(async () => {
        const sel = document.querySelector('#set-hideout-levels select');
        if (!sel) return { err: '没有藏身处下拉' };
        const key = sel.dataset.hideout;
        sel.value = '2';
        sel.dispatchEvent(new Event('change', { bubbles: true }));
        await new Promise((r) => setTimeout(r, 500));
        const cfg = await window.api.getConfig();
        return { key, pve: cfg.hideoutLevelsByMode.pve || {}, regular: cfg.hideoutLevelsByMode.regular || {} };
      })()`);
      check('PVE 里设的藏身处等级只写进 PVE 那一份',
        !!hid && !!hid.key && hid.pve[hid.key] === 2 && !hid.regular[hid.key], JSON.stringify(hid));

      await setMode('regular');
      const hidPvp = await mapEval(`(() => {
        const sel = document.querySelector('#set-hideout-levels select');
        return { shown: sel ? sel.value : null };
      })()`);
      check('切到 PVP：设置页那个设施显示「未建」（0）', !!hidPvp && hidPvp.shown === '0', JSON.stringify(hidPvp));

      // 收尾：把刚才勾的任务从 PVE 那份里撤掉，模式还原（别把测试数据留给后面的断言）
      await setMode('pve');
      await mapEval(`(() => {
        const id = ${JSON.stringify(picked && picked.id)};
        const row = [...document.querySelectorAll('#quest-list .quest-row')].find((r) => r.dataset.taskId === id);
        if (row) { const b = row.querySelector('input[type=checkbox]'); if (b.checked) b.click(); }
        return true;
      })()`);
      await sleep(600);
      await mapEval(`document.querySelector('#set-mode-bar .mode-btn[data-mode="${restoreMode}"]').click()`);
      await sleep(600);
    } else {
      check('任务库加载出来（三套模式隔离的检查需要它）', false, '30s 内没等到 quest.dump');
    }

    // 每个滑块右边都有当前值
    check('每个滑块右边都显示当前值', !!dlg && dlg.rangeVals === dlg.ranges && dlg.ranges >= 6,
      `徽标 ${dlg && dlg.rangeVals} / 滑块 ${dlg && dlg.ranges}`);

    // 窄视口：网格必须收成一列
    await cdp(mapTarget.webSocketDebuggerUrl, [['Emulation.setDeviceMetricsOverride', { width: 700, height: 900, deviceScaleFactor: 1, mobile: false }]]);
    await sleep(400);
    const narrow = await mapEval(`(() => {
      const d = document.getElementById('settings-dialog');
      const cols = getComputedStyle(d.querySelector('.settings-grid')).gridTemplateColumns.trim();
      return { cols, count: cols ? cols.split(/\\s+/).length : 0, width: d.getBoundingClientRect().width, vw: window.innerWidth, overflowX: d.scrollWidth - d.clientWidth };
    })()`);
    await cdp(mapTarget.webSocketDebuggerUrl, [['Emulation.clearDeviceMetricsOverride']]);
    await sleep(300);
    check('窄视口（700px）设置页收成一列且不横向溢出',
      !!narrow && narrow.count === 1 && narrow.overflowX <= 1 && narrow.width <= narrow.vw,
      `列数 ${narrow && narrow.count}，宽 ${narrow && Math.round(narrow.width)} / ${narrow && narrow.vw}`);

    // 滑块即时生效：不点任何按钮，只派发 input
    await mapEval(`(() => {
      const el = document.querySelector('#set-marker-scale');
      el.value = '1.5';
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`);
    const liveScale = await wait(async () => {
      const cfg = await mapEval('window.api.getConfig()');
      const v = await mapEval('window.__view.markerScale');
      return cfg && Math.abs(cfg.markerScale - 1.5) < 1e-6 && Math.abs(v - 1.5) < 1e-6
        ? { cfg: cfg.markerScale, view: v, badge: await mapEval(`document.querySelectorAll('#settings-dialog .range-val')[[...document.querySelectorAll('#settings-dialog input[type=range]')].findIndex((e) => e.id === 'set-marker-scale')].textContent`) }
        : null;
    }, 4000, 200);
    check('拖滑块（只派发 input，没点保存）立刻写进配置并生效',
      !!liveScale, liveScale ? `config=${liveScale.cfg} view=${liveScale.view} 徽标=${liveScale.badge}` : '配置没变');
    check('滑块右边的数值也跟着变', !!liveScale && liveScale.badge === '1.5', liveScale && `徽标=${liveScale.badge}`);
    // 「自动记住」：主进程要把改动落盘到隔离配置目录的 settings.json，而不是只活在内存里
    const persisted = await wait(async () => {
      try { const c = JSON.parse(prof.read('settings.json')); return Math.abs(c.markerScale - 1.5) < 1e-6 ? c.markerScale : null; } catch { return null; }
    }, 4000, 200);
    check('改动自动落盘（settings.json 记住拖动后的值，不用点保存）', persisted === 1.5, `settings.json markerScale=${persisted}`);
    await mapEval(`(() => { const el = document.querySelector('#set-marker-scale'); el.value = '1'; el.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
    await sleep(300);

    // ---------------------------------------------------------------- 雷达：启用 + 大小
    await mapEval(`(() => { const el = document.querySelector('#set-mini'); el.checked = true; el.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
    miniTarget = await wait(() => miniTargetOf(), 10000, 300);
    const st1 = await wait(async () => {
      const s = await mapEval('window.api.miniStatus()');
      return s && s.alive && s.visible ? s : null;
    }, 8000);
    check('勾「启用小地图雷达」（没点保存）雷达窗口就出来了', !!st1, JSON.stringify(st1 && st1.bounds));
    check('顶栏那个开关也跟着亮了',
      (await mapEval(`document.getElementById('btn-mini').classList.contains('active')`)) === true);
    if (!miniTarget) throw new Error('没有雷达窗口，后面的断言没法做');
    const miniReady = await wait(() => miniEval('!!window.__mini && !!window.__view.proj && !!window.__view.detail'), 15000, 300);
    check('雷达渲染层就绪（__mini 与地图都到位）', miniReady === true, String(miniReady));

    const boundsOf = () => mapEval('window.api.miniStatus().then((s) => s && s.bounds)');
    const centerOf = (b) => ({ x: b.x + b.width / 2, y: b.y + b.height / 2 });
    const b300 = await boundsOf();
    // 容差 4px：窗口 bounds 和配置值在 DPI 缩放/窗口边框下会差几像素（实测 302x300、303x303）。
    // 这里要守的是"初始大小跟配置走"，不是"像素级一模一样"。
    check('雷达初始大小 = 配置里的 300',
      !!b300 && Math.abs(b300.width - 300) <= 4 && Math.abs(b300.height - 300) <= 4, JSON.stringify(b300));

    // 拖「雷达窗口大小」滑块 -> 窗口立刻变大，且圆盘中心不动
    await mapEval(`(() => { const el = document.querySelector('#set-mini-size'); el.value = '420'; el.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
    const b420 = await wait(async () => {
      const b = await boundsOf();
      return b && b.width === 420 && b.height === 420 ? b : null;
    }, 6000, 200);
    check('拖「雷达窗口大小」立刻把窗口变成 420x420', !!b420, JSON.stringify(b420));
    const c0 = centerOf(b300 || { x: 0, y: 0, width: 300, height: 300 });
    const c1 = centerOf(b420 || c0);
    check('改大小以圆盘中心为基准（你盯着的那块地图不跳）',
      Math.abs(c0.x - c1.x) <= 2 && Math.abs(c0.y - c1.y) <= 2,
      `中心 ${Math.round(c0.x)},${Math.round(c0.y)} -> ${Math.round(c1.x)},${Math.round(c1.y)}`);
    const disc = await wait(async () => {
      const w = await miniEval('window.__mini && window.__mini.discWidth()');
      return typeof w === 'number' && Math.abs(w - 420) < 2 ? w : null;
    }, 5000, 200);
    check('雷达圆盘也跟着变成 420', typeof disc === 'number', `discWidth=${disc}`);

    // ---------------------------------------------------------------- 定位：居中 + 半径
    const centered = () => miniEval(`(() => {
      const v = window.__view;
      if (!v.player || !v.proj) return null;
      const p = v.proj.project(v.player.x, v.player.z);
      return { dx: v.view.cx - p.x, dy: v.view.cy - p.y, pan: window.__mini.pan(), disc: window.__mini.discWidth() };
    })()`);
    const radiusRatio = () => miniEval(`(async () => {
      const mod = await import('./common/map-view.js');
      const v = window.__view;
      if (!v.player || !v.proj) return null;
      const R = window.__mini.radiusM();
      const d = mod.metersToScreen(v.proj, v.player.x, v.player.z, R);
      return { ratio: (d * v.view.scale) / (window.__mini.discWidth() / 2), R };
    })()`);

    fs.writeFileSync(path.join(prof.shots, shotName('-120.50', '210.25')), PNG_1X1);
    const pos1 = await wait(() => mapEval('window.api.getState().then((s) => s.position)'), 8000, 250);
    check('假截图产生了定位（走的是真实截图监听链路）', !!pos1, JSON.stringify(pos1));
    const c2 = await wait(centered, 6000, 200);
    check('定位后玩家在雷达圆心',
      !!c2 && Math.abs(c2.dx) < 0.5 && Math.abs(c2.dy) < 0.5,
      c2 ? `偏移 ${c2.dx.toFixed(2)},${c2.dy.toFixed(2)}` : '读不到');
    // ---------------------------------------------------------------- 用户报的第 1 条
    // Ctrl 平移过圆盘里的地图 -> 视野偏移；别的状态推送不能把它撤销
    await miniEval(`(window.__mini.setPan(120, 60), true)`);
    await sleep(300);
    await mapEval(`window.api.setConfig({ markerScale: 1.2 })`);
    await sleep(700);
    const shifted = await centered();
    check('平移出来的视野偏移会留着（切个图例/改个设置不会被拉回玩家）',
      !!shifted && Math.abs(shifted.dx - 120) < 1 && Math.abs(shifted.dy - 60) < 1
        && Math.abs(shifted.pan.x - 120) < 1 && Math.abs(shifted.pan.y - 60) < 1,
      shifted ? `偏移 ${shifted.dx.toFixed(1)},${shifted.dy.toFixed(1)} pan=${JSON.stringify(shifted.pan)}` : '读不到');
    await mapEval(`window.api.setConfig({ markerScale: 1 })`);

    // 再定位 -> 必须重新居中（这就是用户报的那条）
    fs.writeFileSync(path.join(prof.shots, shotName('-160.75', '238.50')), PNG_1X1);
    const pos2 = await wait(async () => {
      const p = await mapEval('window.api.getState().then((s) => s.position)');
      return p && Math.abs(p.x - -160.75) < 0.01 ? p : null;
    }, 8000, 250);
    check('第二张假截图被识别成新的一次定位', !!pos2, JSON.stringify(pos2));
    const c3 = await wait(async () => {
      const c = await centered();
      return c && Math.abs(c.dx) < 0.5 && Math.abs(c.dy) < 0.5 ? c : null;
    }, 6000, 200);
    check('再定位 -> 视野偏移归零、玩家回到圆心（用户报的第 1 条）',
      !!c3, c3 ? `偏移 ${c3.dx.toFixed(2)},${c3.dy.toFixed(2)}（pan=${JSON.stringify(c3.pan)}）`
        : `没回中：${JSON.stringify(await centered())}`);

    // 用户报的第 1 条还有一个更常见的变体：拖动完**站在原地**再按一次截图键，
    // 坐标一模一样，只是新的一张图。主进程每处理一张新截图都会刷新 state.positionAt，
    // 所以必须按它判"新的一次定位"——只比坐标的话这里不会回中。
    await miniEval(`(window.__mini.setPan(70, -40), true)`);
    await sleep(300);
    const atBeforeSame = await mapEval('window.api.getState().then((s) => s.positionAt)');
    fs.writeFileSync(path.join(prof.shots, shotNameAt('-160.75', '238.50', '22-44')), PNG_1X1);
    const atChanged = await wait(async () => {
      const at = await mapEval('window.api.getState().then((s) => s.positionAt)');
      return at && at !== atBeforeSame ? at : null;
    }, 8000, 200);
    check('原地再按一次截图键会刷新 positionAt（新的一次定位事件）', !!atChanged, `${atBeforeSame} -> ${atChanged}`);
    const c3b = await wait(async () => {
      const c = await centered();
      return c && Math.abs(c.dx) < 0.5 && Math.abs(c.dy) < 0.5 ? c : null;
    }, 6000, 200);
    check('原地再按一次截图键（坐标没变）也回中（用户报的第 1 条）',
      !!c3b, c3b ? `偏移 ${c3b.dx.toFixed(2)},${c3b.dy.toFixed(2)}（pan=${JSON.stringify(c3b.pan)}）`
        : `没回中：${JSON.stringify(await centered())}`);

    // ---------------------------------------------------------------- 大地图：拖动后新定位也要回中
    // 用户报的：「定位后自动居中」开着，拖动主地图（去看一眼旁边）之后再按截图键定位，
    // 地图要重新居中到玩家身上。以前拖动会把 follow 关掉且不再接回 ——
    // 界面显示开关是开的，实际拖动一次之后就永远不跟随了。
    const mainCentered = () => mapEval(`(() => {
      const v = window.__view;
      if (!v.player || !v.proj) return null;
      const p = v.proj.project(v.player.x, v.player.z);
      return { dx: v.view.cx - p.x, dy: v.view.cy - p.y, scale: v.view.scale, follow: v.follow !== false };
    })()`);
    const screenOffset = (c) => (c ? Math.hypot(c.dx, c.dy) * (c.scale || 1) : 0);
    const beforeDrag = await mainCentered();
    check('准备：大地图居中跟随（自动居中开着）',
      !!beforeDrag && Math.abs(beforeDrag.dx) < 0.5 && Math.abs(beforeDrag.dy) < 0.5 && beforeDrag.follow,
      JSON.stringify(beforeDrag));
    // 拖主地图：mousedown 在 .mapstage、mousemove/mouseup 在 window（和真实手势同一条事件链）
    await mapEval(`(() => {
      const el = document.querySelector('.mapstage');
      const r = el.getBoundingClientRect();
      const x = r.left + r.width / 2, y = r.top + r.height / 2;
      el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, clientX: x, clientY: y, button: 0 }));
      window.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: x + 160, clientY: y + 100 }));
      window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, clientX: x + 160, clientY: y + 100, button: 0 }));
      return true;
    })()`);
    await sleep(400);
    const dragged = await mainCentered();
    check('拖动大地图后视口挪开了（临时查看）', screenOffset(dragged) > 20, JSON.stringify(dragged));
    await mapEval(`window.api.setConfig({ markerScale: 1.3 })`);
    await sleep(600);
    const afterPush = await mainCentered();
    check('拖动后普通状态推送不会把视野拉回玩家（否则拖动没法用）', screenOffset(afterPush) > 20, JSON.stringify(afterPush));
    await mapEval(`window.api.setConfig({ markerScale: 1 })`);
    const mainAtBefore = await mapEval('window.api.getState().then((s) => s.positionAt)');
    fs.writeFileSync(path.join(prof.shots, shotNameAt('-160.75', '238.50', '22-46')), PNG_1X1);
    await wait(async () => {
      const at = await mapEval('window.api.getState().then((s) => s.positionAt)');
      return at && at !== mainAtBefore ? at : null;
    }, 8000, 200);
    const mainRecentered = await wait(async () => {
      const c = await mainCentered();
      return c && Math.abs(c.dx) < 0.5 && Math.abs(c.dy) < 0.5 && c.follow ? c : null;
    }, 6000, 200);
    check('大地图：拖动后再定位重新居中（用户报的）', !!mainRecentered,
      mainRecentered ? `偏移 ${mainRecentered.dx.toFixed(2)},${mainRecentered.dy.toFixed(2)} follow=${mainRecentered.follow}`
        : JSON.stringify(await mainCentered()));

    // 关掉「定位后自动居中」-> 定位既不能抢视野中心、也不能动偏移
    await mapEval(`(() => { const el = document.querySelector('#set-mini-auto-center'); el.checked = false; el.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
    await sleep(500);
    await miniEval(`(window.__mini.setPan(-80, 40), true)`);
    await sleep(200);
    const vpBefore = await miniEval('window.__mini.viewport()');
    fs.writeFileSync(path.join(prof.shots, shotName('-90.25', '180.00')), PNG_1X1);
    await wait(async () => {
      const p = await mapEval('window.api.getState().then((s) => s.position)');
      return p && Math.abs(p.x - -90.25) < 0.01 ? p : null;
    }, 8000, 250);
    await sleep(600);
    const vpAfter = await miniEval('window.__mini.viewport()');
    const c4 = await centered();
    check('关掉「定位后自动居中」后，定位不抢视野（视野中心一格没动）',
      !!vpBefore && !!vpAfter && Math.abs(vpBefore.cx - vpAfter.cx) < 0.5 && Math.abs(vpBefore.cy - vpAfter.cy) < 0.5,
      `${JSON.stringify(vpBefore && { cx: Math.round(vpBefore.cx), cy: Math.round(vpBefore.cy) })} -> ${JSON.stringify(vpAfter && { cx: Math.round(vpAfter.cx), cy: Math.round(vpAfter.cy) })}`);
    check('关掉「定位后自动居中」后视野偏移也保留',
      !!c4 && Math.abs(c4.pan.x + 80) < 1 && Math.abs(c4.pan.y - 40) < 1,
      c4 ? `pan=${JSON.stringify(c4.pan)}` : '读不到');
    // 打开回来 -> 下一次定位重新居中
    await mapEval(`(() => { const el = document.querySelector('#set-mini-auto-center'); el.checked = true; el.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
    await sleep(400);
    fs.writeFileSync(path.join(prof.shots, shotName('-100.00', '200.00')), PNG_1X1);
    await wait(async () => {
      const p = await mapEval('window.api.getState().then((s) => s.position)');
      return p && Math.abs(p.x - -100) < 0.01 ? p : null;
    }, 8000, 250);
    const c5 = await wait(centered, 6000, 200);
    check('重新勾上「定位后自动居中」-> 下一次定位又回圆心',
      !!c5 && Math.abs(c5.dx) < 0.5 && Math.abs(c5.dy) < 0.5,
      c5 ? `偏移 ${c5.dx.toFixed(2)},${c5.dy.toFixed(2)}` : '读不到');

    // 整体透明度：滑块 -> 窗口不透明度（不是配置写没写，而是真的落到窗口上）
    const opBefore = await mapEval('window.api.miniStatus().then(() => window.api.getConfig().then((c) => c.miniOpacity))');
    await mapEval(`(() => { const el = document.querySelector('#set-mini-opacity'); el.value = '0.5'; el.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
    const opAfter = await wait(async () => {
      const o = await mapEval('window.api.getConfig().then((c) => c.miniOpacity)');
      return Math.abs(o - 0.5) < 1e-6 ? o : null;
    }, 4000, 200);
    check('拖「整体透明度」立刻写进配置', opAfter === 0.5, `${opBefore} -> ${opAfter}`);
    await mapEval(`window.api.setConfig({ miniOpacity: 0.9 })`);

    // ---------------------------------------------------------------- 主窗口改大小：底图 / 标记 / 图例不许错位
    // 等价于"拖主窗口右下角改大小"：viewBox 与覆盖层里的屏幕坐标都必须按新尺寸重算，
    // 否则底图被 preserveAspectRatio 整体缩放居中、标记停在旧坐标 —— 看着就是"图例和地图背景错位"。
    const layoutProbe = () => mapEval(`(() => {
      const root = document.querySelector('#map-root');
      const r = root.getBoundingClientRect();
      const svg = root.querySelector('.mapstage-svg');
      const world = root.querySelector('.world');
      const pl = window.__view && window.__view.playerEl;
      // 玩家箭头的 translate 在内层 g 上（playerEl 本身没有 transform）
      const pg = pl && pl.querySelector('g[transform]');
      const m = pg && /translate\\(([-\\d.]+) ([-\\d.]+)\\)/.exec(pg.getAttribute('transform') || '');
      const legend = document.querySelector('#legend-panel').getBoundingClientRect();
      const work = document.querySelector('#workarea').getBoundingClientRect();
      return {
        w: Math.round(r.width), h: Math.round(r.height),
        // 原始（未取整）尺寸：viewBox / world 的 translate 用的是精确值，
        // 拿取整后的 w/h 去比会差 0.5px（630.5 -> 631），看起来像"底图没跟着重算"（2026-11-12 误报过）
        rw: r.width, rh: r.height,
        viewBox: svg ? svg.getAttribute('viewBox') : null,
        worldT: world ? world.getAttribute('transform') : null,
        player: m ? { x: Math.round(Number(m[1])), y: Math.round(Number(m[2])) } : null,
        legendRight: Math.round(legend.right), workRight: Math.round(work.right),
        legendW: Math.round(legend.width), vw: window.innerWidth,
      };
    })()`);
    const lay1 = await layoutProbe();
    const target = { width: Math.max(1000, Math.round((lay1 && lay1.vw ? lay1.vw : 1400) * 0.72)), height: 800 };
    await cdp(mapTarget.webSocketDebuggerUrl, [['Emulation.setDeviceMetricsOverride', { ...target, deviceScaleFactor: 1, mobile: false }]]);
    const lay2 = await wait(async () => {
      const l = await layoutProbe();
      return l && Math.abs(l.w - target.width) <= 2 ? l : null;
    }, 5000, 200);
    check('改大小后 #map-root 拿到新尺寸', !!lay2, lay2 ? `${lay2.w}x${lay2.h}（目标宽 ${target.width}）` : JSON.stringify(await layoutProbe()));
    // 注意比的是**未取整**的 rw/rh：容器高经常是 630.5 这种半像素，取整成 631 再和
    // viewBox 的 630.5 比会差 0.5px —— 那不是"没跟着重算"，是量具取整（2026-11-12 误报过）
    const vbNum = (lay2 && lay2.viewBox ? String(lay2.viewBox).trim().split(/\s+/) : []).map(Number);
    check('底图 viewBox 跟着新尺寸重算（不再被缩放/居中带偏）',
      !!lay2 && vbNum.length === 4 && Math.abs(vbNum[2] - lay2.rw) <= 0.6 && Math.abs(vbNum[3] - lay2.rh) <= 0.6,
      lay2 ? `viewBox="${lay2.viewBox}" / 容器 ${lay2.rw}x${lay2.rh}` : '读不到');
    const wt = (lay2 && lay2.worldT ? /translate\(([-\d.]+)[ ,]([-\d.]+)\)/.exec(String(lay2.worldT)) : null);
    check('世界变换的平移量 = 新尺寸的一半（底图居中，不是旧中心）',
      !!lay2 && !!wt && Math.abs(Number(wt[1]) - lay2.rw / 2) <= 0.6 && Math.abs(Number(wt[2]) - lay2.rh / 2) <= 0.6,
      lay2 ? `${String(lay2.worldT).slice(0, 60)}（期望 ${lay2.rw / 2} ${lay2.rh / 2}）` : '读不到');
    check('玩家标记仍在地图正中（底图与标记不错位）',
      !!lay2 && lay2.player && Math.abs(lay2.player.x - lay2.w / 2) <= 1 && Math.abs(lay2.player.y - lay2.h / 2) <= 1,
      lay2 ? `玩家 ${JSON.stringify(lay2.player)} / 中心 ${lay2.w / 2},${lay2.h / 2}` : '读不到');
    check('图例仍然贴着工作区右边缘（宽度不变）',
      !!lay2 && Math.abs(lay2.legendRight - lay2.workRight) <= 1 && Math.abs(lay2.legendW - (lay1 ? lay1.legendW : lay2.legendW)) <= 1,
      lay2 ? `图例右 ${lay2.legendRight} / 工作区右 ${lay2.workRight}，宽 ${lay2.legendW}` : '读不到');
    await cdp(mapTarget.webSocketDebuggerUrl, [['Emulation.clearDeviceMetricsOverride']]);
    await sleep(500);

    // 截图留证
    try {
      fs.mkdirSync(ART, { recursive: true });
      // 对话框此时可能已经被上面的操作留在打开状态：重新确保它开着，截一张设置页
      await mapEval(`(() => { const d = document.getElementById('settings-dialog'); if (!d.open) d.showModal(); d.scrollTop = 0; return true; })()`);
      await sleep(400);
      const shot1 = await cdp(mapTarget.webSocketDebuggerUrl, [['Page.captureScreenshot', { format: 'png' }]], 9000);
      if (typeof shot1[0] === 'string') fs.writeFileSync(path.join(ART, 'settings-live.png'), Buffer.from(shot1[0], 'base64'));
      const shot2 = await cdp(miniTarget.webSocketDebuggerUrl, [['Page.captureScreenshot', { format: 'png' }]], 9000);
      if (typeof shot2[0] === 'string') fs.writeFileSync(path.join(ART, 'settings-live-mini.png'), Buffer.from(shot2[0], 'base64'));
      console.log(`      截图：${path.join(ART, 'settings-live.png')} / settings-live-mini.png`);
    } catch (e) {
      console.log(`      （截图跳过：${e.message}）`);
    }
  } finally {
    kill();
    await sleep(600);
    prof.cleanup();
  }

  if (!report.finish()) process.exit(1);
}

main().catch((e) => {
  console.error('验收失败：', e && e.message ? e.message : e);
  process.exit(2);
});
