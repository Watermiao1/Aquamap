#!/usr/bin/env node
'use strict';

/**
 * 任务线「点完成 → 自动标出下一个」端到端验收。
 *
 * 用户要求："任务线点击完成，自动把下一个任务标记"。
 *
 * 量八件事（对着真 UI 点）：
 *   1) 每条**顺序线**上有且只有一个「下一个」（琥珀色标签 + `.ql-step.next`）
 *   2) 按名字归堆的组（`sequential: false`，列表里标「分组」）一个都不标 —— 组里没有先后关系
 *   3) 线是收起状态时点「完成」-> 自动展开（否则标了个看不见的东西）
 *   4) 点完第一环 -> 「下一个」从第 1 环移到第 2 环，并且闪一下（`.flash`）
 *   5) 点完第一环 -> 任务栏勾选跟着挪：做完那环取消勾选、下一环勾上（界面也重画了）
 *   6) 关掉「隐藏已完成」后点「取消」-> 「下一个」回到刚取消的那一环
 *   7) 点**最后一环**「完成」-> 整条线每一环取消勾选 + 一起标成已完成（整条线收尾）
 *   8) 取消**中间某一环** -> 它后面的每一环一并取消已完成，前面的保持不变
 *
 * 用法（runner 会自动起隔离实例并给 --port）：
 *   npm run verify -- --only=quest-next
 *   npx electron . --remote-debugging-port=9222  &&  node tools/verify-quest-next.js
 */
const { evaluate, waitFor, waitForTarget } = require('./lib/cdp');
const { createReport } = require('./lib/suite');

const arg = (n, d) => {
  const a = process.argv.find((x) => x.startsWith('--' + n));
  return a && a.includes('=') ? a.split('=')[1] : d;
};
const PORT = Number(arg('port', 9222));

const report = createReport('任务线「完成 -> 自动标出下一个」');
const check = report.check;

/** 打开任务线弹窗（已开着就不动） */
const OPEN = `(() => {
  const d = document.getElementById('questline-dialog');
  if (!d || !d.open) {
    const b = document.getElementById('questline-open');
    if (!b) return false;
    b.click();
  }
  return true;
})()`;

/** 全部顺序线的「下一个」统计 */
const LINES = `(() => {
  const out = [];
  for (const el of document.querySelectorAll('#ql-list .ql-line')) {
    const isGroup = !!el.querySelector('.ql-x') && /分组/.test(el.querySelector('.ql-x').textContent);
    const next = [...el.querySelectorAll('.ql-step[data-next="1"]')];
    out.push({
      id: el.getAttribute('data-line'),
      isGroup,
      collapsed: el.classList.contains('collapsed'),
      steps: el.querySelectorAll('.ql-step').length,
      nextCount: next.length,
      nextTask: next.length ? next[0].getAttribute('data-task') : null,
      nextTag: next.length ? ((next[0].querySelector('.ql-tag.next') || {}).textContent || '') : '',
    });
  }
  return out;
})()`;

/** 某条线的状态（含顺序，便于断言"下一个"移到了第几环） */
const LINE = (lineId) => `(() => {
  const el = document.querySelector('#ql-list .ql-line[data-line=' + JSON.stringify(${JSON.stringify(lineId)}) + ']');
  if (!el) return { missing: true };
  const steps = [...el.querySelectorAll('.ql-step')];
  const next = el.querySelector('.ql-step[data-next="1"]');
  return {
    collapsed: el.classList.contains('collapsed'),
    order: steps.map((s) => s.getAttribute('data-task')),
    next: next ? next.getAttribute('data-task') : null,
    nextTag: next ? ((next.querySelector('.ql-tag.next') || {}).textContent || '') : '',
    flash: next ? next.classList.contains('flash') : false,
  };
})()`;

/** 找一条"未完成环数 >= 3"的顺序线，并把它的 id 返回 */
const PICK = `(() => {
  for (const el of document.querySelectorAll('#ql-list .ql-line')) {
    const isGroup = !!el.querySelector('.ql-x') && /分组/.test(el.querySelector('.ql-x').textContent);
    if (isGroup) continue;
    const undone = [...el.querySelectorAll('.ql-step')].filter((s) => !s.classList.contains('done'));
    if (undone.length >= 3) return { id: el.getAttribute('data-line'), undone: undone.length };
  }
  return null;
})()`;

const clickDone = (lineId, index) => `(() => {
  const el = document.querySelector('#ql-list .ql-line[data-line=' + JSON.stringify(${JSON.stringify(lineId)}) + ']');
  if (!el) return false;
  const btn = [...el.querySelectorAll('.ql-step .ql-done-btn')][${Number(index)}];
  if (!btn) return false;
  btn.click();
  return true;
})()`;

async function main() {
  const target = await waitForTarget(PORT, (t) => t.url.endsWith('/map.html'), 30000);
  if (!target) throw new Error('没找到主窗口（用 --remote-debugging-port 启动了吗？）');
  const ev = (expr) => evaluate(target.webSocketDebuggerUrl, expr);

  try {
    // 冷启动时任务库还在异步加载，第一下点「任务线」按钮可能还没绑上事件（点了没反应）。
    // 所以每轮都重试一次点击再数行数 —— 以前只点一次，碰上加载慢就假红。
    const ready = await waitFor(async () => {
      const opened = await ev(OPEN);
      if (opened !== true) return false;
      const n = await ev("document.querySelectorAll('#ql-list .ql-line').length");
      return n > 0;
    }, 40000, 500);
    check('任务线弹窗打开并渲染出列表', ready === true, String(ready));
    if (ready !== true) throw new Error('任务线没渲染出来，后面的断言没法做');

    // ---------------------------------------------------------------- 1) 顺序线：有且只有一个「下一个」
    const lines = await ev(LINES);
    const seq = (lines || []).filter((l) => !l.isGroup && l.steps > 0);
    check('准备：列表里有顺序线', seq.length > 0, `${seq.length} 条顺序线 / 共 ${(lines || []).length} 条`);
    const multi = seq.filter((l) => l.nextCount > 1);
    check('每条顺序线最多只有一个「下一个」（不会同时标两个）', multi.length === 0,
      multi.length ? multi.map((l) => `${l.id}:${l.nextCount}`).join(',') : `顺序线 ${seq.length} 条`);
    const tagged = seq.filter((l) => l.nextCount === 1 && l.nextTag === '下一个');
    check('标出来的那一环带「下一个」标签', tagged.length > 0,
      `${tagged.length} 条线有标签，例如 ${tagged[0] ? tagged[0].id : '—'}`);

    // ---------------------------------------------------------------- 2) 归堆组不标
    // 注意：分组是按"名字前缀归堆"兜出来的，当前数据/筛选下可能一个都没有
    // （没有就当这条无从验证，规则本身在 test/quest-next-step.test.js 里用合成数据验过）。
    const groups = (lines || []).filter((l) => l.isGroup);
    const badGroups = groups.filter((g) => g.nextCount > 0);
    check('分组里一个「下一个」都不标（组里没有先后，标了就是凭空造顺序）',
      badGroups.length === 0,
      badGroups.length ? badGroups.map((g) => g.id).join(',')
        : (groups.length ? `分组 ${groups.length} 个，均未标` : '本次筛选下没有分组，跳过（规则由单测覆盖）'));

    // ---------------------------------------------------------------- 3) 收起状态下点完成 -> 自动展开
    const picked = await ev(PICK);
    check('准备：找到一条 ≥3 环未完成的顺序线', !!picked, picked ? `${picked.id}（${picked.undone} 环未完成）` : '没有');
    if (!picked) throw new Error('没有可验证的线');

    await ev(`(() => {
      const el = document.querySelector('#ql-list .ql-line[data-line=' + JSON.stringify(${JSON.stringify(picked.id)}) + ']');
      if (el && !el.classList.contains('collapsed')) el.querySelector('.ql-line-head').click();
      return true;
    })()`);
    const before = await ev(LINE(picked.id));
    check('准备：这条线已收起', before && before.collapsed === true, JSON.stringify(before && before.collapsed));
    const firstTask = before && before.order[0];
    check('收起时「下一个」是第 1 环', before && before.next === firstTask,
      before ? `下一个=${before.next} / 第 1 环=${firstTask}` : '读不到');

    await ev(clickDone(picked.id, 0));
    const after = await waitFor(async () => {
      const s = await ev(LINE(picked.id));
      return s && s.next && s.next !== firstTask ? s : null;
    }, 8000, 250);
    check('点「完成」-> 线自动展开（收起状态下标了也看不见）', after && after.collapsed === false,
      after ? `collapsed=${after.collapsed}` : '没等到变化');
    // 期望的"下一个"= 点之前那一条线的**下一环**。
    // 不能直接拿 after.order[1] 比：开了「隐藏已完成」时刚做完那一环会从列表里消失，
    // 下一个就变成了可见的第 1 行（order[0]）—— 拿点之前的顺序算才稳。
    const beforeIdx = before ? before.order.indexOf(firstTask) : -1;
    const expectedNext = beforeIdx >= 0 ? before.order[beforeIdx + 1] : null;
    check('点「完成」-> 「下一个」移到紧跟着的下一环',
      !!after && !!expectedNext && after.next === expectedNext,
      after ? `原来=${firstTask} 期望下一个=${expectedNext} 实际=${after.next}` : '');
    check('新标的这一环带「下一个」标签', !!after && after.nextTag === '下一个', after ? after.nextTag : '');
    check('新标的这一环闪了一下（.flash，1.4s 后自己退）', !!after && after.flash === true, after ? String(after.flash) : '');

    // ---------------------------------------------------------------- 4) 勾选跟着挪到下一环
    // 用户要求（2026-11-11）："点击完成惩罚者-4（当前任务），应该自动取消勾选惩罚者-4，
    // 并勾选（后置任务）惩罚者-5"。勾选 = "任务栏里还有它"，做完就该换成下一环。
    // 两处都要看：任务状态（quest.checked）+ 那一行勾选框的真实 checked（DOM 有没有跟着重画）。
    const shift = await waitFor(async () => {
      const s = await ev(`(() => {
        const c = window.__quest.checked;
        const el = document.querySelector('#ql-list .ql-line[data-line=' + JSON.stringify(${JSON.stringify(picked.id)}) + ']');
        const row = el ? el.querySelector('.ql-step[data-task=' + JSON.stringify(${JSON.stringify(expectedNext)}) + ']') : null;
        const cb = row ? row.querySelector('input[data-check]') : null;
        return {
          selfChecked: c.has(${JSON.stringify(firstTask)}),
          nextChecked: c.has(${JSON.stringify(expectedNext)}),
          nextDom: cb ? cb.checked : null,
        };
      })()`);
      return s && !s.selfChecked && s.nextChecked ? s : null;
    }, 8000, 250);
    check('点「完成」-> 做完的那一环自动取消勾选（不再画到地图上）',
      !!shift, shift ? `勾选=${shift.selfChecked}` : '等到超时');
    check('点「完成」-> 后置任务自动勾上（任务栏换成下一环）',
      !!shift && shift.nextChecked === true, shift ? `下一环勾选=${shift.nextChecked}` : '等到超时');
    check('后置任务那一行的勾选框也真的打勾了（界面跟着重画）',
      !!shift && shift.nextDom === true, shift ? `DOM checked=${shift.nextDom}` : '');

    // ---------------------------------------------------------------- 4) 取消 -> 「下一个」回到那一环
    // 先关掉「隐藏已完成」，否则做完的那一环被藏起来，取消按钮根本点不到
    await ev("(() => { const b = document.getElementById('ql-hidedone'); if (b && b.classList.contains('active')) b.click(); return true; })()");
    const shown = await waitFor(async () => {
      const s = await ev(LINE(picked.id));
      return s && s.order.length >= 2 ? s : null;
    }, 6000, 250);
    check('关掉「隐藏已完成」后已完成的环节回到列表里', !!shown, shown ? `${shown.order.length} 环` : '');
    // 用户要求（2026-11-11）：完成之后那颗按钮上的字叫「取消」，不叫「撤销」
    const doneBtnText = await ev(`(() => {
      const el = document.querySelector('#ql-list .ql-line[data-line=' + JSON.stringify(${JSON.stringify(picked.id)}) + ']');
      const row = el && el.querySelector('.ql-step[data-task=' + JSON.stringify(${JSON.stringify(firstTask)}) + ']');
      const btn = row && row.querySelector('.ql-done-btn');
      return btn ? btn.textContent.trim() : null;
    })()`);
    check('已完成的环节，按钮上是「取消」（不是「撤销」）', doneBtnText === '取消', String(doneBtnText));
    const undoOk = await ev(`(() => {
      const el = document.querySelector('#ql-list .ql-line[data-line=' + JSON.stringify(${JSON.stringify(picked.id)}) + ']');
      if (!el) return false;
      const row = el.querySelector('.ql-step[data-task=' + JSON.stringify(${JSON.stringify(firstTask)}) + ']');
      if (!row) return false;
      const btn = row.querySelector('.ql-done-btn');
      if (!btn) return false;
      btn.click();
      return true;
    })()`);
    const back = await waitFor(async () => {
      const s = await ev(LINE(picked.id));
      return s && s.next === firstTask ? s : null;
    }, 8000, 250);
    check('点「取消」-> 「下一个」回到刚取消的那一环（顺序是真的按状态算的）',
      undoOk === true && !!back, back ? `下一个=${back.next}` : '没回来');

    // ---------------------------------------------------------------- 5) 最后一环：整条线收尾
    // 用户要求（2026-11-11）："一整条线最后的任务点击了完成，那么前面的所有任务都取消勾选，
    // 并且自动完成"。这条线上第一环刚被"取消"过（在 skip 黑名单里），正好顺带验一下
    // 收尾时会把它一起标成已完成。
    const tail = await ev(`(() => {
      const L = (window.__questLine.lines || []).find((l) => String(l.id) === ${JSON.stringify(picked.id)});
      if (!L || !L.tasks.length) return null;
      const t = L.tasks[L.tasks.length - 1];
      return { task: String(t.id), name: t.name, total: L.tasks.length };
    })()`);
    check('准备：拿到这条线的最后一环', !!tail, tail ? `${tail.name}（共 ${tail.total} 环）` : '读不到');
    const tailClicked = await ev(`(() => {
      const el = document.querySelector('#ql-list .ql-line[data-line=' + JSON.stringify(${JSON.stringify(picked.id)}) + ']');
      const row = el && el.querySelector('.ql-step[data-task=' + JSON.stringify(${JSON.stringify(tail && tail.task)}) + ']');
      const btn = row && row.querySelector('.ql-done-btn');
      if (!btn) return false;
      btn.click();
      return true;
    })()`);
    const finished = await waitFor(async () => {
      const s = await ev(`(() => {
        const L = (window.__questLine.lines || []).find((l) => String(l.id) === ${JSON.stringify(picked.id)});
        if (!L) return null;
        const idsOf = (t) => (t.ids && t.ids.length ? t.ids : [t.id]).map(String);
        const c = window.__quest.checked;
        const d = window.__questLine.done;
        const el = document.querySelector('#ql-list .ql-line[data-line=' + JSON.stringify(${JSON.stringify(picked.id)}) + ']');
        return {
          anyChecked: L.tasks.some((t) => idsOf(t).some((id) => c.has(id))),
          allDone: L.tasks.every((t) => idsOf(t).some((id) => d.has(id))),
          domChecked: el ? el.querySelectorAll('.ql-step input[data-check]:checked').length : -1,
        };
      })()`);
      return s && s.allDone && !s.anyChecked ? s : null;
    }, 10000, 250);
    check('点最后一环「完成」-> 前面每一环一起标成已完成（进度直接到满）',
      !!finished && finished.allDone === true, finished ? `allDone=${finished.allDone}` : '等到超时');
    check('点最后一环「完成」-> 整条线每一环都从任务栏里取消勾选',
      !!finished && finished.anyChecked === false, finished ? `anyChecked=${finished.anyChecked}` : '');
    check('界面上那些勾选框也真的都空掉了（不是只改了状态）',
      !!finished && finished.domChecked === 0, finished ? `还勾着 ${finished.domChecked} 个` : '');
    check('最后一环的按钮真的被点到了（不是空跑）', tailClicked === true, String(tailClicked));

    // ---------------------------------------------------------------- 6) 取消中间某一环 -> 后面一并取消
    // 用户要求（2026-11-11）："如果任务线前面的任务取消了已完成，那么后面的一并取消已完成"。
    // 上一节已经把整条线做完了，正好拿它来验：取消第 4 环，前 3 环必须保持已完成，
    // 第 4 环及以后必须一起变回未完成。
    const order = await ev(`(() => {
      const L = (window.__questLine.lines || []).find((l) => String(l.id) === ${JSON.stringify(picked.id)});
      return L ? L.tasks.map((t) => String(t.id)) : null;
    })()`);
    const midIdx = Math.min(3, (order || []).length - 1);
    const midTask = order && order[midIdx];
    check('准备：这条线至少有 4 环（够验"取消中间一环"）', (order || []).length >= 4, `${(order || []).length} 环`);
    const midCancel = await ev(`(() => {
      const el = document.querySelector('#ql-list .ql-line[data-line=' + JSON.stringify(${JSON.stringify(picked.id)}) + ']');
      const row = el && el.querySelector('.ql-step[data-task=' + JSON.stringify(${JSON.stringify(midTask)}) + ']');
      const btn = row && row.querySelector('.ql-done-btn');
      if (!btn) return false;
      btn.click();
      return true;
    })()`);
    const cascade = await waitFor(async () => {
      const s = await ev(`(() => {
        const L = (window.__questLine.lines || []).find((l) => String(l.id) === ${JSON.stringify(picked.id)});
        if (!L) return null;
        const idsOf = (t) => (t.ids && t.ids.length ? t.ids : [t.id]).map(String);
        const d = window.__questLine.done;
        const state = L.tasks.map((t) => idsOf(t).some((id) => d.has(id)));
        return {
          before: state.slice(0, ${midIdx}),
          after: state.slice(${midIdx}),
        };
      })()`);
      if (!s) return null;
      return s.after.every((x) => !x) ? s : null;
    }, 10000, 250);
    check('取消中间某一环 -> 它后面的每一环一起变回未完成',
      !!cascade && cascade.after.every((x) => x === false), cascade ? `后面 ${cascade.after.length} 环还剩 ${cascade.after.filter(Boolean).length} 个已完成` : '等到超时');
    check('取消中间某一环 -> 它前面的那些环保持已完成（不会跟着一起掉）',
      !!cascade && cascade.before.every((x) => x === true), cascade ? `前面 ${cascade.before.length} 环还剩 ${cascade.before.filter(Boolean).length} 个已完成` : '');
    check('那一环的「取消」按钮真的被点到了（不是空跑）', midCancel === true, String(midCancel));
  } finally {
    try {
      // 恢复「隐藏已完成」默认开
      await ev("(() => { const b = document.getElementById('ql-hidedone'); if (b && !b.classList.contains('active')) b.click(); return true; })()");
    } catch {}
  }

  if (!report.finish()) process.exit(1);
}

main().catch((e) => {
  console.error('验收失败：', e && e.message ? e.message : e);
  process.exit(2);
});
