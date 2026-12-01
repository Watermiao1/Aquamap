#!/usr/bin/env node
'use strict';

/**
 * 用游戏日志判断某条任务线当前进度。
 *
 * 用法：
 *   node tools/quest-status.js 化学品
 *   node tools/quest-status.js 化学品 --all
 *   node tools/quest-status.js 化学品 --json
 *
 * 日志根目录默认自动找 H:\SteamLibrary...，也可以用 TAKOV_LOGS 指定。
 */
const fs = require('fs');
const path = require('path');
const { scanLogRoot, mergeQuestProgress } = require('../src/quest-events');

const REPO = path.join(__dirname, '..');
const DATA = path.join(REPO, 'data', 'quests-dump.json');
const MODE_LABEL = { regular: 'PVP', pve: 'PVE', pvps: 'PVPS', unknown: '未知模式' };

function findLogRoot() {
  if (process.env.TAKOV_LOGS) return process.env.TAKOV_LOGS;
  const candidates = [];
  for (const drive of ['C', 'D', 'E', 'F', 'G', 'H']) {
    candidates.push(`${drive}:\\SteamLibrary\\steamapps\\common\\Escape from Tarkov\\build\\Logs`);
    candidates.push(`${drive}:\\steam\\steamapps\\common\\Escape from Tarkov\\build\\Logs`);
  }
  return candidates.find((p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } }) || null;
}

function lineTasks(query) {
  const dump = JSON.parse(fs.readFileSync(DATA, 'utf8'));
  const q = String(query || '').toLowerCase();
  const tasks = (dump.tasks || []).filter((t) => String(t.name || '').toLowerCase().includes(q));
  return tasks.sort((a, b) => Number(a.stage || 0) - Number(b.stage || 0));
}

function stateOf(id, progress) {
  if (progress.done.has(id)) return 'done';
  if (progress.failed.has(id)) return 'failed';
  if (progress.checked.has(id)) return 'active';
  return 'unknown';
}

function main() {
  const args = process.argv.slice(2);
  const json = args.includes('--json');
  const all = args.includes('--all');
  const query = args.find((a) => !a.startsWith('--')) || '化学品';
  const tasks = lineTasks(query);
  if (!tasks.length) {
    console.error(`没找到名字包含「${query}」的任务`);
    process.exit(2);
  }
  const root = findLogRoot();
  if (!root) {
    console.error('没找到游戏 Logs 目录，请用 TAKOV_LOGS 指定');
    process.exit(2);
  }
  const scan = scanLogRoot(root, { maxSessions: all ? 10000 : 200 });
  const ids = new Set(tasks.map((t) => t.id));
  const result = { query, root, modes: {} };

  for (const [mode, events] of Object.entries(scan.modes)) {
    const hit = events.filter((e) => ids.has(e.questId));
    if (!hit.length) continue;
    const progress = mergeQuestProgress(events);
    const rows = tasks.map((t) => ({
      id: t.id,
      name: t.name,
      stage: t.stage,
      state: stateOf(t.id, progress),
      events: hit.filter((e) => e.questId === t.id)
        .sort((a, b) => (a.dt || 0) - (b.dt || 0))
        .map((e) => ({ dt: e.dt, status: e.status, session: e.session })),
    }));
    const allDone = rows.every((r) => r.state === 'done');
    const anyFailed = rows.some((r) => r.state === 'failed');
    result.modes[mode] = { complete: allDone, anyFailed, rows };
  }

  if (json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  console.log(`日志根：${root}`);
  if (!Object.keys(result.modes).length) {
    console.log(`没有在日志里找到「${query}」任务线的通知事件。`);
    return;
  }
  for (const [mode, m] of Object.entries(result.modes)) {
    console.log(`\n${MODE_LABEL[mode] || mode}`);
    for (const r of m.rows) {
      const label = r.state === 'done' ? '已完成'
        : r.state === 'failed' ? '失败'
          : r.state === 'active' ? '进行中'
            : '日志未记录';
      const last = r.events[r.events.length - 1];
      const when = last && last.dt ? ` · ${new Date(last.dt * 1000).toLocaleString('zh-CN')}` : '';
      console.log(`  ${r.name}  [${label}${when}]`);
      for (const e of r.events) {
        const t = e.dt ? new Date(e.dt * 1000).toLocaleString('zh-CN') : '-';
        console.log(`      ${t}  ${e.status}`);
      }
    }
    console.log(`  结论：${m.complete ? '任务线已完成' : m.anyFailed ? '任务线未完成（有失败环节）' : '任务线未完成'}`);
  }
}

main();
