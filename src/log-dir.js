'use strict';

/**
 * 游戏日志目录的「认路」逻辑（纯函数，有单测）。
 *
 * 为什么要这一层（用户 2026-12-02 转来的反馈：「用户无法自动截图」，日志里是
 *   `log session: null (null) root=D:\1\STEAM\steamapps\common\Escape from Tarkov`
 *   `[自动截图] 自动截图：跳过（not-in-raid）inRaid=false`）：
 *
 * 用户在设置页选的是**游戏安装根目录**，而会话目录 `log_YYYY.MM.DD_H-mm-ss_<ver>`
 * 在它下面的 `Logs\` 里。目录存在、路径非空、界面上一句提示都没有 ——
 * 于是监听器永远读不到会话，`raidSeen` 永远是 false，自动截图一次都不会按，
 * 而界面上那个开关明明写着「开启」。
 *
 * 这里只做两件事：
 *   1. `looksLikeLogsRoot(names)`：这一层目录里到底有没有会话目录。
 *   2. `resolveLogsRoot(picked, io)`：选错了就往下一层试（Logs / build\Logs / Logs\Logs）。
 *
 * io 是注入的（`{ isDir, list }`），这样单测不用碰真实磁盘。
 */

const path = require('path');
const { SESSION_DIR_RE } = require('./constants');

/** 目录名列表里有没有一个游戏会话目录（log_2026.12.02_17-44-37_0.15.0.0 这种） */
function looksLikeLogsRoot(names) {
  const list = Array.isArray(names) ? names : [];
  return list.some((n) => SESSION_DIR_RE.test(String(n == null ? '' : n)));
}

/**
 * 用户选到哪一层都可能：自己就是 Logs、选了游戏根、选了 build、或者多套了一层。
 * 顺序按"命中概率"排，命中即返回。
 */
const SUBDIRS = ['', 'Logs', 'build/Logs', 'Logs/Logs'];

/**
 * 把用户选的目录解析成真正的日志根。
 * @param {string} picked 用户选的路径
 * @param {{isDir:(p:string)=>boolean, list:(p:string)=>string[]}} io
 * @returns {{dir:string, sub:string}|null} 找不到返回 null（调用方负责提示）
 */
function resolveLogsRoot(picked, io) {
  const p = String(picked == null ? '' : picked).trim();
  if (!p) return null;
  if (!io || typeof io.isDir !== 'function' || typeof io.list !== 'function') return null;
  for (const sub of SUBDIRS) {
    const dir = sub ? path.join(p, ...sub.split('/')) : p;
    let isDir = false;
    try { isDir = !!io.isDir(dir); } catch { isDir = false; }
    if (!isDir) continue;
    let names = [];
    try { names = io.list(dir) || []; } catch { continue; }
    if (looksLikeLogsRoot(names)) return { dir, sub };
  }
  return null;
}

/**
 * 官方（Battlestate 启动器）的日志位置。**这条之前整个漏掉了** ——
 * 自动探测只试了 Steam 各盘、注册表卸载路径、几个常见安装目录，
 * 而绝大多数正版客户端的日志其实在：
 *   %LOCALAPPDATA%\Temp\Battlestate Games\EscapeFromTarkov\Logs
 * 探测不到就只能让用户手选，手选又容易选到游戏根目录（见上面的 bug）。
 *
 * @param {object} env 环境变量表（注入，便于单测）
 * @returns {string[]} 去重后的候选路径，按优先级排列
 */
function officialLogsCandidates(env) {
  const e = env || {};
  const out = [];
  const localAppData = e.LOCALAPPDATA || e.LocalAppData || '';
  if (localAppData) {
    out.push(path.join(localAppData, 'Temp', 'Battlestate Games', 'EscapeFromTarkov', 'Logs'));
  }
  const tmp = e.TEMP || e.TMP || '';
  if (tmp) out.push(path.join(tmp, 'Battlestate Games', 'EscapeFromTarkov', 'Logs'));
  const profile = e.USERPROFILE || '';
  if (profile) {
    out.push(path.join(profile, 'AppData', 'Local', 'Temp',
      'Battlestate Games', 'EscapeFromTarkov', 'Logs'));
  }
  // 同一路径可能从 LOCALAPPDATA 和 TEMP 各拼一次（TEMP 通常就是 LocalAppData\Temp）
  const seen = new Set();
  return out.filter((p) => {
    const k = p.toLowerCase();
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

module.exports = { looksLikeLogsRoot, resolveLogsRoot, officialLogsCandidates, SUBDIRS };
