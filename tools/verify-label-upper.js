#!/usr/bin/env node
'use strict';

/**
 * 立交桥「室内地名」图例行的端到端验收。
 *
 * 需求（用户原话）：
 *   ① 「在选中立交桥的时候…关闭立交桥商场内店名」——63 条店名要能一键关掉
 *   ② 「只有立交桥需要这个功能，其他的地图不需要」
 *   ③ 「把地图左边的框去掉吧，反正只有立交桥你加了室内地名的图例，用这个就好」
 *      -> 顶栏那个勾选框已经撤掉，开关就在图例「地名」下面那一行「室内地名」。
 *
 * 立交桥 77 条地名里 63 条是商场店铺（IDEA / Goshan / OLI / Mantis…），叠在一起把地图糊住；
 * 剩下 14 条是户外（车库 A~D、发电站、破墙、坡道、货物集装箱区），这些要留着。
 * 按高度拆成两组（renderer/common/map-view.js 的 isUpperLabel），这一行只关室内那组。
 *
 * 这里对着 UI 真的点一遍，量六件事：
 *   1) 顶栏没有那个框了（别再长回来）
 *   2) 老存档（没有 labelUpper 键、地名关着）-> 室内地名跟着关，一条都不冒出来
 *   3) 打开「地名」-> 立交桥 77 条地名按室内/户外分好组（63 / 14），图例多出「室内地名 63」
 *   4) 取消勾选那一行 -> 63 条店名归零，14 条户外地名一条不少；状态落进 cfg.markerToggles.labelUpper
 *   5) 再勾回来 -> 63 条立刻回来
 *   6) 别的图（实验室/海关）没有这一行；实验室的室内地名跟着「地名」大类走
 *
 * 用法（runner 会自动起隔离实例并给 --port）：
 *   npm run verify -- --only=label-upper
 *   npx electron . --remote-debugging-port=9222  &&  node tools/verify-label-upper.js
 */
const path = require('path');

const { evaluate, waitFor, waitForTarget } = require('./lib/cdp');
const { createReport } = require('./lib/suite');

const arg = (n, d) => {
  const a = process.argv.find((x) => x.startsWith('--' + n));
  return a && a.includes('=') ? a.split('=')[1] : d;
};
const PORT = Number(arg('port', 9222));

const report = createReport('立交桥「室内地名」图例行（63 条店名一键关掉）');
const check = report.check;

/** 图上两组地名的数量 + 顶栏那个框还在不在 */
const STATE = `(() => {
  const els = [...document.querySelectorAll('#map-root .map-marker')];
  const sel = document.getElementById('map-select');
  return {
    map: sel && sel.selectedIndex >= 0 ? String(sel.options[sel.selectedIndex].textContent || '') : '',
    hasTopbarBox: !!document.getElementById('upper-label-toggle'),
    upper: els.filter((e) => e.getAttribute('data-group') === 'labelUpper').length,
    outer: els.filter((e) => e.getAttribute('data-group') === 'label').length,
  };
})()`;

/** 图例里「室内地名」那一行（画了就必须在图例里有） */
const LEGEND_ROW = `(() => {
  const box = document.querySelector('#legend-body input[data-group="labelUpper"]');
  if (!box) return null;
  const item = box.closest('.legend-item');
  const name = item && item.querySelector('.legend-name');
  const cnt = item && item.querySelector('.legend-count');
  const glyph = item && item.querySelector('.legend-glyph');
  return {
    checked: box.checked,
    name: name ? name.textContent.trim() : '',
    count: cnt ? cnt.textContent.trim() : '',
    glyph: glyph ? glyph.textContent.trim() : '',
  };
})()`;

/** 点图例里「室内地名」那一行的勾选框（真实 change -> 配置 -> 重绘） */
const CLICK_ROW = (on) => `(() => {
  const box = document.querySelector('#legend-body input[data-group="labelUpper"]');
  if (!box) return null;
  box.checked = ${on};
  box.dispatchEvent(new Event('change', { bubbles: true }));
  return box.checked;
})()`;

/** 点「地名」那个大类的组头勾选框（非立交桥的图上，室内那批也跟着它走） */
const CLICK_LABEL_HEAD = (on) => `(() => {
  const sec = [...document.querySelectorAll('#legend-body .legend-section')]
    .find((s) => s.querySelector('input[data-group="label"]'));
  if (!sec) return null;
  const box = sec.querySelector('.legend-group-box');
  if (!box) return null;
  box.checked = ${on};
  box.dispatchEvent(new Event('change', { bubbles: true }));
  return box.checked;
})()`;

async function main() {
  const mapTarget = await waitForTarget(PORT, (t) => t.url.endsWith('/map.html'), 30000);
  if (!mapTarget) throw new Error('没找到主窗口（用 --remote-debugging-port 启动了吗？）');
  const ws = mapTarget.webSocketDebuggerUrl;
  const ev = (expr) => evaluate(ws, expr);

  const cfg0 = await ev('window.api.getConfig()');
  const toggles0 = (cfg0 && cfg0.markerToggles) || {};

  try {
    const ready = await waitFor(() => ev("!!(window.__view && document.querySelector('#map-select') && document.querySelector('#map-select').options.length > 1)"), 40000, 400);
    check('渲染层初始化完成（地图下拉已填充 / __view 就位）', ready === true, String(ready));
    if (ready !== true) throw new Error('渲染层没就绪，后面的断言没法做');

    // ---------------------------------------------------------------- 1) 顶栏那个框已经撤掉
    await ev("window.api.selectMap({ key: 'interchange' })");
    const onMap0 = await waitFor(async () => {
      const s = await ev(STATE);
      return s && /立交桥/.test(s.map) ? s : null;
    }, 40000, 400);
    check('切到立交桥：顶栏「地图」左边那个框已经不在了',
      !!onMap0 && onMap0.hasTopbarBox === false,
      onMap0 ? `hasTopbarBox=${onMap0.hasTopbarBox}` : 'null');

    // ---------------------------------------------------------------- 2) 老存档兜底
    // 新装/老配置里没有 labelUpper 这个键（默认配置里「地名」是关的）：必须跟着「地名」一起关，
    // 否则升级后会突然冒出一屏店名 —— 升级前后看到的东西必须一模一样。
    const oldSave = await waitFor(async () => {
      const s = await ev(STATE);
      return s && s.upper === 0 && s.outer === 0 ? s : null;
    }, 10000, 300);
    check('老存档（没有 labelUpper 键、地名关着）-> 室内地名跟着关，一条都不冒出来',
      !!oldSave, oldSave ? `室内 ${oldSave.upper} / 户外 ${oldSave.outer}` : JSON.stringify(await ev(STATE)));
    const rowOff0 = await ev(LEGEND_ROW);
    check('这种情况下图例那一行是未勾选的（如实反映图上的状态）',
      !!rowOff0 && rowOff0.checked === false, rowOff0 ? String(rowOff0.checked) : 'null');

    // ---------------------------------------------------------------- 3) 打开地名：63 / 14
    await ev(CLICK_LABEL_HEAD(true));
    const onMap = await waitFor(async () => {
      const s = await ev(STATE);
      return s && s.upper === 63 && s.outer === 14 ? s : null;
    }, 15000, 300);
    check('打开「地名」-> 立交桥 77 条地名按室内/户外分好组（63 / 14）',
      !!onMap, onMap ? `室内 ${onMap.upper} / 户外 ${onMap.outer}` : JSON.stringify(await ev(STATE)));
    const row = await ev(LEGEND_ROW);
    check('图例「地名」下面多出「室内地名」一行，带 Aa 字形和 63 的计数',
      !!row && row.name === '室内地名' && row.count === '63' && row.glyph === 'Aa',
      row ? JSON.stringify(row) : '图例里找不到');
    check('那一行是勾上的（跟着「地名」一起打开）', !!row && row.checked === true, row ? String(row.checked) : 'null');

    // ---------------------------------------------------------------- 4) 取消勾选：店名归零，户外保留
    const off = await ev(CLICK_ROW(false));
    const offState = await waitFor(async () => {
      const s = await ev(STATE);
      return s && s.upper === 0 ? s : null;
    }, 8000, 200);
    check('取消勾选那一行 -> 63 条店名全没了，14 条户外地名一条不少',
      off === false && !!offState && offState.upper === 0 && offState.outer === 14,
      offState ? `室内 ${offState.upper} / 户外 ${offState.outer}` : JSON.stringify(await ev(STATE)));
    const persisted = await ev("window.api.getConfig().then((c) => (c.markerToggles || {}).labelUpper)");
    check('状态落进配置 markerToggles.labelUpper（重启 / 雷达都读这一份）',
      persisted === false, String(persisted));

    // ---------------------------------------------------------------- 5) 再勾回来
    const on = await ev(CLICK_ROW(true));
    const back = await waitFor(async () => {
      const s = await ev(STATE);
      return s && s.upper === 63 ? s : null;
    }, 8000, 200);
    check('再勾回来 -> 63 条店名立刻回来（开关双向都生效）',
      on === true && !!back, back ? `室内 ${back.upper} / 户外 ${back.outer}` : JSON.stringify(await ev(STATE)));

    // ---------------------------------------------------------------- 6) 别的图不要这一行
    // 实验室也有 12 条楼上房间名（红卡/会议室…），但用户明确说过只要立交桥这一个开关。
    // 那些地名照样跟着「地名」这个图例大类走，只是不单独给一行。
    await ev("window.api.selectMap({ key: 'the-lab' })");
    const onLab = await waitFor(async () => {
      const s = await ev(STATE);
      return s && /实验室/.test(s.map) && s.upper > 0 ? s : null;
    }, 40000, 400);
    check('切到实验室（也有室内地名）-> 图例里没有「室内地名」那一行',
      !!onLab && (await ev(LEGEND_ROW)) === null,
      onLab ? `室内 ${onLab.upper} / 户外 ${onLab.outer}，行=${JSON.stringify(await ev(LEGEND_ROW))}` : 'null');
    const labOff = await ev(CLICK_LABEL_HEAD(false));
    const labOffState = await waitFor(async () => {
      const s = await ev(STATE);
      return s && s.upper === 0 && s.outer === 0 ? s : null;
    }, 8000, 200);
    check('实验室：关掉「地名」大类 -> 室内那批也跟着关（不会剩下关不掉的字）',
      labOff === false && !!labOffState,
      labOffState ? `室内 ${labOffState.upper} / 户外 ${labOffState.outer}` : JSON.stringify(await ev(STATE)));
    await ev(CLICK_LABEL_HEAD(true));
    await waitFor(async () => {
      const s = await ev(STATE);
      return s && s.upper > 0 && s.outer > 0 ? s : null;
    }, 8000, 200);

    // ---------------------------------------------------------------- 7) 没有地名的图
    await ev("window.api.selectMap({ key: 'customs' })");
    const onCustoms = await waitFor(async () => {
      const s = await ev(STATE);
      return s && /海关/.test(s.map) ? s : null;
    }, 40000, 400);
    check('切到海关 -> 也没有「室内地名」那一行，顶栏更没有框',
      !!onCustoms && onCustoms.hasTopbarBox === false && (await ev(LEGEND_ROW)) === null,
      onCustoms ? `map=${onCustoms.map} 行=${JSON.stringify(await ev(LEGEND_ROW))}` : 'null');
  } finally {
    // 收尾：配置放回原样（隔离配置目录本来也会被 runner 删掉）
    try {
      await ev('window.api.setConfig({ markerToggles: ' + JSON.stringify(toggles0) + ' })');
    } catch {}
  }

  if (!report.finish()) process.exit(1);
}

main().catch((e) => {
  console.error('验收失败：', e && e.message ? e.message : e);
  process.exit(2);
});
