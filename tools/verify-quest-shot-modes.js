#!/usr/bin/env node
'use strict';

/**
 * 「截图添任务」两种模式 + 取消张数上限 —— 对着真 UI 点一遍。
 *
 * 用例（用户 2026-11-13）：
 *   1) 弹窗有「角色 → 任务 / 商人 → 任务」两个模式按钮，默认角色模式；
 *   2) 每种模式只显示自己那段说明，商人页写明四种底色 + 右上角文字怎么判；
 *   3) 点模式按钮会重开一轮收集，主进程 quest-shot:state 里的 mode 跟着变；
 *   4) 张数上限真的没了（limit=0，文案里没有"最多 12 张"）；
 *   5) 取消/关闭后收集会话关掉，不留在后台继续吃截图。
 *
 * 用法:
 *   npx electron . --remote-debugging-port=9222
 *   node tools/verify-quest-shot-modes.js [--port=9222]
 */
const { createReport } = require('./lib/suite');

const arg = (n, d) => {
  const a = process.argv.find((x) => x.startsWith(`--${n}`));
  return a && a.includes('=') ? a.split('=')[1] : d;
};
const PORT = Number(arg('port', 9222));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function targets() {
  const r = await fetch(`http://127.0.0.1:${PORT}/json/list`);
  if (!r.ok) throw new Error(`CDP /json/list 返回 ${r.status}`);
  return r.json();
}

function cdp(wsUrl, calls) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let id = 0;
    const pending = new Map();
    const results = [];
    ws.onopen = async () => {
      for (const [method, params] of calls) {
        const myId = ++id;
        const p = new Promise((res) => pending.set(myId, res));
        ws.send(JSON.stringify({ id: myId, method, params }));
        results.push(await p);
      }
      ws.close();
      resolve(results.map((m) => {
        const r = m && m.result;
        if (r && r.exceptionDetails) {
          const d = r.exceptionDetails;
          return { __error: (d.exception && (d.exception.description || d.exception.value)) || d.text };
        }
        return r && r.result && 'value' in r.result ? r.result.value : (r && 'result' in r ? r.result.value : m);
      }));
    };
    ws.onerror = (e) => reject(new Error(`ws error ${e.message || ''}`));
    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && pending.has(msg.id)) pending.get(msg.id)(msg);
    };
  });
}

const report = createReport('截图添任务两种模式');
const check = report.check;

(async () => {
  const list = await targets();
  const mapTarget = list.find((t) => t.url.endsWith('/map.html'));
  if (!mapTarget) throw new Error('未找到主窗口（用 --remote-debugging-port 启动了吗？）');
  const ws = mapTarget.webSocketDebuggerUrl;
  const ev = (expr) => cdp(ws, [['Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }]]).then((r) => r[0]);

  await ev('location.reload()');
  await sleep(2500);
  const ready = await ev(`(async () => { for (let i = 0; i < 60; i++) {
    if (window.api && document.querySelector('#quest-shot-add') && document.querySelector('#quest-shot-dialog')) return true;
    await new Promise((r) => setTimeout(r, 150));
  } return false; })()`);
  check('主窗口与截图弹窗都加载出来了', ready === true);

  // 打开弹窗（默认角色模式）
  await ev(`document.querySelector('#quest-shot-add').click()`);
  await sleep(500);
  const init = await ev(`(() => {
    const dlg = document.querySelector('#quest-shot-dialog');
    const modes = [...document.querySelectorAll('.qs-mode')].map((b) => ({ mode: b.dataset.qsMode, active: b.classList.contains('active') }));
    return {
      open: dlg.open,
      modes,
      charLead: !document.querySelector('#qs-lead-character').hidden,
      traderLead: !document.querySelector('#qs-lead-trader').hidden,
      grid: (document.querySelector('#qs-grid') || {}).textContent || '',
      allText: document.querySelector('.qs-wrap').textContent,
    };
  })()`);
  check('点「截图添任务」能开弹窗', init.open === true);
  check('两种模式按钮都在，默认是角色模式',
    init.modes.length === 2 && init.modes.some((m) => m.mode === 'character' && m.active) && init.modes.some((m) => m.mode === 'trader'),
    JSON.stringify(init.modes));
  check('默认只显示角色页说明', init.charLead === true && init.traderLead === false);
  const lead = await ev(`(() => { const t = document.querySelector('#qs-lead-trader').textContent;
    return /棕/.test(t) && /蓝/.test(t) && /黑/.test(t) && /白/.test(t) && /最右上角/.test(t); })()`);
  check('商人页说明写全了四种底色 + 右上角判断', lead === true);
  const lockLeadText = await ev(`document.querySelector('#qs-lead-trader').textContent.replace(/\s+/g, ' ')`);
  check('只有纯黑算失败，暗红带锁写明跳过',
    /纯黑/.test(lockLeadText) && /不想做\/失败/.test(lockLeadText) && /未解锁/.test(lockLeadText),
    String(lockLeadText).slice(0, 120));
  check('界面上没有「最多 12 张」', !/最多 12 张/.test(init.allText) && /不限张数/.test(init.allText));
  check('空状态提示跟着角色模式走', /角色 → 任务/.test(init.grid), init.grid.trim().slice(0, 40));

  const st0 = await ev(`window.api.questShotState()`);
  check('主进程会话已开，模式=角色，且不限张数',
    st0 && st0.active === true && st0.mode === 'character' && st0.limit === 0,
    JSON.stringify(st0));

  // 切到商人模式
  await ev(`document.querySelector('[data-qs-mode="trader"]').click()`);
  await sleep(500);
  const trader = await ev(`(() => ({
    active: document.querySelector('.qs-mode.active').dataset.qsMode,
    charLead: !document.querySelector('#qs-lead-character').hidden,
    traderLead: !document.querySelector('#qs-lead-trader').hidden,
    grid: (document.querySelector('#qs-grid') || {}).textContent || '',
  }))()`);
  const st1 = await ev(`window.api.questShotState()`);
  check('切到商人模式：按钮高亮 / 说明换掉 / 已收截图清空',
    trader.active === 'trader' && trader.charLead === false && trader.traderLead === true && st1.files.length === 0,
    `active=${trader.active} files=${st1.files.length}`);
  check('主进程会话模式跟着切成 trader', st1 && st1.active === true && st1.mode === 'trader', JSON.stringify(st1));
  check('空状态提示跟着商人模式走', /商人 → 任务/.test(trader.grid), trader.grid.trim().slice(0, 40));

  // 切回角色模式
  await ev(`document.querySelector('[data-qs-mode="character"]').click()`);
  await sleep(400);
  const st2 = await ev(`window.api.questShotState()`);
  check('切回角色模式：主进程会话重新开过一轮',
    st2 && st2.mode === 'character' && st2.active === true, JSON.stringify(st2));

  // 取消：会话要真的关掉，不然会一直收玩家之后的每一张截图
  await ev(`document.querySelector('#qs-cancel').click()`);
  await sleep(400);
  const closed = await ev(`({ open: document.querySelector('#quest-shot-dialog').open })`);
  const st3 = await ev(`window.api.questShotState()`);
  check('取消能关掉弹窗并停止收集', closed.open === false && st3.active === false, JSON.stringify(st3));

  report.finish();
})().catch((e) => {
  console.error('验收脚本出错:', e.message);
  process.exit(1);
});
