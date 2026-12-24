'use strict';

/**
 * 应用主进程：
 *  - 窗口：主地图窗 + 圆形小地图悬浮窗
 *  - 服务：日志监听（自动识别地图）、截图监听（定位）
 *  - 状态中枢：把 map/floor/position/heading/trail 广播给所有窗口
 *  - 协议：app:// 提供本地数据（renderer 同源 fetch SVG/JSON）
 *  - 纯离线：无任何网络请求
 */
const { app, BrowserWindow, ipcMain, dialog, protocol, net, Menu, screen, shell, globalShortcut, nativeImage, Tray } = require('electron');
const { clipboard } = require('electron');
const path = require('path');

/* ---------------------------------------------------------------------------
 * 验收实例的「静默窗口」
 *
 * 用户原话（2026-11-12）："测试的时候别再弹出来了，别干扰我聚焦的窗口"。
 * UI 验收要起真的 Electron 实例（DOM / 布局 / isVisible() 都得是真的），
 * 但那些窗口不该在用户眼前冒出来、不该抢走他正在用的窗口的焦点。
 *
 * 做法：只在 TAKOV_VERIFY_QUIET=1（验收脚本注入，日常启动绝不会带）时生效——
 *   - 每个 BrowserWindow 一创建就 setFocusable(false) + skipTaskbar + 鼠标穿透；
 *   - 整窗 opacity=0（用户看不见，也不挡鼠标），但窗口仍是 visible 的，
 *     Chromium 照常布局/渲染，CDP 和 isVisible() 都不受影响；
 *   - 显式 focus() 调用也跳过。
 *
 * **试过又回滚**：把窗口挪出屏幕（坐标设成很大的负值）。Windows 会 clamp 坐标，
 * 结果 move 事件里反复纠偏形成事件洪流，渲染进程被节流，CDP Runtime.evaluate 直接 15s 超时。
 * 而且离屏窗口本来就会被 Chromium 当成"被遮挡"降频。透明但留在原位才稳。
 *
 * 雷达会按配置 setOpacity(0.9) 把透明度改回去，所以静默模式下加一个低频定时器压回 0。
 * --------------------------------------------------------------------------- */
const VERIFY_QUIET = process.env.TAKOV_VERIFY_QUIET === '1';
function quietWindow(win) {
  if (!win || win.isDestroyed()) return;
  try {
    win.setFocusable(false);
    win.setSkipTaskbar(true);
    win.setOpacity(0);
    win.setIgnoreMouseEvents(true);
  } catch {}
}
if (VERIFY_QUIET) {
  app.on('browser-window-created', (_e, win) => {
    quietWindow(win);
    for (const name of ['show', 'restore', 'ready-to-show']) win.on(name, () => quietWindow(win));
    const keep = setInterval(() => {
      if (win.isDestroyed()) { clearInterval(keep); return; }
      try { if (win.getOpacity() !== 0) win.setOpacity(0); } catch {}
    }, 500);
    if (keep.unref) keep.unref();
  });
}

const fs = require('fs');
const { execSync } = require('child_process');
const { pathToFileURL } = require('url');
const os = require('os');

// 2026-12-01：可选 uiohook 失败和配置迁移都会在模块初始化早期写日志。
// 函数虽已提升，后面的 let 队列仍在 TDZ；catch 再抛错会直接中止整个启动模块。
// 只前移日志状态，不改变 200ms 合并写盘和日志落点。
const LOG_FLUSH_MS = 200;
// app.log 行数上限（用户 2026-12-23 改）：超过 10000 行才砍到最近 5000 行；
// 5000~10000 之间不动，启动和运行中同一套规则。
const APP_LOG_TRIGGER_LINES = 10000;
const APP_LOG_KEEP_LINES = 5000;
let appLogLineCount = 0;
// 日志只有一个文件：`userData/app.log`，只追加、不滚动、不分割
// （用户 2026-12-10：「不要把日志分出来，就全部放在一个文件里面」）。
let miniLogTimer = null;
let appLogQueue = [];
let appLogTimer = null;
let appLogFlushing = false;

const mapsData = require('./src/maps-data');
const questsData = require('./src/quests-data');
const annotations = require('./src/annotations');
const { TRAY_ICON_PNG_B64 } = require('./src/tray-icon');
const { readJsonFile } = require('./src/json-file');
const { LogWatcher, sessionDirTime } = require('./src/log-watcher');
const { detectPrestige, STARTER_QUESTS } = require('./src/prestige');
const { groupShortName, matchPrestigeGroup } = require('./src/collect-groups');
const { buildHideoutUpgrades } = require('./src/hideout-upgrades');
const { sellNearAvg } = require('./src/price-near');
const { deleteSessionsBefore } = require('./src/log-cleanup');
const { fetchGoonReports, pickGoonAlert, GOON_MAP_KEYS } = require('./src/goon-tracker');
const { ScreenshotWatcher } = require('./src/screenshot-watcher');
const { AutoShotRunner, createKeyPressHelper, normalizeKeyCombo, keyDisplayName, comboKeys, clampIntervalSec, dryRunRequested } = require('./src/auto-shot');
const { createRaidAlerts, MIN_LEAD_SEC, MAX_LEAD_SEC } = require('./src/raid-alerts');
const { createWidthProbe, sliceOcrText, sliceIsSpecific, ocrLineCandidates, DEFAULT_W: OCR_DEFAULT_W } = require('./src/ocr-width-scan');
// 截取区域尺寸按屏幕物理高度等比缩放（1K 收窄、4K 放大）—— 见 src/ocr-metrics.js
const { ocrMetricsFor, OCR_REF_H } = require('./src/ocr-metrics');
const { createAutoShow } = require('./src/auto-show');
const { scanLogRoot, mergeQuestProgress } = require('./src/quest-events');
// 「赛季（战斗通行证）文件」剔除（用户 2026-12-09「赛季文件没用了，删除」）。
// 只在 mergedDump 拼装层过滤，不动 data/maps-dump.json（那份每天自动更新，改磁盘等于白改）。
const seasonDocs = require('./src/season-docs');
// 任务 id 别名（用户 2026-12-09「(PVP) 结尾的任务不识别」）：PVE / PVP 是两套 id，
// 任务库只有 PVP 那套，PVE 的事件要靠这张表折回去。见 src/quest-alias.js 顶部注释。
const { ALIAS_FILE: QUEST_ALIAS_FILE, aliasIndexOf, resolveQuestId } = require('./src/quest-alias');
const { QuestLogWatcher } = require('./src/quest-log-watcher');
const roomClientModule = require('./src/room-client');
// 手机投影：手机上不带明文房间号和口令，只带这个哈希（和桌面端进房用的是同一套推导）。
const { roomKey: roomKeyOf } = require('./src/room-key');
// 二维码。纯 JS、无原生依赖；万一打包漏了也不该让主进程起不来 ——
// 弹窗会退回"只显示网址 + 复制"模式，而不是整个应用挂掉。
let QRCode = null;
try { QRCode = require('qrcode'); } catch {}
// 自动更新（用户 2026-12-01）：检查/下载/校验 + 解压与替换计划。
// 两者都是纯逻辑（不依赖 Electron），便于单测；真正"换文件"的是 updater/ 里的 C# 程序。
const updateCheck = require('./src/update-check');
const updateApply = require('./src/update-apply');
const { RoomClient, probeServer, parseServer, randomPeerId } = roomClientModule;
// 在本机开房：把 server/server.js 直接 require 进主进程起监听（打包后没有 node/npm，
// 用户没法自己跑 `npm run room`，见 src/local-server.js 的说明）
const localServer = require('./src/local-server');
const { generateRoomCredentials, listenHost, inviteText, parseInviteText } = require('./src/room-invite');
const { MAPKEY_TO_SVG } = require('./src/constants');
const { clampToWorkArea, dragTarget, defaultPos, clampMiniSize, resizeAroundCenter } = require('./src/mini-geometry');
const { placePopup } = require('./src/popup-position');
const { unpackedPath } = require('./src/paths');
const { foldText } = require('./src/search-fold');
const { isKeyItem } = require('./src/econ-index');   // 建索引的活已经挪到 src/econ-worker.js
const {
  isMode, modeLabel, recipeMode, modeFromSessionToken, modeFromGatewayHost,
  DEFAULT_MODE, resolveModeSignals,
  questSlice, hideoutSlice, migrateLegacyProgress,
} = require('./src/game-mode');
// 注意：必须用 matchItems（返回 { items, phrase }），不是 findItemsByText（只返回数组）。
// 用错了 found.items 就是 undefined，查价会在 items.length 处直接抛错。
const { matchItems } = require('./src/item-match');
const { rankOcrItems } = require('./src/ocr-ranker');
const { buildQuestIndex, matchQuestLines, leftHalfBox, questListBox } = require('./src/quest-shot');
// 「通过截图识别截图目录」（用户 2026-12-17）：从 OCR 文本里抠出 ...\Escape from Tarkov\Screenshots
const { extractScreenshotDir } = require('./src/shot-path');
const { detectRows, traderListBox, traderStatusBox, statusFromBadge, statusOfClass, CLASS } = require('./src/quest-shot-rows');
const { migrateQuestFilters } = require('./src/quest-filters');
const { clockText } = require('./src/time-text');
const { normalizeAccelerator, acceleratorAdvice, OCR_HOTKEY_DEFAULT, AUTO_SHOT_HOTKEY_DEFAULT, FITNESS_MACRO_HOTKEY_DEFAULT, MINI_HOTKEY_DEFAULT, isMouseAccelerator, mouseAccelFromButton } = require('./src/hotkey');
const { FITNESS_MACRO_DELAYS, normalizeFitnessDelays, runFitnessMacro } = require('./src/fitness-macro');
const { taskNeedsFor, buildHideoutIndex, hideoutNeedsFor, summarizeNeeds, filterHideoutNeeds, filterTaskNeeds, filterHiddenObjectiveNeeds } = require('./src/ocr-needs');
const { buildStorylineIndex, storylineNeedsFor, filterCompletedStoryline, doneKeysOf } = require('./src/storyline-needs');
const { hideoutName } = require('./src/hideout-names');
const { buildUsageIndex, usageFor, groupByMap, mapNamesByKey, KEY_ACQUIRE_NOTES, KEY_ACQUIRE_SPOTS } = require('./src/key-usage');
const { buildKeySpawnResult, spawnsFor, groupSpawnsByMap } = require('./src/key-spawns');
// Chromium 子进程日志落点（解决根目录里一直冒 4~6 位数字文件名的问题，见模块头注释）
const { isolateChildCwd } = require('./src/child-log-dir');
// 日志目录「认路」：光判"路径存在"不够 —— 用户选到游戏根目录 / build 目录时，
// 会话目录在它下面一层，监听器读不到任何东西（用户 2026-12-02 报「无法自动截图」）。
const { looksLikeLogsRoot, resolveLogsRoot, officialLogsCandidates } = require('./src/log-dir');

// 全局鼠标滚轮钩子：用于"锁定（点击穿透）后，光标悬停在小地图上时滚轮仍能缩放"。
// 这是唯一能同时做到"点击穿透到游戏"+"滚轮缩放小地图"的手段 —— Electron 的
// setIgnoreMouseEvents 是全有或全无，穿透后滚轮也一并穿走，所以只能靠系统级钩子
// 在穿透状态下单独把滚轮转发给渲染层。加载失败就降级（不影响其它功能）。
let uiohook = null;
try { uiohook = require('uiohook-napi'); } catch (e) { miniLog && miniLog('鼠标滚轮钩子加载失败，锁定状态下无法滚轮缩放小地图：' + e.message); }

/** app.log 超过 10000 行才原地截断到最近 5000 行，不产生第二个文件（用户 2026-12-23） */
function trimAppLog(file) {
  try {
    if (!fs.existsSync(file)) return 0;
    const lines = fs.readFileSync(file, 'utf8').split('\n');
    if (lines.length && lines[lines.length - 1] === '') lines.pop();
    if (lines.length <= APP_LOG_TRIGGER_LINES) return lines.length;
    const keep = lines.slice(-APP_LOG_KEEP_LINES);
    fs.writeFileSync(file, keep.join('\n') + '\n');
    return keep.length;
  } catch { return null; }   // 读/写失败别当成"已截断"，保持原来的行数估计
}

// 固定 userData 目录。
//   1) TAKOV_USER_DATA 最高优先级 —— 给"一台机器同时开两个客户端"做联机测试用（平时不用管）：
//        set TAKOV_USER_DATA=%TEMP%\takov-alt && npm start
//   2) portable 版：**exe 旁边的 `tarkov-offline-map-temp`**。用户要求（2026-11-05）：
//      数据跟着 exe 走，换版本、拷到别的机器，配置和标注一起带走，不散在 AppData 里。
//   3) 开发环境（npm start）：源码根目录下的同名文件夹，跟生产同一个相对位置。
//   4) 目录不可写（exe 在 Program Files、只读盘）：退回 APPDATA，否则直接起不来。
const USER_DATA_FALLBACK = path.join(app.getPath('appData'), 'tarkov-offline-map');
const USER_DATA_DIR_NAME = 'Aquamap_data';
/** 真正不可再生的就这三份，迁目录时只搬它们（Cache 之类丢了无所谓） */
const USER_DATA_KEEP = ['settings.json', 'annotations.json', 'state.json'];

/**
 * exe 旁边那个数据目录的绝对路径。
 * portable 版**必须**认 PORTABLE_EXECUTABLE_DIR：electron-builder 的 portable 包会先把 app
 * 解到 %TEMP% 再启动，此时 process.execPath 指的是那份临时副本，拿它算目录等于每次启动
 * 都换一个地方存配置。兜底再判断一次"路径是不是落在系统临时目录里"，是就当不可用。
 * 开发环境（npm start）落在源码根目录下的同名文件夹 —— 用户要求开发时也放"下面"，
 * 这样开发和生产看到的是同一套相对位置，调试时改的配置不会被误当成正式配置。
 */
function exeSideUserDataDir() {
  const base = process.env.PORTABLE_EXECUTABLE_DIR
    || (app.isPackaged ? path.dirname(process.execPath) : __dirname);
  if (!base) return '';
  const norm = path.resolve(base).toLowerCase();
  if (norm.startsWith(path.resolve(os.tmpdir()).toLowerCase())) return ''; // 解包副本目录，不能用
  return path.join(base, USER_DATA_DIR_NAME);
}

/** 能建、能写才算可用：exe 放在 Program Files 或只读盘上时只能退回 APPDATA */
function usableUserDataDir(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.accessSync(dir, fs.constants.W_OK);
    return true;
  } catch { return false; }
}

/** 老用户第一次升级到 exe 旁目录：把 APPDATA 里的三份文件搬过来，别让人白勾一遍任务 */
function migrateUserData(from, to) {
  if (!from || !to || from === to) return;
  try {
    if (fs.existsSync(path.join(to, 'settings.json'))) return; // 已经有数据，绝不覆盖
    if (!fs.existsSync(from)) return;
    let n = 0;
    for (const f of USER_DATA_KEEP) {
      const src = path.join(from, f);
      if (!fs.existsSync(src)) continue;
      fs.copyFileSync(src, path.join(to, f));
      n++;
    }
    if (n) appLog(`[数据] 旧版数据已迁移：${n} 个文件从 ${from} 搬到 ${to}`);
  } catch (e) {
    appLog(`[数据] 迁移失败，设置需要重新配置：${e.message}`);
  }
}

const USER_DATA_DIR = process.env.TAKOV_USER_DATA || (() => {
  const side = exeSideUserDataDir();
  return side && usableUserDataDir(side) ? side : USER_DATA_FALLBACK;
})();
// 每次启动先在 app.log 里写一行破折号（用户 2026-12-21）：一眼就能看出哪些行属于同一次运行。
// 直接同步写盘，排在所有缓冲日志（appLogQueue）和旧日志合并之前，保证它是本次运行的第一行。
try {
  fs.mkdirSync(USER_DATA_DIR, { recursive: true });
  const startupLogFile = path.join(USER_DATA_DIR, 'app.log');
  // 先截断旧日志再写分隔线，保证分隔线留着、且它是本次运行的第一行
  appLogLineCount = trimAppLog(startupLogFile) ?? 0;
  fs.appendFileSync(startupLogFile, '————————————————————————————————————————\n');
  appLogLineCount++;
} catch {}
// 旧版本升级：数据目录 2026-11-15 从 `tarkov-offline-map-temp` 改名成 `Aquamap_data`。
// 用户要求（2026-11-15）：**只要同目录还有旧目录，就把它下面的一切搬到新目录** ——
// 老用户的配置 / 标注 / 任务进度一个都不能丢；全新用户则直接创建 `Aquamap_data`。
//
// **TAKOV_USER_DATA 指定时整段跳过**（2026-11-16 踩到）：那是验收脚本 / 手工测试用的
// 隔离目录，它同级往往正好是真正的数据目录 —— 跑一次就把用户的 tarkov-offline-map-temp
// 改名成了验证目录。迁移只该发生在「数据目录是从 exe 旁边推导出来」的场合。
try {
  if (process.env.TAKOV_USER_DATA) throw { skip: true };
  const legacyDir = path.join(path.dirname(USER_DATA_DIR), 'tarkov-offline-map-temp');
  if (legacyDir !== USER_DATA_DIR && fs.existsSync(legacyDir)) {
    if (!fs.existsSync(USER_DATA_DIR)) {
      // 新目录还不存在：直接整体改名（最快，也最不容易丢东西）
      fs.renameSync(legacyDir, USER_DATA_DIR);
      console.log('[数据] 旧数据目录已整体迁移:', legacyDir, '->', USER_DATA_DIR);
    } else {
      // 两边都在：settings.json 单独合并（新的可能只是默认值、任务进度是空的），
      // 其余文件"新目录没有才搬"，不覆盖用户在新版本里改过的东西。
      const newFile = path.join(USER_DATA_DIR, 'settings.json');
      const oldFile = path.join(legacyDir, 'settings.json');
      const countChecked = (q) => ['regular', 'pve', 'pvps']
        .reduce((s, m) => s + ((((q && q.byMode || {})[m] || {}).checked || []).length), 0);
      let merged = null;
      if (fs.existsSync(newFile) && fs.existsSync(oldFile)) {
        try {
          const nw = JSON.parse(fs.readFileSync(newFile, 'utf8'));
          const od = JSON.parse(fs.readFileSync(oldFile, 'utf8'));
          merged = { ...od, ...nw };   // 新配置的字段优先（版本可能更新）
          if (countChecked(nw.quests) === 0 && countChecked(od.quests) > 0) {
            merged.quests = od.quests;
            console.log('[数据] 任务进度从旧目录补回', countChecked(od.quests), '个勾选');
          }
          if (od.hideoutLevelsByMode && !Object.keys(nw.hideoutLevelsByMode || {}).length) {
            merged.hideoutLevelsByMode = od.hideoutLevelsByMode;
          }
        } catch (e) {
          console.error('[数据] 配置合并失败（保留新配置）:', (e && e.message) || e);
        }
      }
      for (const name of fs.readdirSync(legacyDir)) {
        if (name === 'settings.json') continue;
        const src = path.join(legacyDir, name);
        const dst = path.join(USER_DATA_DIR, name);
        if (fs.existsSync(dst)) continue;   // 新目录已有就不覆盖
        try { fs.renameSync(src, dst); } catch {}
      }
      if (merged) fs.writeFileSync(newFile, JSON.stringify(merged, null, 2));
      // 旧目录空了就删掉，别留一个误导人的空壳
      try { if (!fs.readdirSync(legacyDir).length) fs.rmdirSync(legacyDir); } catch {}
      console.log('[数据] 旧目录内容已并入 Aquamap_data');
    }
  }
} catch (e) {
  // TAKOV_USER_DATA 指定时是主动跳过（不是失败），别打误导人的日志
  if (e && e.skip) { /* 隔离目录：本来就不该迁移 */ }
  else {
    // 迁移失败（目录被占用 / 跨盘）不阻塞启动，继续用新目录
    console.error('[数据] 旧目录迁移失败，继续用新目录:', (e && e.message) || e);
  }
}

app.setPath('userData', USER_DATA_DIR);

// ---------------------------------------------------------------------------
// 主进程兜底：任何未捕获异常 / 未处理的 Promise 都**不许把进程带走**
//
// 为什么（2026-11-30 用户报"一开就闪退"）：那份 app.log 停在首帧之前，
// 之后一行都没有 —— 连 `[界面] 渲染进程结束` 都没打。这不是渲染进程崩，
// 是主进程被自己的异常结束了：
//   Node 从 15 起，未处理的 Promise 拒绝默认按 uncaughtException 处理 → 进程退出；
//   而打包后的程序没有控制台，错误直接蒸发，日志干净得像什么都没发生。
// 触发点最常见的就是 `win.loadURL(...)` 的返回值没人接（协议没注册好 / 文件读不到 /
// 导航被另一次加载打断），一 reject 就是"闪一下就没了"。
//
// 这里只**记录并继续**：主进程里绝大多数异常都是单点的（某个窗口/某次 IPC），
// 继续跑远好过整个程序消失。真正的错误信息会带 stack 落盘。
// ---------------------------------------------------------------------------
function crashLog(msg) {
  const file = path.join(USER_DATA_DIR, 'app.log');
  try {
    // 先把缓冲里的普通日志同步落盘：appLog 是 200ms 批量写的，不排空的话
    // 崩溃行会插到文件**前面**去（实测那份日志里 launch-failed 跑到第一行，看着像时间倒流）
    if (Array.isArray(appLogQueue) && appLogQueue.length) {
      const chunk = appLogQueue.join('');
      appLogQueue = [];
      fs.appendFileSync(file, chunk);
      appLogLineCount += chunk.split('\n').length - 1;
    }
  } catch {}
  try {
    fs.appendFileSync(file, `${logStamp()} ${msg}\n`);
    appLogLineCount++;
    if (appLogLineCount > APP_LOG_TRIGGER_LINES) {
      const n = trimAppLog(file);
      if (n != null) appLogLineCount = n;
    }
  } catch {}
}
process.on('uncaughtException', (e) => {
  crashLog(`[出错] 未捕获异常（已拦住，不退出）：${(e && e.stack) || e}`);
});
process.on('unhandledRejection', (e) => {
  crashLog(`[出错] 未处理的 Promise 拒绝（已拦住，不退出）：${(e && e.stack) || e}`);
});
process.on('exit', (code) => {
  crashLog(`[退出] 进程退出，退出码 ${code}`);
});

/**
 * 所有窗口的渲染进程崩溃都要留痕。
 * 原来只在主窗口挂了 render-process-gone —— 启动图 / 小地图 / 资料库 / 查价浮窗崩了
 * 完全看不见，用户只看到"窗口没出来"（2026-11-30 排查闪退时踩到）。
 */
app.on('web-contents-created', (_e, wc) => {
  try {
    wc.on('render-process-gone', (_ev, details) => {
      const code = details && details.exitCode;
      const hex = Number.isFinite(code) ? '0x' + (code >>> 0).toString(16).toUpperCase() : '?';
      let tag = '?';
      try { tag = (wc.getURL() || '').slice(-48) || '(空)'; } catch {}
      crashLog(`[界面] 渲染进程结束（${tag}）：${(details && details.reason) || '?'} exitCode=${code} (${hex})`);
    });
    wc.on('did-fail-load', (_ev, code, desc, url) => {
      crashLog(`[界面] did-fail-load ${code} ${desc} ${url}`);
    });
  } catch {}
});

/**
 * 构建标识：打包后 app.getAppPath() 指向 app.asar，它的 mtime 就是打包时间；
 * 源码运行时指向项目目录，用 main.js 的 mtime。
 * 用途只有一个：让 app.log 能对上是哪一次构建（版本号会被忘记升）。
 */
function buildStamp() {
  try {
    const p = app.getAppPath();
    const file = fs.statSync(p).isDirectory() ? path.join(p, 'main.js') : p;
    const d = fs.statSync(file).mtime;
    // **用本地时间**并标注：日志其它行是 ISO/UTC，而用户在资源管理器里看到的是本地时间，
    // 差 8 小时会让人以为"构建时间对不上"（这个函数存在的意义就是消歧义）。
    const p2 = (v) => String(v).padStart(2, '0');
    return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} `
      + `${p2(d.getHours())}:${p2(d.getMinutes())} 本地`;
  } catch { return '?'; }
}

/**
 * loadURL 必须有人接住 reject。
 * 这是上面那条兜底的主要来源：`win.loadURL()` 返回 Promise，没人 catch 的话
 * 一次失败就是整个进程消失（打包版连报错都看不到）。
 */
function safeLoad(win, url, tag) {
  try {
    const p = win.loadURL(url);
    if (p && typeof p.catch === 'function') {
      p.catch((e) => crashLog(`[load] ${tag} 加载失败：${(e && e.message) || e} ← ${url}`));
    }
  } catch (e) {
    crashLog(`[load] ${tag} 加载抛错：${(e && e.message) || e} ← ${url}`);
  }
}

// 沙箱兜底（用户 2026-11-25 实测：`--no-sandbox --disable-gpu-sandbox` 能解决黑屏）。
// **不默认关**：关掉沙箱后，透明窗口（小地图 / OCR 浮窗）在部分机器上会完全不渲染
// —— 黑屏是修好了，但小地图看不见了，等于拆东墙补西墙。
// 所以只在"崩过两次"后写标记，下次启动才关；同时透明窗口降级成不透明（见 shouldUseOpaqueWindows）。
// 手动加 `--no-sandbox` 启动也等效（调试用）。
const SANDBOX_FLAG = path.join(USER_DATA_DIR, 'no-sandbox.flag');
// 恢复阶段留痕（2026-12-01）：记录"自救试到哪一级、最后一次失败是什么"。
// 为什么要跨进程：`rendererCrashes` 这类模块级变量一重启就归零，于是重启后的进程
// 根本不知道"上一轮是不是已经关过沙箱了、关过之后还崩不崩"。没有这份记录，
// 就只能对用户说"打不开"；有了它，才能给出"卡在哪一级、下一步该怎么办"的横幅。
const RECOVERY_STATE_FILE = path.join(USER_DATA_DIR, 'recovery-state.json');
// 上次运行记下的"显卡指纹"（适配器 + 驱动版本）。用来判断"崩溃之后驱动/显卡变没变"。
const GPU_DRIVER_FILE = path.join(USER_DATA_DIR, 'gpu-driver.json');
// 兼容模式不是无期徒刑：标记超过这个时间自动失效，给用户"更新完驱动自己恢复"的机会。
// 原来只有 GPU 标记有 24h 过期，沙箱标记永不过期 —— 崩过两次的用户换驱动、换显卡设置、
// 甚至重装游戏，回来还是兼容模式，透明小地图永远没有（2026-11-30 修）。
const SANDBOX_FLAG_TTL_MS = 7 * 24 * 3600 * 1000;
let sandboxDisabled = false;
// sandboxFromCrash：**只有真崩过**（标记文件在且仍有效）才为 true。
// 手动加 --no-sandbox 调试时 sandboxDisabled 也为 true，但那是临时的，
// 不该据此改用户的界面（用户 2026-11-26：只有崩溃兜底才切方形）。
let sandboxFromCrash = false;

/** 上一次运行写下的显卡指纹（没有就返回空串，只靠时间过期兜底） */
function lastKnownGpuSig() {
  try {
    const j = JSON.parse(fs.readFileSync(GPU_DRIVER_FILE, 'utf8'));
    return j && j.sig ? String(j.sig) : '';
  } catch { return ''; }
}

// ---------------------------------------------------------------------------
// 恢复阶段台账（2026-12-01，用户："假如沙箱依旧报错，在打开软件后出现横幅"）
//
// 只做一件事：**把"自救走到哪一步、最后怎么失败的"记到磁盘上**，重启不丢。
// 它不改任何恢复策略（那是被搁置的 #2），只让"下一轮启动"知道上一轮发生了什么 ——
// 否则用户看到的就是一个安静的窗口，或者干脆打不开，而我们什么也说不出来。
//
// 四个字段：
//   stage      'cache' | 'sandbox' | 'software'   已经走到哪一级
//   reason     'launch-failed' | 'render-crash' | ...  最后一次失败的类型
//   failures   连续失败轮数（首帧成功即清零）
//   lastAt     最后一次写入时间
// ---------------------------------------------------------------------------
const RECOVERY_KEEP_MS = 24 * 3600 * 1000;   // 超过一天的台账视为陈旧，直接忽略

/** 读台账；没有/损坏/太旧都返回 null（别拿一份过期记录去吓用户） */
function readRecoveryState() {
  try {
    const j = JSON.parse(fs.readFileSync(RECOVERY_STATE_FILE, 'utf8'));
    if (!j || typeof j !== 'object') return null;
    const at = Date.parse(j.lastAt || '');
    if (Number.isFinite(at) && Date.now() - at > RECOVERY_KEEP_MS) return null;
    return j;
  } catch { return null; }
}

/** 合并写台账（多级恢复会连续写，不能把前面的 stage 冲掉） */
function noteRecoveryState(patch) {
  try {
    const cur = readRecoveryState() || {};
    const next = {
      ...cur,
      ...patch,
      failures: Number(patch && patch.failures) || (Number(cur.failures) || 0) + (patch && patch.bump ? 1 : 0),
      lastAt: new Date().toISOString(),
    };
    delete next.bump;
    fs.writeFileSync(RECOVERY_STATE_FILE, JSON.stringify(next));
    return next;
  } catch { return null; }
}

/** 首帧出来 / 正常退出：清掉台账（这次没病，下次故障重新计数） */
function clearRecoveryState() {
  try { fs.rmSync(RECOVERY_STATE_FILE, { force: true }); } catch {}
}

/**
 * 这次启动，沙箱到底还有没有毛病？—— 有就返回一份"给用户看的诊断"，没有返回 null。
 *
 * 判据（**只看已发生的事实，不猜**）：
 *   A. 沙箱开着还 launch-failed —— 进程创建被系统挡了，且我们没能进入兼容模式；
 *   B. 沙箱已关（兼容模式），但台账显示关掉之后**仍然失败过** —— 沙箱不是根因；
 *   C. 沙箱已关，但上一轮带 --no-sandbox 重启**根本没起来**（failures 有记录但本机没到首帧）。
 *
 * 第 C 种最隐蔽：上一轮写了 stage=sandbox 然后自己退出，新进程却没起来，
 * 用户看到的就是"点了没反应"，而日志里干净得很。
 *
 * @param {object} [now] 便于单测注入 { sandboxDisabled, sandboxFromCrash, launchedByRecovery }
 */
function sandboxTrouble(now) {
  const st = (now && now.state !== undefined) ? now.state : readRecoveryState();
  const disabled = now && now.sandboxDisabled !== undefined ? now.sandboxDisabled : sandboxDisabled;
  if (!st) return null;
  const reason = String(st.reason || '');
  const stage = String(st.stage || '');
  const failures = Number(st.failures) || 0;

  // 只有"确实失败过"才提示。新装、用户手动开兼容模式但一次没崩过，不该一启动就挂红条。
  if (!failures) return null;

  // A：沙箱还开着就 launch-failed → 系统不让创建渲染进程，"关沙箱"这条路还没走通
  if (reason === 'launch-failed' && !disabled) {
    return { code: 'launch-failed-sandbox-on', stage, reason, failures };
  }
  // B：沙箱**已经关了**还是没好 → 沙箱不是根因，方向要换（杀软/组策略/驱动）。
  //
  // 2026-12-01 修：这里原先拆成 B（stage !== 'sandbox'）+ C（stage === 'sandbox'）两条，
  // 想区分"关沙箱没试成功"和"试过了仍失败"。但 reason 的取值远不止 launch-failed /
  // render-crash —— relaunch-failed、crash-before-first-frame 都会带着各种 stage 进来，
  // 枚举 stage 就有洞（实测漏判：沙箱已关 + relaunch-failed + stage=cache → 返回 null，
  // 用户既没提示也没诊断入口）。而 stage 本身只是"最近一次自救走到哪"，不是判定依据。
  // 现在只问一个事实：**沙箱关了、程序还是没成功**。那就该让用户看见。
  if (disabled) {
    return { code: 'sandbox-off-still-fails', stage, reason, failures };
  }
  return null;
}

/**
 * 沙箱标记还该不该生效。
 *
 * 两个失效条件，缺一不可：
 *   1) 时间过期（7 天）：给"我更新完驱动了"一个出口；
 *   2) 显卡/驱动指纹变了：崩溃时记的 sig ≠ 上次运行的 sig，说明图形环境已经换过，
 *      该重新给沙箱一次机会（否则驱动更新等于白做 —— 这就是 GPU 标记当年踩的坑）。
 */
function sandboxFlagStillValid() {
  let st = null;
  try { st = fs.statSync(SANDBOX_FLAG); } catch { return false; }
  if (Date.now() - st.mtimeMs > SANDBOX_FLAG_TTL_MS) {
    try { fs.unlinkSync(SANDBOX_FLAG); } catch {}
    return false;
  }
  let recorded = '';
  try { recorded = String(JSON.parse(fs.readFileSync(SANDBOX_FLAG, 'utf8')).sig || ''); } catch {}
  const now = lastKnownGpuSig();
  if (recorded && now && recorded !== now) {
    try { fs.unlinkSync(SANDBOX_FLAG); } catch {}
    return false;
  }
  return true;
}

try { sandboxFromCrash = sandboxFlagStillValid(); sandboxDisabled = sandboxFromCrash; } catch {}
if (process.argv.includes('--no-sandbox')) sandboxDisabled = true;
if (process.argv.includes('--enable-sandbox') && !process.argv.includes('--no-sandbox')) {
  // 原生 --no-sandbox 在进程启动时已生效，JS 再说开启只是自欺欺人；冲突时以实际关闭为准。
  sandboxDisabled = false;
  sandboxFromCrash = false;
  // 显式退出兼容模式必须把标记也删掉，否则这次开着、下次启动又回来了（2026-11-30 修）
  try { fs.unlinkSync(SANDBOX_FLAG); } catch {}
}
// 调试用（用户 2026-11-26 要测兜底的界面效果）：模拟"上次真的崩过"。
// 快捷方式加 `--simulate-sandbox-crash` 就能看到完整效果：关沙箱 + 小地图切方形。
if (process.argv.includes('--simulate-sandbox-crash')) {
  sandboxDisabled = true;
  sandboxFromCrash = true;
}
if (sandboxDisabled) {
  app.commandLine.appendSwitch('no-sandbox');
  // **必须同时关 GPU 沙箱**（用户 2026-11-26 实测成功的组合）：
  //   --no-sandbox --disable-gpu-sandbox
  // （强制缩放参数已撤：它会改整个软件的 UI 缩放，用户明确反对）
  // 注意 --disable-gpu-sandbox 的作用是"让 GPU 进程**绕过沙箱**能启动"，
  // **不是禁用 GPU**。之前我理解反了，以为它会导致软件渲染 —— 恰恰相反：
  // 不加它，GPU 进程沙箱初始化失败 → GPU 起不来 → 才降级成 disabled_software。
  //
  // 手动 --no-sandbox 也一起加（2026-11-30 修）：原来只在 sandboxFromCrash 时加，
  // 于是"手动加 --no-sandbox 调试"和"真兜底"走的是两条不同的路径 —— 手动调的时候
  // GPU 沙箱还开着、GPU 照样起不来、照样黑屏，按注释去调试会得出完全错误的结论。
  app.commandLine.appendSwitch('disable-gpu-sandbox');
}

// 单实例锁（用户 2026-11-25）：黑屏时用户会反复点启动图标，第二个实例的快捷键
// 全部注册失败（F3/F4/F6/F7 都报"被其它程序占用"），两个进程还同时扫日志、建窗口，
// 越搞越乱。第二个实例直接退出，并把已有窗口顶到前台。
// 自己重启出来的子进程会被父进程的单实例锁挡一下：父进程正在退出、锁还没真正释放。
// 带 --relaunched-child 标记的，给它最多 6 秒重试（此时还没建任何窗口，同步等待无副作用）。
const RELAUNCHED_CHILD = process.argv.includes('--relaunched-child');
let gotLock = app.requestSingleInstanceLock();
if (!gotLock && RELAUNCHED_CHILD) {
  const deadline = Date.now() + 6000;
  while (!gotLock && Date.now() < deadline) {
    try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 120); } catch {}
    gotLock = app.requestSingleInstanceLock();
  }
  if (gotLock) crashLog('[relaunch] 子进程已抢到单实例锁，继续启动');
}
if (!gotLock) {
  app.quit();
  process.exit(0);
}
app.on('second-instance', () => {
  try {
    if (mainWin && !mainWin.isDestroyed()) {
      if (mainWin.isMinimized()) mainWin.restore();
      mainWin.show();
      mainWin.focus();
    }
  } catch {}
});

// GPU 崩溃兜底（用户 2026-11-25）：渲染进程在窗口获得焦点后 5 毫秒就崩（0x80000003
// STATUS_BREAKPOINT），三次启动全黑、reload 也救不回来 —— 典型的 GPU/驱动层崩溃。
// 连续崩两次会写下面这个标记并自动重启，下次启动切软件渲染；软件渲染还崩就不再重启（防死循环）。
const GPU_CRASH_FLAG = path.join(USER_DATA_DIR, 'gpu-crash.flag');
// GPU 进程**真的**崩过没有。只有它为 true 才允许关硬件加速 ——
// 渲染进程崩溃是沙箱问题，关 GPU 是误杀（用户 2026-11-26 的 RTX 3060 就是这么被废的）。
let gpuProcessCrashed = false;
// 异常退出标记：启动时写、正常退出时删。下次启动发现它还在 = 上次崩了/被杀，
// 说明 Chromium 的缓存和 Local State 可能写坏了一半 —— 直接清掉再重启一次。
// 这是"黑屏之后所有版本都用不了"（用户 2026-11-25）的根治手段：不用等它再崩两次。
const RUNNING_FLAG = path.join(USER_DATA_DIR, 'running.flag');
let crashedLastRun = false;
try {
  crashedLastRun = fs.existsSync(RUNNING_FLAG);
  fs.writeFileSync(RUNNING_FLAG, new Date().toISOString());
} catch {}
// 手动开关：命令行加 --software-render 也能直接切软件渲染（不用等崩两次）
const forceSoftware = process.argv.includes('--software-render');
let gpuSoftwareMode = forceSoftware;
try {
  if (fs.existsSync(GPU_CRASH_FLAG)) {
    // **标记不能永久生效**（用户 2026-11-25 的坑）：他更新完显卡驱动还是黑屏，
    // 因为标记还在、启动就禁用 GPU，驱动更新等于白做。
    // 超过 24 小时自动失效，给用户一个"更新完驱动自己恢复"的机会。
    let stale = false;
    try { stale = Date.now() - fs.statSync(GPU_CRASH_FLAG).mtimeMs > 24 * 3600 * 1000; } catch {}
    if (stale) { try { fs.unlinkSync(GPU_CRASH_FLAG); } catch {} }
    else gpuSoftwareMode = true;
  }
} catch {}
if (gpuSoftwareMode) {
  try {
    app.disableHardwareAcceleration();
    app.commandLine.appendSwitch('disable-gpu');
    // 不要加 --disable-gpu-compositing：它和 --disable-gpu 同时开会让合成器状态不一致，
    // 反而更容易让渲染进程 CHECK 失败（用户 2026-11-25 五个人黑屏，全是 0x80000003）。
  } catch {}
}

// ---------------------------------------------------------------------------
// 安全模式：上次**连首帧都没画出来**就死了
//
// 判据 = 上次异常退出（running.flag 还在）**且**主窗口从来没显示过（main-shown.flag 不存在）。
// 这种死法光清缓存治不好（用户 2026-11-30「一开就闪退」，app.log 停在首帧之前），
// 下一次直接退到最保守的图形配置：软件渲染 + 不透明窗口。
//
// 只影响这一次启动：正常退出会删掉 main-shown.flag，下次回到正常配置。
// 反复闪退的用户会一直落在安全模式里 —— 至少能打开，而不是每次都被同一堵墙挡住。
// ---------------------------------------------------------------------------
/** 关沙箱必须塞进 argv（见 relaunchApp 的说明） */
const SANDBOX_ARGV = ['--no-sandbox', '--disable-gpu-sandbox'];

const SHOWN_FLAG = path.join(USER_DATA_DIR, 'main-shown.flag');
let safeMode = false;
// **主动重启出来的子进程不算"崩过"**（RELAUNCHED_CHILD）：否则它会把上一次的退出
// 当成崩溃，清缓存再重启一轮 —— 靠"删 running.flag"来区分有竞态（spawn 后几百毫秒
// 子进程就读了），用命令行标记是确定的。
try {
  safeMode = crashedLastRun && !RELAUNCHED_CHILD && !fs.existsSync(SHOWN_FLAG) && !forceSoftware;
} catch {}
if (safeMode) {
  gpuSoftwareMode = true; // 安全模式也属于主动软件渲染，重启与诊断必须看到相同状态。
  // **连沙箱一起关**：launch-failed（渲染进程根本起不来）基本都是沙箱初始化失败，
  // 只关 GPU 治不好 —— 实测那台机器在软件渲染下照样 launch-failed（2026-11-30）。
  sandboxDisabled = true;
  try {
    app.commandLine.appendSwitch('no-sandbox');
    app.commandLine.appendSwitch('disable-gpu-sandbox');
    app.disableHardwareAcceleration();
    app.commandLine.appendSwitch('disable-gpu');
  } catch {}
}

// 强制硬件加速（用户 2026-12-23）：Optimus 双显卡笔记本上 Chromium 自动探测常选不到 GL
// 后端，静默降级成 (gl=none,angle=none) 的软件合成。显式钉死 Windows 的 ANGLE/D3D11 +
// 忽略驱动黑名单 + 请求高性能独显 + 放开 GPU 进程沙箱，尽量把硬件加速拉回来。
// 只在没主动进软件模式（崩溃兜底 / --software-render / 安全模式）时加；真起不来最坏
// 也是 GPU 进程崩，由下面逐级兜底自动退回软件渲染，不会把人钉死在黑屏。
if (!gpuSoftwareMode && process.platform === 'win32') {
  try {
    app.commandLine.appendSwitch('use-gl', 'angle');
    app.commandLine.appendSwitch('use-angle', 'd3d11');
    app.commandLine.appendSwitch('ignore-gpu-blocklist');
    app.commandLine.appendSwitch('force_high_performance_gpu');
    app.commandLine.appendSwitch('disable-gpu-sandbox');
  } catch {}
}

/**
 * 这一轮要不要"带 --no-sandbox 重启自己"。
 *
 * 为什么不能只 appendSwitch：用户 2026-11-30 的实测报告写得很清楚 ——
 * 同一份程序，裸双击 0.12 秒崩（launch-failed → 主进程 CHECK 0x80000003），
 * 命令行加 `--no-sandbox` 就正常打开；而程序自己 `--simulate-sandbox-crash`
 * （内部只 appendSwitch）照样崩。**Electron 33 上 appendSwitch 改不动渲染进程沙箱。**
 *
 * 所以只要"该关沙箱"（标记 / 安全模式 / 命令行）而 argv 里没有，就带参数重启一次。
 * 重启后的进程 argv 里有 --no-sandbox，这个判断为 false，不会循环。
 */
// **必须有次数上限**：如果带参数重启这条路本身走不通（比如被杀软拦了子进程），
// 每次启动都会"重启一下然后退出"，用户就彻底打不开软件了。所以只试一次：
// 试过之后写标记，下次启动不再重试，直接以 appendSwitch（尽力而为）+ 正常流程跑。
// 首帧画出来就删标记 —— 说明这次是真的好了。
const RELAUNCH_FLAG = path.join(USER_DATA_DIR, 'relaunch-attempt.flag');
let relaunchTried = false;
try { relaunchTried = fs.existsSync(RELAUNCH_FLAG); } catch {}
const relaunchForSandbox = sandboxDisabled && !process.argv.includes('--no-sandbox') && !relaunchTried;
if (relaunchForSandbox) {
  try { fs.writeFileSync(RELAUNCH_FLAG, new Date().toISOString()); } catch {}
}

// ---------------------------------------------------------------------------
// 透明窗口该不该降级（小地图 / 查价浮窗 / OCR 虚线框共用一套判断）
//
// 背景（2026-11-30 修）：原来三处各写各的，而且只看 `gpu_compositing === 'disabled_software'`。
// 问题有两个：
//   1) 关沙箱后透明窗口在部分机器上**完全不渲染**（本文件上面那段注释就写着这句话），
//      但判定条件里没有 sandboxDisabled —— 于是"只关沙箱、GPU 还正常"的机器永远不降级，
//      窗口活着、isVisible=true、一个像素都不画，用户看到的就是"小地图又没了"。
//   2) 判定是"建窗那一刻取一次"，GPU 中途掉线后已开着的窗口不会变，一直黑着。
// 现在收敛成一个函数 + 一个缓存，GPU 状态变化时刷新缓存（新窗口立刻用对，旧窗口见 refreshOpaqueWindows）。
// ---------------------------------------------------------------------------
const GPU_DEGRADED_FLAG = path.join(USER_DATA_DIR, 'gpu-degraded.flag');
let opaqueWindowsCache = null;
// GPU 进程没起来之前，getGPUFeatureStatus() 一律报 disabled_software；起来之后这个值
// 在头几秒还会来回抖（实测 2026-11-30：同一次启动里 13.6s 判 software、13.8s 又判正常）。
// 所以只在 getGPUInfo 回来那一刻判一次，之后用这个结果，不再反复问 Chromium。
let gpuInfoSettled = false;
let gpuSoftwareRender = false;
// ---- GPU 运行状态（用户 2026-12-21 三问确认：所有用户的设置页都显示只读状态 + 合成方式变化写日志；
// 静默降级只提示"重启可尝试恢复硬件加速"，不自动重启）----
let gpuImpl = '';
let gpuLastInfo = null;
let gpuStatusLastCheck = 0;
let gpuStatusChangedAt = 0;
let gpuStatusChangeNote = '';
let gpuStatusTimer = null;
let gpuMonitorLast = null;
let gpuMonitorPendingKind = '';
let gpuMonitorPending = 0;
const GPU_STATUS_INTERVAL_MS = 5000;
// 逃生开关：某些机器上透明窗口确实画不出来时，加这个参数启动（不透明 + 圆形窗口裁剪）
const miniOpaqueForced = process.argv.includes('--mini-opaque');

/**
 * 现在该不该用不透明窗口。
 *
 * 认这几件事：
 *   1) 兼容模式（关过沙箱）—— 用户实测过"透明窗口完全不渲染"；
 *   2) 命令行 `--mini-opaque` —— 手动逃生开关；
 *   3) 安全模式；
 *   4) **主动软件渲染 `gpuSoftwareMode`**（用户 2026-12-23：`--software-render` /
 *      gpu-crash.flag）—— 之前 `--software-render` 被启动器吞了没真正生效，参数透传修好后
 *      才暴露出：软件渲染下透明窗口合成不出画面，小地图直接不显示。不透明窗口 + setShape
 *      裁成圆形（圆外像素不存在）就能正常显示，四角不会露方块。
 *
 * 只有 Chromium **静默降级**（gpu_compositing=disabled_software 但没主动关 GPU）仍按透明
 * 处理 —— 实测那家伙透明窗口能正常画（tmp-263 验证截图），不必白白变方块。
 */
function shouldUseOpaqueWindows(force) {
  if (!force && opaqueWindowsCache !== null) return opaqueWindowsCache;
  opaqueWindowsCache = sandboxDisabled || miniOpaqueForced || safeMode || gpuSoftwareMode;
  return opaqueWindowsCache;
}

/**
 * GPU 信息拿到之后把结论记下来：打一行"浮窗模式"，并判断是不是"静默降级"。
 *
 * 判据用 auxAttributes.glImplementationParts 而不是 getGPUFeatureStatus：
 * 后者在启动阶段会抖，前者是"到底有没有 GL 实现"的硬事实
 * （没硬件加速时是 `(gl=none,angle=none)`，正常是 `(gl=egl-angle,angle=d3d11)`）。
 *
 * 注意：**浮窗透不透明跟这里无关**（见 shouldUseOpaqueWindows）。这个结论只用于诊断 ——
 * 实测软件合成下透明窗口照样正常显示，所以没必要因为它把浮窗降级成不透明。
 */
function settleGpuInfo(info) {
  gpuInfoSettled = true;
  const aux = (info && info.auxAttributes) || {};
  const impl = String(aux.glImplementationParts || '');
  // **合成方式只认 Chromium 的 gpu_compositing**（用户 2026-12-23 修正）：
  // getGPUInfo('basic') 的 glImplementationParts 在 Optimus 双显卡笔记本上**恒为**
  // (gl=none,angle=none)，连硬件加速已生效、comp=enabled 时都是如此 —— 拿它当
  // "没有 GL 的硬证据"会把硬件加速误判成"Chromium 静默降级"，而且钉死翻不回来。
  // 真正的合成状态以 gpu_compositing 为准（启动早期 ~1.5s 会自行从 disabled_software 变 enabled）。
  let statusSoftware = false;
  let comp = '';
  try { comp = String(app.getGPUFeatureStatus().gpu_compositing || ''); } catch {}
  statusSoftware = /software|disabled/i.test(comp);
  gpuSoftwareRender = statusSoftware;
  // basic 的 glImplementationParts 在 Optimus 上恒为 none，只当装饰串用；没有真实 GL 串时
  // 用合成状态推一个如实标签，别在设置页显示吓人的 (gl=none,angle=none)（用户 2026-12-23）。
  gpuImpl = impl && impl !== '(gl=none,angle=none)' ? impl : (statusSoftware ? '软件合成' : '硬件加速（D3D11/ANGLE）');
  gpuLastInfo = info || gpuLastInfo;
  gpuStatusLastCheck = Date.now();
  if (!gpuSoftwareMode) {
    gpuMonitorLast = gpuSoftwareRender ? 'software' : 'hardware';
    startGpuStatusMonitor();
  }
  const opaque = shouldUseOpaqueWindows(true);
  appLog(`[显卡] 浮窗模式：${opaque ? '不透明（兼容模式）' : '透明'}，渲染接口 ${gpuImpl || '未知'}`
    + `${opaque ? ' —— 圆形雷达靠窗口裁剪，边缘是硬边' : ''}`);
  // 首次定论后主动推一次给渲染层（用户 2026-12-23）：否则状态栏会一直卡在启动早期的
  // "检测中"，而检测中又被当成软件合成 → 拖拽时图标被隐藏。状态没"变化"就不会触发
  // setGpuMonitorTransition 的推送，所以这里必须显式推一次。
  if (typeof pushGpuStatus === 'function') pushGpuStatus();
}

/**
 * 重启自己（崩溃兜底用）。
 *
 * portable 包必须走 PORTABLE_EXECUTABLE_FILE：electron-builder 的 portable 包先把 app
 * 解到 %TEMP% 再启动，`process.execPath` 指的是那份**临时副本**。用副本重启的话，
 * 外层 stub 一退出就把临时目录删了，新进程还没起来文件就没了 —— 表现为"自动重启后白屏/直接没了"。
 * 台式机用户不一定用 portable，但笔记本用户十有八九是随手拷个 exe 跑的（2026-11-30 修）。
 */
function relaunchApp(opts = {}) {
  // 2026-12-01 根因复核：isolateChildCwd 已改 CWD，重放 argv 的相对 '.' 会去日志目录
  // 找应用；portable 又把所有参数丢掉。每级恢复必须保留已生效的沙箱/软件渲染状态。
  const extra = opts && opts.sandbox ? SANDBOX_ARGV : [];
  const flags = new Set([...extra, ...(sandboxDisabled ? SANDBOX_ARGV : []),
    ...((safeMode || gpuSoftwareMode) ? ['--software-render'] : []),
    ...(cacheCleared ? ['--recovery-cache-cleared'] : [])]);
  let exe = process.execPath;
  const portableExe = process.env.PORTABLE_EXECUTABLE_FILE;
  if (portableExe && fs.existsSync(portableExe)) exe = portableExe;
  const sourceArgs = process.argv.slice(app.isPackaged ? 1 : 2).filter((arg) =>
    arg !== '--relaunched-child' && !(flags.has('--no-sandbox') && arg === '--enable-sandbox'));
  const args = [...flags, '--relaunched-child', ...(!app.isPackaged ? [app.getAppPath()] : []),
    ...sourceArgs.filter((arg) => !flags.has(arg))];
  const cwd = app.isPackaged ? path.dirname(exe) : app.getAppPath();
  try { flushSettingsSync(); } catch {}
  try { fs.rmSync(RUNNING_FLAG, { force: true }); } catch {}
  try { app.releaseSingleInstanceLock(); } catch {}
  return new Promise((resolve) => {
    const failed = (e) => {
      // spawn 的 ENOENT/EACCES 是异步 error，try/catch 接不住。失败不能连父进程一起退。
      let locked = false;
      try { locked = app.requestSingleInstanceLock(); } catch {}
      crashLog('[relaunch] 拉起新进程失败：' + ((e && e.message) || e));
      if (!locked) {
        crashLog('[relaunch] 单实例锁已被其它实例取得，本进程退出，不继续写共享配置');
        app.exit(1);
        resolve(true); // 实际 exit 不返回；测试桩下也不得继续初始化共享状态。
        return;
      }
      try { fs.writeFileSync(RUNNING_FLAG, new Date().toISOString()); } catch {}
      // 台账：自救重启**没起来**。这一条最关键 —— 用户看到的是"点了没反应"，
      // 而日志里只有一行 spawn 失败；有了台账，下次启动才能弹横幅说明"上次自救失败"。
      noteRecoveryState({ reason: 'relaunch-failed', bump: true });
      resolve(false);
    };
    try {
      const child = require('child_process').spawn(exe, args, {
        cwd, detached: true, stdio: 'ignore', windowsHide: false,
      });
      child.once('error', failed);
      child.once('spawn', () => {
        child.unref();
        crashLog(`[relaunch] 已拉起新进程 pid=${child.pid} ${[...flags].join(' ') || '(无附加参数)'}`);
        resolve(true);
        try { reallyQuit = true; } catch {}
        app.exit(0); // 仅在 OS 确认 spawn 成功后退出；子进程页面是否健康由自己的标记检测。
      });
    } catch (e) { failed(e); }
  });
}

/**
 * 把**上次运行**留下的 Chromium 日志里跟沙箱有关的行摘进 app.log。
 *
 * 为什么必须"下次启动才做"：沙箱初始化失败会让主进程撞内部 CHECK（0x80000003）当场退出，
 * 那一轮根本没机会读日志；但 Chromium 自己是往 chromium-debug.log 写的，文件留得下来。
 * 没有这一步，我们永远只知道 `launch-failed exitCode=18`，不知道卡在 AppContainer 的哪一步。
 */
function dumpSandboxDiagFromLastRun() {
  try {
    const size = fs.statSync(CHROMIUM_LOG).size;
    if (!size) return;
    const start = Math.max(0, size - 256 * 1024);
    const len = size - start;
    const fd = fs.openSync(CHROMIUM_LOG, 'r');
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, start);
    fs.closeSync(fd);
    const hits = buf.toString('utf8').split(/\r?\n/)
      // 只留**真正的错误**：sandbox_bundle 那种是普通 console 消息（"run as node" 之类），
      // 一抓一大把，把真正的 ERROR/FATAL 全冲掉了
      .filter((l) => /(ERROR|FATAL):/.test(l)
        && /sandbox|appcontainer|gpu_process_host|Failed to launch|STATUS_BREAKPOINT|0x80000003/i.test(l)
        && !/sandbox_bundle/.test(l));
    // 上一次运行的归档摘要（方案 1）：用户只要把 diagnostics 最新那个目录发过来，
    // 这里就能看到"上次为什么黑屏"——不用让他去 ProgramData 里翻文件名是 PID 的文件。
    // **默认打印**（不只在 --sandbox-diag 下）：这行本身就是"证据在哪"的指路牌，
    // 一共就一行，没有日志膨胀问题；历史上正是因为默认不打印，证据永远找不到。
    try {
      const diagRoot = path.join(USER_DATA_DIR, 'diagnostics');
      const latest = fs.readdirSync(diagRoot, { withFileTypes: true })
        .filter((e) => e.isDirectory() && /^\d{8}-\d{6}(-\d+)?$/.test(e.name))
        .map((e) => e.name).sort().pop();
      if (latest) crashLog(`[诊断] 上次运行的证据归档：${path.join(diagRoot, latest)}（summary.txt 里是结论）`);
    } catch {}
    // 注意：下面这些"沙箱相关行"只在 --sandbox-diag 下发声（它要求 verbose 日志才有内容），
    // 不能因为这里没内容就提前 return 掉整个函数 —— 上面那行归档指路必须无条件执行。
    if (!hits.length) {
      crashLog('[sandbox-diag] 上次运行的 Chromium 日志里没有沙箱相关行'
        + '（想看细节请用 --sandbox-diag 启动一次）');
      return;
    }
    crashLog(`[sandbox-diag] 上次运行的沙箱相关日志（末尾 ${Math.min(hits.length, 12)} 条）：`);
    for (const l of hits.slice(-12)) crashLog('[sandbox-diag] ' + l.trim().slice(0, 400));
  } catch {}
}

/**
 * ACL 只读诊断（2026-12-01 复核）：不再默认同步查询或递归授予安装目录权限。
 * 旧推测没有受影响机器的 CHECK/ACL 证据，不能当成已证实根因。
 *
 * 历史假设（未证实，不能用于默认修权限）：
 *   新版 Chromium 的 GPU / 渲染子进程跑在 **AppContainer（LPAC）** 里，是白名单制 ——
 *   要读取**自己目录下的 exe 和 DLL**，目录 ACL 里必须有针对
 *   `S-1-15-2-2`（ALL RESTRICTED APPLICATION PACKAGES）的放行 ACE。
 *   装在 `Program Files` 下的程序天然带着这条（系统目录默认继承），
 *   但装在**用户目录**（下载目录、%LOCALAPPDATA%\Programs）里的，一旦继承链断了就没了 ——
 *   于是子进程连自己的 exe 都读不到，进程创建直接失败 → `launch-failed` → 主进程 CHECK 自杀（0x80000003）。
 *
 * 历史上曾用此解释"只有加 --no-sandbox 才能开"，但缺少现场证据：
 *   --no-sandbox 让子进程不再进 AppContainer，于是不需要这条权限 —— 治标不治本，还把沙箱拆了。
 * 是否需要补 ACE 必须由实际访问失败证据决定，launch-failed 本身不足以证明。
 *
 * 当前仅只读查询，不授予任何权限、不写 ACL 修复标记。
 */
// 旧 appcontainer-acl.flag 不再作判据：它未绑定安装路径、甚至失败时也会写入。

/**
 * 目录的 DACL 里有没有给 AppContainer 的放行 ACE。
 *
 * **不能用 icacls 的文本输出判断**：它打印的是本地化显示名（中文系统上是
 * 「APPLICATION PACKAGE AUTHORITY\所有受限制的应用程序包」），压根看不到 S-1-15-2-2。
 * SDDL 里的 SID 与语言无关，所以走 Get-Acl 的 Sddl。
 * 查不了只记诊断失败，绝不按"缺权限"处理或自动补权限。
 */
// ACL 诊断不再同步读取；只有显式 --sandbox-diag 才执行下方异步只读查询。

function ensureAppContainerAcl() {
  if (process.platform !== 'win32' || !process.argv.includes('--sandbox-diag')) return;
  const dir = path.dirname(app.getPath('exe'));
  try {
    require('child_process').execFile('powershell', [
      '-NoProfile', '-NonInteractive', '-Command',
      `(Get-Acl -LiteralPath '${String(dir).replace(/'/g, "''")}').Sddl`,
    ], { timeout: 8000, windowsHide: true, encoding: 'utf8' }, (e, out) => {
      if (e) {
        crashLog('[sandbox-diag] ACL 只读诊断失败：' + e.message);
        return;
      }
      crashLog(`[sandbox-diag] 安装目录 SDDL ${String(out).includes('S-1-15-2-2') ? '含' : '未见'}`
        + ' S-1-15-2-2（仅线索，不能据此认定 launch-failed 根因；未修改权限）：' + dir);
    });
  } catch (e) { crashLog('[sandbox-diag] ACL 只读诊断失败：' + ((e && e.message) || e)); }
}

/**
 * 写"关沙箱"标记（下次启动生效）。带上显卡指纹：驱动/显卡一换就自动失效。
 * 抽出来是因为有两个触发点：连崩两次、以及渲染进程 launch-failed。
 */
function writeSandboxFlag(reason) {
  try {
    fs.writeFileSync(SANDBOX_FLAG, JSON.stringify({
      at: new Date().toISOString(),
      sig: lastKnownGpuSig(),
      reason: reason || '',
    }));
  } catch {}
}

/**
 * 记下"这次是软件合成、而且不是我们主动关的 GPU" —— 让静默降级可观测 */
function noteGpuDegradedIfNeeded(info) {
  try {
    if (!gpuSoftwareRender) return;
    if (gpuSoftwareMode) return;                       // 我们自己关的，正常
    const devices = (info && info.gpuDevice) || [];
    const real = uniqueGpuDevices(devices);
    const vendors = [...new Set(real.map((d) => d.vendorId))]
      .map((v) => ({ 0x10de: 'NVIDIA', 0x1002: 'AMD', 0x8086: 'Intel' }[v] || ('0x' + v.toString(16))));
    const sig = real.map((d) => `${d.vendorId.toString(16)}:${d.deviceId.toString(16)}@${d.driverVersion}`).join('|');
    const body = {
      at: new Date().toISOString(),
      sig,
      vendors,
      sandboxDisabled,
      // GPU 进程"初始化失败"时不会触发 child-process-gone，所以这里必须自己记一笔：
      // 不然用户永远停在"关沙箱 + 软件渲染 + 透明窗口不画"，日志里却什么都看不出来。
    };
    try { fs.writeFileSync(GPU_DEGRADED_FLAG, JSON.stringify(body)); } catch {}
    appLog(`[显卡] 显卡合成不可用（${vendors.join('、') || '未知显卡'}），已自动改用软件渲染。`
      + ` 沙箱：${sandboxDisabled ? '已关闭' : '已开启'}；浮窗：${shouldUseOpaqueWindows() ? '不透明' : '透明'}（详情见 gpu-degraded.flag）`);
  } catch {}
}

/**
 * 按 vendor/device/driver 去重显卡列表（用户 2026-12-23）：
 * Chromium 在 Windows（尤其 Optimus 双显卡）上会把**同一块物理卡**按不同驱动实例
 * 重复上报多次（实测一块 NVIDIA 独显报了 4 条），直接数数组会得出"5 块显卡"的错觉。
 * 同一指纹若有一条 active=true，保留那条，这样激活数也准。
 */
function uniqueGpuDevices(devs) {
  const byKey = new Map();
  for (const d of (Array.isArray(devs) ? devs : [])) {
    if (!d || d.vendorId === 0x1414) continue; // 排除 Microsoft 基本显示适配器
    const key = `${d.vendorId}:${d.deviceId}@${d.driverVersion}`;
    const prev = byKey.get(key);
    if (!prev || (d.active && !prev.active)) byKey.set(key, d);
  }
  return [...byKey.values()];
}

function gpuCompositingNow() {
  try { return String(app.getGPUFeatureStatus().gpu_compositing || ''); } catch { return ''; }
}

function gpuStatusKind() {
  if (!gpuInfoSettled) return 'checking';
  if (gpuSoftwareMode) return 'forced';
  if (gpuSoftwareRender) return 'degraded';
  return 'hardware';
}

/** 设置页的只读快照（用户 2026-12-21）。只读：不改设置、不重启、不切渲染方式。 */
function gpuStatusState() {
  const kind = gpuStatusKind();
  return {
    kind,
    label: kind === 'checking' ? '检测中'
      : kind === 'forced' ? '软件渲染（兼容/安全模式）'
        : kind === 'degraded' ? '软件合成（Chromium 静默降级）'
          : '硬件加速',
    gl: gpuImpl,
    compositing: gpuCompositingNow(),
    checkedAt: gpuStatusLastCheck,
    changedAt: gpuStatusChangedAt,
    changeNote: gpuStatusChangeNote,
    recoverHint: kind === 'degraded',
  };
}

function pushGpuStatus() {
  const s = gpuStatusState();
  try {
    for (const w of BrowserWindow.getAllWindows()) {
      if (!w || w.isDestroyed()) continue;
      try { w.webContents.send('gpu:state', s); } catch {}
    }
  } catch {}
  return s;
}

/** 合成方式变化：写一行日志（用户 2026-12-21，所有用户的默认行为）；降级只提示，不自动重启。 */
function setGpuMonitorTransition(kind, note) {
  if (gpuMonitorLast === null) { gpuMonitorLast = kind; return; }
  if (gpuMonitorLast === kind) return;
  const prev = gpuMonitorLast;
  gpuMonitorLast = kind;
  gpuSoftwareRender = kind === 'software';
  gpuStatusChangedAt = Date.now();
  gpuStatusChangeNote = note || '';
  const cn = (k) => (k === 'software' ? '软件合成' : '硬件加速');
  appLog(`[显卡] 渲染方式变化：${cn(prev)} → ${cn(kind)}`
    + `${note ? `（${note}）` : ''}（合成状态 ${gpuCompositingNow() || '未知'}，渲染接口 ${gpuImpl || '未知'}）`);
  if (kind === 'software') noteGpuDegradedIfNeeded(gpuLastInfo || {});
  else { try { fs.unlinkSync(GPU_DEGRADED_FLAG); } catch {} }
  pushGpuStatus();
}

async function gpuStatusTick() {
  if (!gpuInfoSettled) return;
  gpuStatusLastCheck = Date.now();
  if (gpuSoftwareMode) return;
  // 定时检测**绝不调 getGPUInfo('complete')**（用户 2026-12-23「开软件一段时间后卡住」）：
  // complete 要枚举全部显卡/驱动/GL 扩展，实测空机 250ms+，软件渲染 + 忙时更久，
  // 每 30 秒跑一次就是周期性卡顿，卡完推送状态才显示渲染模式，看着像"检测渲染把软件卡死"。
  // 硬件/软件判定只认同步的 gpu_compositing（零阻塞）；GL 显示串由启动时 settleGpuInfo
  // 和手动点「刷新」各取一次 complete 就够了，定时无需重查。
  const comp = gpuCompositingNow();
  // 合成方式只认 gpu_compositing，不用 basic 的 gl=none 一票否决（见 settleGpuInfo 说明）
  let kind = '';
  if (comp === 'enabled' || comp === 'enabled_force') kind = 'hardware';
  else if (/software|disabled/i.test(comp)) kind = 'software';
  if (!kind) return;
  if (kind === gpuMonitorLast) { gpuMonitorPendingKind = ''; gpuMonitorPending = 0; return; }
  if (gpuMonitorPendingKind !== kind) { gpuMonitorPendingKind = kind; gpuMonitorPending = 1; return; }
  gpuMonitorPending += 1;
  if (gpuMonitorPending >= 2) {
    gpuMonitorPendingKind = '';
    gpuMonitorPending = 0;
    setGpuMonitorTransition(kind, '定时检测');
  }
}

function startGpuStatusMonitor() {
  if (gpuStatusTimer) return;
  const kick = setTimeout(() => {
    if (gpuStatusTimer) return;
    const timer = setInterval(() => { gpuStatusTick().catch(() => {}); }, GPU_STATUS_INTERVAL_MS);
    if (timer.unref) timer.unref();
    gpuStatusTimer = timer;
  }, 10000);
  if (kick.unref) kick.unref();
}

// ---------------------------------------------------------------------------
// 子进程日志落点（用户 2026-12-01："一直出现 4 个数字的文件"）
//
// Chromium 的 `--enable-logging=file` 只对**浏览器进程**认 `--log-file`；
// GPU/viz、utility 子进程拿不到路径，就退回"以 PID 为文件名"写进**当前工作目录**。
// 一次启动冒 6~7 个（多数 0 字节），全堆在软件根目录里。
//
// 更麻烦的是：`0x80000003` 那个黑屏是 GPU 进程的 CHECK 失败，它恰好写在这些
// PID 文件里 —— 也就是说 HANDOFF 里说的"靠 chromium-debug.log 定位 CHECK"，
// 其实一直采不到（那份文件里 viz/child 的行是 0 条）。
//
// 所以这里把 CWD 挪到 `%ProgramData%\AquaMap\chromium-child`：子进程继承 CWD，
// PID 文件落到固定位置、能翻；顺手把根目录已经堆下的历史残留清掉。
// **必须在建任何窗口之前**（GPU 进程是建窗时才 spawn 的）。
// 这时 appLog 还在 TDZ（它依赖 4200 行附近的队列变量），所以先缓冲，ready 后再吐进日志。
const childLogMsgs = [];
// 归档只做一次（自动重启会走两遍模块初始化，第二次别再复制一份空的）。
// **必须声明在 CHILD_LOG_SETUP 之前**（不只是函数定义之前）：beforeSweep 钩子就在
// isolateChildCwd(...) 调用时同步执行，`let` 写在调用之后会落进暂时性死区。
// 2026-12-15 用户日志仍是 "Cannot access 'diagArchived' before initialization"：
// 注释写了要挪、代码没挪，归档与旧日志合并一次都没成功过。
let diagArchived = false;
const CHILD_LOG_SETUP = isolateChildCwd({
  // 先把上次的 PID 日志归档，再让 isolateChildCwd 按 2 天规则清扫 ——
  // 否则"崩溃 → 隔天再开"的那份 Check failed 就在清扫里没了（2026-12-01 证据保全）。
  // 归档目录在 userData 下，此时 USER_DATA_DIR 已经算好了。
  // 注意：这里用的是"调用时"才执行的回调，函数声明会提升，archiveDiagOnce 定义在下方也没问题。
  beforeSweep: () => {
    // 两个步骤各自兜底：归档失败不能连累旧日志合并和清扫
    try { archiveDiagOnce(); } catch (e) { childLogMsgs.push('[Chromium] 归档钩子异常：' + ((e && e.message) || e)); }
    try { mergeLegacyLogs(); } catch {}
  },
  appRoot: __dirname,
  log: (m) => { childLogMsgs.push(m); },
});

/**
 * 上次运行证据归档（**方案 1**）。**必须在窗口创建之前**：
 * 此刻 app.log 里全是"上一次运行"的内容（本次只有刚跑完的初始化几行），
 * Chromium / PID 子进程日志也都还是上一次的。
 *
 * 只归档一次（自动重启会走两遍模块初始化，第二次别再复制一份空的）。
 *
 * 落点：`Aquamap_data\diagnostics\<YYYYMMDD-HHmmss>\`
 *   summary.txt      直接看这个，里面是 FATAL/CHECK 关键行 + 运行环境
 *   app.log          上次运行的完整运行日志
 *   chromium.log     浏览器进程的 Chromium 日志尾部
 *   child-<PID>.log  GPU/viz 等子进程日志（`Check failed` 的真出处）
 *
 * 默认保留最近 5 份（`--keep-diag=N` 可调），更早的删除；纯本地，不上传。
 */
function archiveDiagOnce() {
  if (diagArchived) return null;
  diagArchived = true;
  try {
    const diag = require('./src/diag-archive');
    let keepRuns = 5;
    const arg = process.argv.find((a) => a.startsWith('--keep-diag='));
    if (arg) keepRuns = Number(arg.split('=')[1]) || keepRuns;
    return diag.archiveRunEvidence({
      destRoot: path.join(USER_DATA_DIR, 'diagnostics'),
      appLog: path.join(USER_DATA_DIR, 'app.log'),
      chromiumLog: path.join(process.env.ProgramData || 'C:\\ProgramData', 'AquaMap', 'chromium-debug.log'),
      childDir: (() => { try { return require('./src/child-log-dir').pickChildLogDir(); } catch { return ''; } })(),
      keepRuns,
      env: diag.collectEnv({
        packaged: app.isPackaged,
        sandboxDisabled: (() => { try { return sandboxDisabled; } catch { return false; } })(),
        osRelease: () => os.release(),
        electronVersion: () => process.versions.electron || '',
        chromeVersion: () => process.versions.chrome || '',
      }),
      log: (m) => { childLogMsgs.push(m); },
    });
  } catch (e) {
    // 证据重要，但开不了软件更糟：归档失败只留痕
    childLogMsgs.push('[诊断] 归档异常（不影响启动）：' + ((e && e.message) || e));
    return null;
  }
}

/**
 * 把历史拆出来的日志并回 `app.log`（用户 2026-12-10：不许分割日志，只留一个文件）。
 *
 * 以前有两条额外的日志：`userData/mini.log` 和按天/按大小滚出来的 `userData/logs/app-*.log`、
 * `logs/mini-*.log`。现在全部并进 `app.log`（按修改时间从旧到新追加），然后把它们删掉，
 * `logs\` 目录也一并删除 —— 用户看到这个目录就问「谁让你分割日志的」。
 *
 * 只碰这三类文件名，别的文件一律不碰；并完再删，失败就留着下次再并。
 */
function mergeLegacyLogs() {
  try {
    const file = path.join(USER_DATA_DIR, 'app.log');
    const dir = path.join(USER_DATA_DIR, 'logs');
    const old = [];
    try {
      for (const name of fs.readdirSync(dir)) {
        if (!/^(app|mini)-.*\.log$/i.test(name)) continue;
        const p = path.join(dir, name);
        try { old.push({ p, t: fs.statSync(p).mtimeMs }); } catch {}
      }
    } catch {}
    try {
      const p = path.join(USER_DATA_DIR, 'mini.log');
      if (fs.existsSync(p)) old.push({ p, t: fs.statSync(p).mtimeMs });
    } catch {}
    old.sort((a, b) => a.t - b.t);
    if (old.length) {
      const parts = [];
      for (const { p } of old) {
        try {
          const text = fs.readFileSync(p, 'utf8');
          if (text.trim()) parts.push(text.endsWith('\n') ? text : text + '\n');
        } catch {}
      }
      if (parts.length) fs.appendFileSync(file, parts.join(''));
      for (const { p } of old) { try { fs.rmSync(p, { force: true }); } catch {} }
      childLogMsgs.push('[日志] 已把 ' + old.length + ' 个旧日志文件并入 app.log 并删除');
    }
    try { fs.rmdirSync(dir); } catch {}
  } catch {}
}

// Chromium 内部日志落盘（用户 2026-11-25 五个人黑屏 0x80000003）：这个错误码是 Chromium
// 自己的 CHECK() 断言失败，只有它自己的日志能说清是哪个 CHECK。
// **路径必须是纯英文**：Chromium 写日志不认非 ASCII 路径 —— 实测放中文目录（G:\地图\…）下
// 文件压根不生成；而用户的数据目录常在 D:\淼\ 这种中文路径下，等于白开。
// ProgramData 是英文且可写（OCR 缓存也在这儿）。
const CHROMIUM_LOG = path.join(process.env.ProgramData || 'C:\\ProgramData', 'AquaMap', 'chromium-debug.log');
try {
  const logDir = path.dirname(CHROMIUM_LOG);
  try { fs.mkdirSync(logDir, { recursive: true }); } catch {}
  app.commandLine.appendSwitch('enable-logging', 'file');
  app.commandLine.appendSwitch('log-file', CHROMIUM_LOG);
  // 沙箱诊断：`--sandbox-diag` 打开 Chromium 的 verbose，把"沙箱为什么起不来"写进同一个文件。
  // 默认不开 —— 日志会大一个数量级，只在排查沙箱问题时用一次。
  if (process.argv.includes('--sandbox-diag')) {
    app.commandLine.appendSwitch('v', '1');
    app.commandLine.appendSwitch('vmodule', '*sandbox*=3');
  }
} catch {}

if (!process.env.TAKOV_USER_DATA) migrateUserData(USER_DATA_FALLBACK, USER_DATA_DIR);

const APP_TITLE = '淼图-AquaMap';
const REPO_ROOT = __dirname;
// 打包后（electron-builder）外部可执行文件放在 resources/ 根目录（通过 extraResources），
// 运行时用 process.resourcesPath 定位；开发环境用 __dirname。app.isPackaged 判断是否已打包。
const RES_DIR = app.isPackaged ? process.resourcesPath : __dirname;
const DATA_DIR = path.join(REPO_ROOT, 'data');
const SETTINGS_FILE = path.join(app.getPath('userData'), 'settings.json');
const ANNOTATIONS_FILE = path.join(app.getPath('userData'), 'annotations.json');
// OCR 子进程专属的临时目录。见 cleanOcrTmpLeftovers() 上面那段说明 ——
// 关键是**别再用系统的 %TEMP%**，这样里面的一切都是我们自己的，清起来不会误伤别人。
const OCR_TMP_DIR = path.join(app.getPath('userData'), 'ocr-tmp');
// 任务截图临时目录也放纯 ASCII 路径：Paddle 子进程的 stdin 在中文用户名下可能把
// C:\Users\张默涵\... 解成乱码，导致 Image.open 失败。放 ProgramData 后旧 helper 也能读。
const QUEST_SHOT_TMP_ROOT = (() => {
  const programData = process.env.ProgramData || 'C:\\ProgramData';
  const candidate = path.join(programData, 'AquaMap', 'quest-shot');
  return /^[\x00-\x7F]+$/.test(candidate) ? candidate : 'C:\\AquaMapCache\\quest-shot';
})();
let annoSaveTimer = null;

// ---------------------------------------------------------------------------
// OCR 查价（F3）：截取鼠标上方一块小区域 → PaddleOCR 识别文字 →
// 用识别结果匹配 economy-dump 物品 → 在置顶浮窗里显示跳蚤价 + 商人价。
//
// 只用 PaddleOCR。原先还有一条「Windows 自带 OCR（ocr-helper.exe）」的 fallback，
// 已经整条删掉 —— 它会把「惩罚者」认成「危、讠刂者」，识别错了比识别不出来更糟：
// 玩家照着错字去搜反而更费时间，而且没有角标时根本分不清是引擎差还是自己看错。
// ---------------------------------------------------------------------------
let ocrPriceWin = null;        // 置顶浮窗
let ocrPricePayload = null;    // 浮窗"最新一份内容"（did-finish-load 时补发，见 showOcrPriceWin）
let ocrBoxWin = null;          // OCR 检测范围虚线框（跟随鼠标/检测区域显示）
// 最近一次查价的锚点（光标 + 所在显示器工作区）：浮窗高度要按内容自适应，
// 高度一变就得按新尺寸重新夹位置，否则放大后会掉出屏幕下沿。
let ocrAnchor = null;
// 浮窗「卡片命中矩形」：透明窗口整块矩形会吃掉鼠标，导致浮窗下方/卡片外的区域点不到
// （用户 2026-12-17「ocr 窗口会导致它下方一块区域按不了」）。照雷达的成熟套路做：
// 渲染层每次 render 把卡片 + 计数面板的矩形（CSS px，相对窗口左上）报上来，
// 主进程 60ms 轮询系统光标，命中矩形才恢复交互、否则整窗穿透。
// 命中矩形为 null（渲染层还没回报）时按"整块可交互"处理，别让刚弹出的浮窗按钮点不到。
let ocrHitRect = null;
let ocrHitTimer = null;
let ocrIgnoreMouse = false;
let econByText = null;         // 文本索引：小写文本 -> [物品, ...]（items ∪ keys，OCR 靠它认钥匙）
let econById = null;           // id -> 物品（钥匙页查获取方式用）
let econKeyIds = null;         // 钥匙 id 集合（权威判据，"这是不是钥匙"先看它）
let econTraders = null;        // 商人 id -> {name, slug}
let econLoaded = false;        // economy-dump 是否已加载
let econLoading = false;       // 后台（worker）正在建索引
let econRetryAt = 0;           // worker 连续失败时的退避时间（别每次查价都重开一个）
let econHash = null;           // 当前索引对应的文件内容哈希（内容没变就不重建，见 warmEconIndex）
let econFetchedAt = null;      // economy-dump 的 fetchedAt（查价浮窗上那行小时间用它）

// ---------------------------------------------------------------------------
// OCR 截取区域一律用**物理像素**，不是 DIP（用户 2026-11-14："目前截图和 ocr 识别
// 都是针对于我电脑 2k150% 缩放，不同分辨率和缩放下都应该自适应"）。
//
// 为什么不能用 DIP：游戏画面由游戏自己按物理像素渲染，Windows 的显示缩放只改变
// "DIP ↔ 物理像素"的换算比例，**不改变游戏里文字的实际像素大小**。旧写法把区域
// 定义成 300x30 DIP，于是同一段物品名：
//     100% 缩放 → 只截到 300x30 物理像素（长名字被切、字上下被切）
//     150% 缩放 → 450x45 物理像素（用户实测调好的基准）
//     200% 缩放 → 600x60 物理像素（把价格/旁边物品读进来，永远收敛不到 1 个）
// 三种缩放下识别率完全不同，这就是"只对我这台机器有效"的根因。
//
// 现在区域按物理像素固定，任何缩放下截到的是同一块真实画面；只有画虚线框时
// 才用 screenToDipPoint() 换算回 DIP（窗口坐标）。下面的数值等于"150% 缩放下的
// 300x30 DIP"，即用户这台机器上验证过的基准，换成别的缩放时体验不变。
// 查价浮窗与鼠标的间距是纯视觉量，用 DIP（不随缩放变），别拿物理像素的 OCR_GAP 顶。
const OCR_POPUP_GAP = 20;
// PaddleOCR 常驻识别服务（唯一引擎）。
// 两种形态：
//   1) PADDLE_OCR_EXE：PyInstaller 打包的独立 exe（自带 Python + paddleocr，优先用，发给别人零依赖）
//   2) PADDLE_OCR_SCRIPT：源码 .py，需要本机有 Python + paddleocr（开发者本机用）
// 打包后 exe 放在 resources/ 根目录（extraResources），用 RES_DIR 定位；
// 源码脚本只存在于开发环境（打包后不可能有 Python 环境 + .py 文件），所以仍用 REPO_ROOT。
// onedir 形态优先（2026-11-15 起）：目录里直接摆依赖，启动零解包 —— onefile 每次要把 880MB
// 解到临时目录，主进程能卡 117 秒（用户 app.log 里的 [lag]）。旧的单文件 exe 仍兼容（老安装包/开发机）。
const PADDLE_OCR_ONEDIR = path.join(RES_DIR, 'paddle_ocr', process.platform === 'win32' ? 'paddle_ocr.exe' : 'paddle_ocr');
const PADDLE_OCR_EXE = path.join(RES_DIR, 'paddle_ocr.exe');
/** 实际要 spawn 的可执行文件：onedir 优先，其次旧的 onefile，都没有返回空串 */
function paddleOcrBin() {
  try { if (fs.existsSync(PADDLE_OCR_ONEDIR)) return PADDLE_OCR_ONEDIR; } catch {}
  try { if (fs.existsSync(PADDLE_OCR_EXE)) return PADDLE_OCR_EXE; } catch {}
  return '';
}
const PADDLE_OCR_SCRIPT = path.join(REPO_ROOT, 'ocr-helper', 'paddle_ocr.py');
// 模型缓存不能落在用户目录：中文用户名会让 Paddle 的 C++ Config 打不开模型 JSON。
// 这里统一改到 %ProgramData%\AquaMap\paddlex（纯 ASCII），详见 src/paddle-cache.js。
const { pickPaddleCacheDir, seedPaddleModels } = require('./src/paddle-cache');

/**
 * 内置模型目录（21MB：det 4.8M + rec 17M）。
 *
 * 打包版在 `resources/paddle_ocr/models`（package.json 的 extraResources），
 * 源码模式在 `ocr-helper/models`。
 *
 * 为什么要内置（用户 2026-11-21 反馈「OCR 识物一直在加载」）：助手自己不会带模型，
 * 缓存里没有就去 `paddle-model-ecology.bj.bcebos.com` 下载。那个下载在没有外网 /
 * 被防火墙拦 / 被杀软插一脚的机器上会**卡住**——不是报错，是干等，于是 60 秒超时、
 * 报一句笼统的「模型加载超时/失败」、2 分钟后重来，永远 ready 不了。
 * 现在先从包里把模型铺进缓存，正常情况下一次网络请求都不会发生。
 */
const PADDLE_OCR_MODELS = app.isPackaged
  ? path.join(RES_DIR, 'paddle_ocr_models')
  : path.join(REPO_ROOT, 'ocr-helper', 'models');

// ---- PaddleOCR 常驻服务管理 ----
// 策略：启动时探测 Python 解释器 + paddleocr，可用就 spawn 常驻进程（模型只加载一次），
// 之后每次识别走 stdin/stdout，毫秒级出结果。不可用就**明确报错**，不再降级到别的引擎。
let paddleProc = null;       // 常驻 Python 进程
let paddleReady = false;     // 模型是否加载完（"ready" 已打印）
let paddleInitTried = false; // 是否已尝试初始化（避免每次都重复探测）
let paddleInitPromise = null;
let paddleQueue = [];        // 排队等模型加载完的识别请求 {resolve}
// 初始化失败后允许重试的时间点。原来是一次失败就整场都不再试（paddleInitTried 一置就不回头），
// 于是"探测恰好赶上一次超时"会让整场游戏都用不了 OCR。现在隔 2 分钟自动重试一次。
const PADDLE_RETRY_MS = 2 * 60 * 1000;

// 常驻进程**不自动退出**（用户要求「别让 ocr 自动关闭」）。
// 以前的"空闲 10 分钟就退掉"删了：OCR 冷启动要重新解包 880MB + 加载模型，十几秒起步，
// 比一直占着 200~500MB 更让人烦。现在它只在 app 退出（before-quit）或自己崩溃时结束。
let paddleRetryAt = 0;

/** 异步探测可用的 Python 解释器（优先 D:\PYTHON，其次 PATH 里的 python）。
 *  注意：用异步 exec，绝不能 execSync —— import paddleocr 很重，同步会卡死主进程 UI。 */
function findPython() {
  const { exec } = require('child_process');
  const candidates = [
    'D:\\PYTHON\\python.exe',
    'C:\\Python312\\python.exe',
    'C:\\Python311\\python.exe',
    'python',
  ];
  const tryOne = (c) => new Promise((resolve) => {
    exec(`"${c}" --version`, { timeout: 5000, windowsHide: true }, (err, stdout) => {
      if (!err && /Python 3\.(8|9|10|11|12|13)/.test(stdout || '')) resolve(c);
      else resolve(null);
    });
  });
  return (async () => {
    for (const c of candidates) {
      const hit = await tryOne(c);
      if (hit) return hit;
    }
    return null;
  })();
}

/** 异步检测某解释器是否装了 paddleocr（能否 import）。
 *
 *  ⚠ 这里踩过坑：实测 `import paddleocr, paddle` 冷启动就要 9 秒多（杀软扫描/机械盘能到 20 秒+），
 *  原来只给 15 秒超时，一超时就判"没装 paddleocr"→ 整场都没有 OCR 可用。
 *  所以：超时给 90 秒；**超时不算"没装"**，只是"慢"，交给后面 spawn + 等 ready 去验证。 */
function pythonHasPaddle(py) {
  const { exec } = require('child_process');
  return new Promise((resolve) => {
    exec(`"${py}" -c "import paddleocr, paddle"`, { timeout: 90000, windowsHide: true }, (err) => {
      if (!err) return resolve(true);
      // killed/signal = 被超时杀掉，说明不了有没有装，继续尝试启动（spawn 那步有 60 秒等 ready）
      if (err.killed || err.signal) {
        appLog('[查价] OCR 检测超时（可能只是启动慢），继续尝试启动识别服务');
        return resolve(true);
      }
      resolve(false);
    });
  });
}

/**
 * 递归算目录大小（只用于日志里报"清掉了多少 MB"）。
 * 出错就返回已算到的部分 —— 统计失败不能影响清理本身。
 *
 * **必须是异步的**（2026-11-11 改）：以前这里是 `readdirSync` + `statSync`，
 * 一个 880MB 的 `_MEIxxxxx` 里有九千多个文件，两个残留目录就是一万八千次同步 stat。
 * 实测（用户机器 16:08 那次启动）：`[卡顿] 主进程事件循环卡了 1839ms` 正好压在
 * "OCR 解包残留：清掉 2 个（1759 MB）"这一行上 —— 删文件本身早就是 `fs.promises.rm` 了，
 * 卡的是**删之前这次统计**。为了在日志里多写一个 MB 数，把整个窗口冻将近两秒，不值。
 * 现在按目录批量读、逐条 await，事件循环随时能回去处理点击。
 */
async function dirSizeBytes(dir) {
  let total = 0;
  try {
    const ents = await fs.promises.readdir(dir, { withFileTypes: true });
    for (const ent of ents) {
      const p = path.join(dir, ent.name);
      try {
        if (ent.isDirectory()) total += await dirSizeBytes(p);
        else total += (await fs.promises.stat(p)).size;
      } catch {}
    }
  } catch {}
  return total;
}

/**
 * 清理 OCR 解包残留。
 *
 * paddle_ocr.exe 是 PyInstaller **onefile** 打的包：每次运行都把自己解到临时目录的
 * `_MEIxxxxx`（约 880MB，里面是 libpaddle.pyd / mklml.dll 这些），正常退出时
 * bootloader 自己会删；但进程被强杀、崩溃、或者我们回收空闲进程时 kill 掉，目录就留下了。
 * 实测一天能堆到 20GB+。
 *
 * 两条原则：
 *   1. **只清自己的目录**。系统 %TEMP% 是所有程序共用的，按 `_MEI` 前缀去删会误伤别人 ——
 *      Umi-OCR 之类的工具同样是 PyInstaller + paddle，长得一模一样，认不出来就别动。
 *      所以给 OCR 子进程单独指一个 TMP（OCR_TMP_DIR），里面的东西必然是我们的。
 *   2. **正在用的不动**。2 分钟内还在写的目录可能是另一个实例刚解包的，跳过。
 */
async function cleanOcrTmpLeftovers() {
  try {
    if (!fs.existsSync(OCR_TMP_DIR)) return;
    const now = Date.now();
    let count = 0, bytes = 0;
    for (const ent of fs.readdirSync(OCR_TMP_DIR, { withFileTypes: true })) {
      if (!ent.isDirectory() || !ent.name.startsWith('_MEI')) continue;
      const p = path.join(OCR_TMP_DIR, ent.name);
      try {
        if (now - fs.statSync(p).mtimeMs < 2 * 60 * 1000) continue; // 可能正在用
        const size = await dirSizeBytes(p);
        // 异步删：一次 880MB / 9000 个文件，同步删会把主进程卡住几秒（窗口假死）
        await fs.promises.rm(p, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
        count++; bytes += size;
      } catch { /* 被占用就下次再说，绝不强行删 */ }
    }
    if (count) appLog(`[查价] 已清理 OCR 解包残留：${count} 个（${(bytes / 1048576).toFixed(0)} MB）`);
  } catch {}
}

/**
 * 停掉常驻 PaddleOCR（用户 2026-11-26：识物开关必须**立即**生效，
 * 不能等下次重启 —— 关了还在后台占约 300MB 内存，那开关等于没用）。
 */
function stopPaddleOcr() {
  try {
    if (paddleProc) { try { paddleProc.kill(); } catch {} paddleProc = null; }
    paddleReady = false;
    paddleInitPromise = null;   // 清掉 promise，允许再次开启时重新启动
    appLog('[查价] 识物已关闭，识别服务已停止');
  } catch (e) { appLog('[查价] 停止识别服务失败：' + ((e && e.message) || e)); }
}

/** 启动常驻 PaddleOCR 进程并等待模型加载完 */
function initPaddleOcr() {
  // 识物关掉了就不启动（用户 2026-11-26 功能开关）：
  // 省约 300MB 内存。
  // 放在这里而不是各个调用点，是为了让「启动预启 / F3 查价 / 就绪等待」全部自动被拦。
  if (settings && settings.ocrEnabled === false) {
    return Promise.reject(new Error('识物已关闭（设置 → 功能开关 → 识物）'));
  }
  if (paddleInitPromise) return paddleInitPromise;
  paddleInitPromise = (async () => {
    try {
      const { spawn } = require('child_process');

      // 决定用哪个后端：打包 exe > 系统 Python + 源码脚本 > 无
      let cmd = null, args = null, label = '';
      const bin = paddleOcrBin();
      if (bin) {
        cmd = bin; args = []; label = bin === PADDLE_OCR_ONEDIR ? '打包 exe（onedir）' : '打包 exe（onefile）';
      } else {
        const py = await findPython();
        if (py && (await pythonHasPaddle(py))) {
          cmd = py; args = [PADDLE_OCR_SCRIPT]; label = '系统 Python';
        } else if (py) {
          appLog('[查价] OCR 不可用：Python 缺少 paddleocr，请安装或使用打包版'); return false;
        } else {
          appLog('[查价] OCR 不可用：未找到 Python 3.8 或更高版本，请安装或使用打包版'); return false;
        }
      }

      // 模型缓存必须是纯 ASCII、且不能落在 C:\Users\<用户名> 下：
      // Paddle Inference 的 C++ Config 打不开非 ASCII 路径，中文用户名会直接报
      // `json.exception.parse_error.101 ... empty input`。
      const paddleCacheDir = pickPaddleCacheDir();
      if (!paddleCacheDir) {
        appLog('[查价] OCR 不可用：无法创建模型缓存目录（%ProgramData%\\AquaMap\\paddlex）');
        return false;
      }
      // 给子进程单独指一个 TMP：PyInstaller onefile 会解到 TMP 下的 _MEIxxxxx，
      // 这样解包残留全落在我们自己的目录里，清的时候绝不会碰到别人的临时文件。
      try { fs.mkdirSync(OCR_TMP_DIR, { recursive: true }); } catch {}
      // 先把内置模型铺进缓存，再启动 —— 否则没有缓存的机器会去下载模型（见 PADDLE_OCR_MODELS 注释）
      seedPaddleModels(paddleCacheDir, PADDLE_OCR_MODELS, { log: appLog });
      const childEnv = {
        ...process.env,
        PADDLE_PDX_CACHE_HOME: paddleCacheDir,
        // 关掉「先探测模型站点连通性」那一步：它本身是一次网络请求，
        // 在没外网的机器上会卡住（就是用户报的「一直在加载」）。
        // 模型已经内置，本来也不需要下载。
        PADDLE_PDX_DISABLE_MODEL_SOURCE_CHECK: 'True',
        TMP: OCR_TMP_DIR, TEMP: OCR_TMP_DIR, TMPDIR: OCR_TMP_DIR,
      };
      const proc = spawn(cmd, args, {
        windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env: childEnv,
      });
      proc.on('error', () => { paddleReady = false; });
      // 进程退出（崩溃 / 用户 quit）：把初始化状态一起清掉，
      // 否则 initPaddleOcr 会拿着已 resolve 的旧 promise 直接返回，永远拉不起来。
      proc.on('exit', () => {
        paddleProc = null;
        paddleReady = false;
        paddleInitPromise = null;
        // 被 kill 掉的话 bootloader 来不及删自己解出来的目录（一次 880MB），
        // 等它退干净再扫一遍我们的临时目录。
        setTimeout(cleanOcrTmpLeftovers, 3000);
      });
      // 等 "ready"（模型加载完成）/ 模型加载失败 / 进程退出 / 超时 —— 四个出口都要有。
      // 以前只等 ready：助手打印 `MODEL_LOAD_FAIL: ...` 后退出，这边照样白等满 60 秒，
      // 用户看到的就是「OCR 一直在加载」；而且真正的原因（模型没下全、DLL 没起来、
      // 解包不完整）被那句笼统的超时提示吞掉了，日志里一点线索都没有（用户 2026-11-21 报的）。
      const tail = [];   // 最近几段 stderr，失败时写进日志
      let settled = false;
      const tailText = () => tail.join('').slice(-600).replace(/\s+/g, ' ').trim();
      const wait = await new Promise((resolve) => {
        const done = (v) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(v);
        };
        const timer = setTimeout(() => done({ ok: false, why: '60 秒内没等到 ready' }), 60000);
        proc.stderr.on('data', (chunk) => {
          const s = String(chunk);
          if (settled) return;   // 就绪后继续排空管道（免得子进程写满缓冲卡住），但不再处理
          tail.push(s);
          if (tail.length > 20) tail.shift();
          if (s.includes('ready')) done({ ok: true });
          else if (s.includes('MODEL_LOAD_FAIL')) {
            const m = s.match(/MODEL_LOAD_FAIL:?\s*([^\n]*)/);
            done({ ok: false, why: '模型加载失败' + (m && m[1] ? '：' + m[1].trim() : '') });
          }
        });
        proc.on('error', (e) => done({ ok: false, why: '进程启动失败：' + ((e && e.message) || e) }));
        proc.on('exit', (code) => done({ ok: false, why: `进程提前退出（code=${code}）` }));
      });
      if (!wait.ok) {
        const detail = tailText();
        appLog(`[查价] OCR 不可用：模型加载超时或失败（${wait.why}${detail ? '；' + detail.slice(0, 300) : ''}），2 分钟后自动重试`);
        try { proc.kill(); } catch {}
        return false;
      }
      paddleProc = proc;
      paddleReady = true;
      appLog('[查价] OCR 识别服务已就绪（CPU，' + label + '，缓存 ' + paddleCacheDir + '）');
      return true;
    } catch (e) {
      appLog('[查价] OCR 初始化出错：' + (e && e.message));
      return false;
    } finally {
      paddleInitTried = true;
      // 失败就放开重试：清掉缓存的 promise，并定一个 2 分钟后的重试时间点
      if (!paddleReady) {
        paddleInitPromise = null;
        paddleRetryAt = Date.now() + PADDLE_RETRY_MS;
      }
    }
  })();
  return paddleInitPromise;
}

/**
 * 常驻 PaddleOCR 的响应结束哨兵 —— 与 ocr-helper/paddle_ocr.py 的 END_MARK 一致，
 * 解析逻辑见 src/ocr-protocol.js（那里有这次故障的完整说明）。
 */
const { parsePaddleResponse, parseOcrDetailResponse, ocrDetailText, hasEndMark } = require('./src/ocr-protocol');

/**
 * 通过常驻 PaddleOCR 进程识别，返回 Promise<string|null>（失败返回 null 触发 fallback）。
 * cmd 就是协议里的一行：截屏是 "x y w h"，文件是 `f "路径" x y w h`。
 * 返回值是**完整多行文本**（行间用 \n）；调用方要单行自己取第一行（查价就是这么做的）。
 */
function paddleRequestNow(cmd, timeoutMs = 6000, parser = parsePaddleResponse) {
  return new Promise((resolve) => {
    try {
      const p = paddleProc;
      if (!p || !paddleReady) { resolve(null); return; }
      // 上一次响应如果留了尾巴（旧版 exe 没有哨兵时会），不清掉就会串到这一次的结果里
      try { while (p.stdout.read() !== null) { /* 丢弃残留 */ } } catch {}
      let out = '';
      let done = false;
      let idle = null;
      const cleanup = () => {
        clearTimeout(timer);
        if (idle) clearTimeout(idle);
        p.stdout.off('data', onData);
        p.off('close', onClose);
      };
      const finish = () => {
        if (done) return;
        done = true;
        cleanup();
        resolve(parser(out));
      };
      const onData = (c) => {
        out += c.toString();
        if (hasEndMark(out)) { finish(); return; }
        // 兜底：万一跑的是没有哨兵的旧 exe，收到数据后静默 600ms 就当这一条发完了。
        // （新 exe 走不到这里 —— 哨兵和正文在同一次 write 里，会立刻 finish。）
        if (idle) clearTimeout(idle);
        idle = setTimeout(finish, 600);
      };
      const onClose = () => {
        if (done) return;
        done = true;
        cleanup();
        resolve(null);
      };
      const timer = setTimeout(onClose, timeoutMs);
      p.stdout.on('data', onData);
      p.once('close', onClose);
      p.stdin.write(`${cmd}\n`);
    } catch { resolve(null); }
  });
}

/**
 * 所有 OCR 请求排成一条队：PaddleOCR 是单进程 + stdin/stdout 管道，两个请求
 * 同时挂在管道上会互相吃掉响应（连按两次 F3 最容易撞上）。原来靠开头的
 * stdout.read() 丢残留只是事后补救，抢在中间注册的 onData 照样串包。
 * 排队才根治 —— 每条请求独占管道，直到收到自己的结束哨兵。
 * 任务截图识别期间仍由 questShotBusy 直接挡住查价：几十张图的队列会把 F3 饿死，
 * 给用户一句提示比让他干等好。
 */
let paddleChain = Promise.resolve();
function paddleRequestParsed(cmd, timeoutMs, parser) {
  const run = () => paddleRequestNow(cmd, timeoutMs, parser);
  const p = paddleChain.then(run, run);
  paddleChain = p.then(() => {}, () => {});
  return p;
}

function paddleRequest(cmd, timeoutMs = 6000) {
  return paddleRequestParsed(cmd, timeoutMs, parsePaddleResponse);
}

/** 截屏识别 */
function runPaddleOcr(x, y, w, h) {
  return paddleRequest(`${x} ${y} ${w} ${h}`);
}

/** F3 查价：优先取带位置/置信度的结构化结果；旧版助手会自动退回 runOcr。 */
function runPaddleOcrDetail(x, y, w, h) {
  return paddleRequestParsed(`d ${x} ${y} ${w} ${h}`, 6000, parseOcrDetailResponse);
}

/** 识别图片文件（可只识别其中一块，只给「截图添任务」用）。大图慢得多，超时给 60 秒 */
function runPaddleOcrFile(file, box) {
  const q = box ? `f "${file}" ${box.x} ${box.y} ${box.w} ${box.h}` : `f "${file}"`;
  return paddleRequest(q, 60000);
}

// ---------------------------------------------------------------------------
// 透明浮窗的"用完就销毁"
// ---------------------------------------------------------------------------
// 查价卡和虚线框都是独立 BrowserWindow，**每个隐藏窗口仍是一个独立渲染进程**
// （实测空窗口常驻 60~120MB）。塔科夫本身吃内存，没理由为"过一会儿可能又按 F3"
// 白养两个空窗口。所以：隐藏后闲置 60 秒就销毁，下次显示重新创建。
// 重建代价很小（本地 html + preload，一两百毫秒），而且一定发生在按 F3 之后、
// OCR 出结果之前（识别本身十几秒），用户感知不到。
const OVERLAY_IDLE_MS = 60 * 1000;
let ocrPriceIdleTimer = null;
let ocrBoxIdleTimer = null;

/** 显示前取消销毁（否则刚创建就被上一轮的定时器干掉） */
function cancelOverlayIdle() {
  if (ocrPriceIdleTimer) { clearTimeout(ocrPriceIdleTimer); ocrPriceIdleTimer = null; }
  if (ocrBoxIdleTimer) { clearTimeout(ocrBoxIdleTimer); ocrBoxIdleTimer = null; }
}

/** 隐藏后开始计时：到点还在隐藏状态就销毁，释放整个渲染进程 */
function scheduleOverlayIdle() {
  cancelOverlayIdle();
  ocrPriceIdleTimer = setTimeout(() => {
    ocrPriceIdleTimer = null;
    if (ocrPriceWin && !ocrPriceWin.isDestroyed() && !ocrPriceWin.isVisible()) {
      try { ocrPriceWin.destroy(); } catch {}
      ocrPriceWin = null;
    }
  }, OVERLAY_IDLE_MS);
  ocrBoxIdleTimer = setTimeout(() => {
    ocrBoxIdleTimer = null;
    if (ocrBoxWin && !ocrBoxWin.isDestroyed() && !ocrBoxWin.isVisible()) {
      try { ocrBoxWin.destroy(); } catch {}
      ocrBoxWin = null;
    }
  }, OVERLAY_IDLE_MS);
  // 定时器不阻止进程退出（否则关窗后 app 还会多挂一分钟）
  if (ocrPriceIdleTimer.unref) ocrPriceIdleTimer.unref();
  if (ocrBoxIdleTimer.unref) ocrBoxIdleTimer.unref();
}

/** 隐藏 OCR 浮窗（鼠标按下时调用） */
/**
 * 浮窗鼠标穿透轮询（用户 2026-12-17「ocr 窗口会导致它下方一块区域按不了」）：
 * 透明 BrowserWindow 的整块矩形都会接收鼠标，卡片外那一圈透明区（以及窗口比内容高的部分）
 * 会把点击吞掉，下面的游戏/地图就点不动。这里按系统光标位置切换：
 *   光标在卡片/计数面板命中矩形内 -> 可交互（按钮/右键关闭都要点得到）；
 *   否则 -> setIgnoreMouseEvents(true) 整窗穿透，点击落到下面的窗口。
 * Windows 上 forward:true 不向渲染层转发真实 mousemove（见雷达那段注释），所以必须主进程轮询。
 */
function startOcrHitWatch() {
  if (ocrHitTimer) return;
  ocrHitTimer = setInterval(() => {
    if (!ocrPriceWin || ocrPriceWin.isDestroyed() || !ocrPriceWin.isVisible()) { stopOcrHitWatch(); return; }
    try {
      const b = ocrPriceWin.getBounds();
      const c = screen.getCursorScreenPoint();
      let inside = true; // 没有命中矩形时按整窗可交互，保证刚弹出时按钮点得到
      if (ocrHitRect) {
        const z = ocrPopupZoom();
        const rel = { x: (c.x - b.x) / z, y: (c.y - b.y) / z };
        inside = rel.x >= ocrHitRect.x && rel.x <= ocrHitRect.x + ocrHitRect.w
          && rel.y >= ocrHitRect.y && rel.y <= ocrHitRect.y + ocrHitRect.h;
      }
      const wantIgnore = !inside;
      if (wantIgnore !== ocrIgnoreMouse) {
        ocrPriceWin.setIgnoreMouseEvents(wantIgnore, { forward: true });
        ocrIgnoreMouse = wantIgnore;
      }
    } catch {}
  }, 60);
}
function stopOcrHitWatch() {
  if (ocrHitTimer) { clearInterval(ocrHitTimer); ocrHitTimer = null; }
  ocrHitRect = null;
  if (ocrIgnoreMouse && ocrPriceWin && !ocrPriceWin.isDestroyed()) {
    try { ocrPriceWin.setIgnoreMouseEvents(false); } catch {}
  }
  ocrIgnoreMouse = false;
}

function hideOcrPriceWin() {
  // 快速返回：钩子现在是**常驻**的，游戏里每按一个键都会走到这里。
  // 没有浮窗也没有识别框时直接退出，别去碰定时器（scheduleOverlayIdle）。
  const priceVisible = ocrPriceWin && !ocrPriceWin.isDestroyed() && ocrPriceWin.isVisible();
  const boxVisible = ocrBoxWin && !ocrBoxWin.isDestroyed() && ocrBoxWin.isVisible();
  if (!priceVisible && !boxVisible) {
    setInputHook('ocr', false);   // 只清记账，不启停钩子
    return;
  }
  if (priceVisible) {
    try { ocrPriceWin.hide(); } catch {}
    stopOcrHitWatch();
  }
  // 浮窗没了就不再需要"ocr"这个理由（钩子本身常驻，见全局输入钩子那段注释）
  setInputHook('ocr', false);
  hideOcrBox();
  scheduleOverlayIdle();
}

/** 把 economy-dump 加载进内存并建文本索引（幂等，失败静默降级） */
/**
 * 在 **worker 线程**里读 economy-dump + 建索引（用户 2026-11-23）。
 *
 * 以前是主进程同步 `JSON.parse(readFileSync(11MB))` + 建表：一次 3~14 秒，
 * 用户日志里 21.7 小时被冻了 744 秒 —— 拖地图时撞上就是"整个电脑卡死"。
 *
 * 现在：主进程只收结果。**双缓冲**：建好之前旧索引照常可用，建好再原子替换，
 * 所以不会出现"刷新完那几秒查不到价格"的空窗。
 *
 * @param {boolean} [force] 忽略"已经加载过"的判断，强制重建（价格刷新后用）
 */
function warmEconIndex(force = false) {
  if (econLoading) return;
  if (!force && econLoaded) return;
  if (!force && Date.now() < econRetryAt) return;   // 刚失败过，等一会儿再试
  const file = path.join(DATA_DIR, 'economy-dump.json');
  if (!fs.existsSync(file)) return;
  econLoading = true;
  try {
    const { Worker } = require('worker_threads');
    // 打包后 src/** 在 app.asar.unpacked 里（asarUnpack 已包含），纯 node 线程读得到
    const workerPath = unpackedPath(path.join(__dirname, 'src', 'econ-worker.js'), app.isPackaged);
    const worker = new Worker(workerPath, { workerData: { file } });
    const done = (fn) => { try { fn(); } finally { try { worker.terminate(); } catch {} } };
    worker.once('message', (msg) => {
      econLoading = false;
      if (!msg || !msg.ok) {
        econRetryAt = Date.now() + 60 * 1000;   // 失败退避 1 分钟，别把 CPU 烧在重试上
        appLog(`[价格] 后台建立价格索引失败：${(msg && msg.error) || '未知'}`);
        done(() => {});
        return;
      }
      if (msg.hash && msg.hash === econHash && econByText) {
        econLoaded = true;   // 数据没变：沿用现有索引，不做替换
        appLog('[价格] 价格文件内容没变，沿用已有索引');
        done(() => {});
        return;
      }
      done(() => {
        econByText = msg.built.byText;
        econById = msg.built.byId;
        econKeyIds = msg.built.keyIds;
        econTraders = msg.traders || {};
        econFetchedAt = msg.fetchedAt || null;
        econHash = msg.hash || null;
        econLoaded = true;
        appLog(`[价格] 价格索引已就绪：${msg.items} 件，用时 ${msg.ms}ms`);
      });
    });
    worker.once('error', (e) => {
      econLoading = false;
      econRetryAt = Date.now() + 60 * 1000;
      appLog(`[价格] 价格索引线程出错：${(e && e.message) || e}`);
    });
  } catch (e) {
    econLoading = false;
    appLog(`[价格] 启动价格索引线程失败：${(e && e.message) || e}`);
  }
}

function ensureEconIndex() {
  if (econLoaded) return true;
  // 还没建好：这次先当"没有价格"，同时把后台建索引踢起来（不阻塞调用方）
  warmEconIndex();
  return false;
}

/** 用 OCR 文字匹配物品（真正的规则在 src/item-match.js，那边有真实数据的单测）。
 *
 *  这里只负责三件事：懒加载索引、记一次"用过了"（闲置释放用）、把索引交给纯函数。
 *  返回 `{ items, phrase }`：phrase 是**最后收敛用的那个短语**，只用于调试/诊断。
 *  **「搜」不再用它** —— 用户 2026-11-14："点击搜索不是要搜索识别出来的物品，
 *  是最后截取文字是什么就搜什么"，浮窗直接拿 OCR 原文（payload.text）去搜。 */
function findItemsByText(text) {
  const empty = { items: [], phrase: '' };
  if (!text) return empty;
  if (!ensureEconIndex() || !econByText) return empty;
  noteEconUsed();
  return matchItems(econByText, text);
}

// ---------------------------------------------------------------------------
// 任务 / 藏身处需求（OCR 浮窗里告诉玩家"这东西该卖还是该留"）
// ---------------------------------------------------------------------------
// requirements-dump：任务物品需求（带 foundInRaid，PVP/PVE 分开）
// market-dump 的 hideout.modules：藏身处升级需求（不需要 FIR）
let reqDump = null;
let hideoutNeedIndex = null;
let hideoutModules = null;   // market-dump.hideout.modules 原样留着：设置页要按它列"设施等级"下拉框
let needsLoaded = false;
// 剧情需求索引：itemId -> [{storyId, story, step, objId, title, count, fir}]
// （只收「三种货币」和「剧情要求 FIR」的物品，见 src/storyline-needs.js 文件头）
let storylineIndex = null;
// 交换配方（market-dump.barters）按"产出物品"翻过来：拿它查"这把钥匙怎么来的"
let barterByReward = null;
// 收集窗口筛选数据（用户 2026-12-17）：转生等级（一转~六转）与带钩（需要战局中找到）
// items: itemId -> [1..6]；groups: eftarkov 大类卡片 [{ids, levels, fir}]，按物品集合重合度匹配
let prestigeLevelsByItem = null;
let prestigeGroups = null;

/**
 * 读 JSON，遇到 Windows 上的短暂占用自动重试。
 *
 * 价格刷新（每 3 分钟）是「写 .tmp → rename 覆盖」的原子写。Windows 的 rename 和
 * 另一进程的 readFileSync 撞上时会报 EBUSY/EPERM —— 这不是文件坏了，等几十毫秒就好。
 * 只有 SyntaxError 才是真的坏（那种重试也没用，直接抛）。
 */
function readJsonRetry(file, tries = 4) {
  for (let i = 0; ; i += 1) {
    try {
      return JSON.parse(fs.readFileSync(file, 'utf-8'));
    } catch (e) {
      const code = String((e && e.code) || '');
      const transient = /^(EBUSY|EPERM|EACCES|EMFILE|ENFILE)$/.test(code);
      if (!transient || i >= tries - 1) throw e;
      const t0 = Date.now();
      while (Date.now() - t0 < 60) { /* 同步短等：等写端的 rename 落地 */ }
    }
  }
}

/**
 * 加载需求索引（幂等）。
 *
 * **`needsLoaded` 只在成功时锁死**（2026-11-15 修）。原来是"失败也标记"，而索引只在
 * 「价格刷新成功」时才会被 `clearEconIndexes()` 复位 —— 于是网络连不上 tarkov.dev 的机器，
 * 一旦某次读 market-dump 失败（Windows 上原子 rename 与读并发会 EBUSY），藏身处就**永久空着**，
 * 只能重启软件。用户报的「藏身处数据没加载出来（data/market-dump.json 缺失或被改坏了）」
 * 就是这条路径。现在失败后冷却 30 秒即可重试，设置页每次打开也会兜底重载一次。
 */
const NEEDS_RETRY_MS = 30 * 1000;
let needsRetryAt = 0;

function ensureNeedsIndex() {
  if (needsLoaded) return true;
  if (needsRetryAt && Date.now() < needsRetryAt) return false;
  let ok = false;
  try {
    const reqFile = path.join(DATA_DIR, 'requirements-dump.json');
    if (fs.existsSync(reqFile)) reqDump = readJsonRetry(reqFile);
    ok = !!reqDump;
  } catch (e) {
    reqDump = null;
    appLog(`[需求] 任务需求数据读取失败：${(e && e.message) || e}`);
  }
  try {
    const mktFile = path.join(DATA_DIR, 'market-dump.json');
    if (fs.existsSync(mktFile)) {
      const mkt = readJsonRetry(mktFile);
      hideoutModules = (mkt && mkt.hideout && mkt.hideout.modules) || [];
      hideoutNeedIndex = buildHideoutIndex(hideoutModules);
      barterByReward = new Map();
      for (const b of (mkt && mkt.barters) || []) {
        for (const rw of (b && b.reward) || []) {
          if (!rw || !rw.item) continue;
          const arr = barterByReward.get(rw.item);
          if (arr) arr.push(b);
          else barterByReward.set(rw.item, [b]);
        }
      }
      ok = ok || !!hideoutNeedIndex;
    } else {
      hideoutModules = [];
      appLog('[需求] 市场数据不存在，藏身处设施列表暂时为空（价格刷新时会重新获取）');
    }
  } catch (e) {
    hideoutNeedIndex = null;
    hideoutModules = null;
    barterByReward = null;
    appLog(`[需求] 市场数据读取失败，30 秒后自动重试：${(e && e.message) || e}`);
  }
  // 剧情需求（用户 2026-12-08）：两份小文件，读不到就当没有剧情需求，不影响任务/藏身处
  try {
    const slFile = path.join(DATA_DIR, 'storylines.json');
    const colFile = path.join(DATA_DIR, 'collection-needs.json');
    const sl = fs.existsSync(slFile) ? readJsonRetry(slFile) : null;
    const col = fs.existsSync(colFile) ? readJsonRetry(colFile) : null;
    storylineIndex = sl ? buildStorylineIndex(sl, col) : null;
    if (storylineIndex) ok = true;
  } catch (e) {
    storylineIndex = null;
    appLog(`[需求] 剧情需求数据读取失败：${(e && e.message) || e}`);
  }
  // 收集窗口的转生筛选数据（用户 2026-12-17）：读不到就当没有转生标记，不影响别的
  try {
    const plFile = path.join(DATA_DIR, 'prestige-levels.json');
    if (fs.existsSync(plFile)) {
      const pl = readJsonRetry(plFile);
      prestigeLevelsByItem = new Map(Object.entries((pl && pl.items) || {}));
      prestigeGroups = Array.isArray(pl && pl.groups) ? pl.groups : [];
    } else {
      prestigeLevelsByItem = null;
      prestigeGroups = null;
    }
  } catch (e) {
    prestigeLevelsByItem = null;
    prestigeGroups = null;
    appLog(`[需求] 转生等级数据读取失败：${(e && e.message) || e}`);
  }
  if (ok) { needsLoaded = true; needsRetryAt = 0; }
  else { needsRetryAt = Date.now() + NEEDS_RETRY_MS; }
  return ok;
}

/**
 * 藏身处设施清单（设置页「藏身处设施等级」用）：normalizedName + 中文名 + 最高等级。
 * 走 IPC 而不是让渲染层自己 fetch market-dump（795KB）—— 中文名映射只在 src/hideout-names.js
 * 有一份，渲染层再抄一份迟早会和主进程对不上（test/hideout-names.test.js 盯着这条）。
 */
function hideoutFacilityList() {
  ensureNeedsIndex();
  // 兜底：**读失败（null）**才强制重载一次。用户点开设置页这一刻，文件通常已经不被占了 ——
  // 不这么做的话，30 秒冷却期内点进来还是空的，用户会以为数据坏了。
  // 注意别把 [] 也算进来：文件不存在 / 里面本来就没有 modules 时是 []，
  // 那种情况每次打开设置页都重读 0.76MB 没意义（价格刷新会重新抓一份）。
  if (!hideoutModules) {
    needsLoaded = false;
    needsRetryAt = 0;
    ensureNeedsIndex();
  }
  return (hideoutModules || []).map((m) => {
    const key = String((m && m.normalizedName) || '');
    const max = ((m && m.levels) || []).reduce((acc, lv) => Math.max(acc, Number(lv && lv.level) || 0), 0);
    return { key, name: hideoutName(key), maxLevel: max };
  }).filter((m) => m.key && m.maxLevel > 0);
}

/**
 * 藏身处升级清单（任务栏「藏身处」筛选用，用户 2026-12-17）：像任务一样列出每个设施每一级的材料。
 * 纯结构整理在 src/hideout-upgrades.js；这里只负责把 market-dump + 物品名/图标（econById）喂进去。
 */
function hideoutUpgradeList() {
  ensureNeedsIndex();
  // 和 hideoutFacilityList 一样的兜底：读失败（null）才强制重载一次
  if (!hideoutModules) {
    needsLoaded = false;
    needsRetryAt = 0;
    ensureNeedsIndex();
  }
  // 物品中文名/图标走 econById（worker 懒建）：第一次可能还没好，先拿 id 兜底，下次刷新补上
  ensureEconIndex();
  noteEconUsed();
  return buildHideoutUpgrades(hideoutModules || [], econById);
}

// ---------------------------------------------------------------------------
// 经济/需求索引的闲置释放
// ---------------------------------------------------------------------------
// economy-dump.json 是 8.2MB，parse 成对象后常驻堆约 18MB（node --expose-gc 实测：
// 5498 件物品 + 15959 条折叠索引）。只有"按 F3 查价"和"资料库钥匙页"会用到它。
// 10 分钟没人用就整个丢掉，下次用到重新 parse（约 0.4 秒 —— 而一次 OCR 本身十几秒，
// 这点时间完全感知不到）。塔科夫吃内存，能还回去的就还回去。
const ECON_IDLE_MS = 10 * 60 * 1000;
let econLastUsedAt = 0;
let econIdleTimer = null;

/** 记一次"有人在用"（幂等；第一次调用顺手开始监视） */
function noteEconUsed() {
  econLastUsedAt = Date.now();
  if (!econIdleTimer) startEconIdleWatch();
}

function startEconIdleWatch() {
  if (econIdleTimer) return;
  econIdleTimer = setInterval(() => {
    if (!econLoaded && !needsLoaded) { stopEconIdleWatch(); return; }
    if (Date.now() - econLastUsedAt < ECON_IDLE_MS) return;
    releaseEconIndex();
    stopEconIdleWatch();
  }, 60 * 1000);
  if (econIdleTimer.unref) econIdleTimer.unref();
}

function stopEconIdleWatch() {
  if (econIdleTimer) { clearInterval(econIdleTimer); econIdleTimer = null; }
}

/** 丢掉索引：状态复位，保证 ensure* 下次会重新加载 */
function releaseEconIndex() {
  if (!econLoaded && !needsLoaded) return;
  clearEconIndexes();
  appLog('[内存] 价格和需求索引闲置 10 分钟，已释放内存');
}

/**
 * 把按 dump 建好的索引全部作废（价格刷新 resetPriceCaches 与闲置回收共用）。
 * 关键是把 econLoaded / needsLoaded 这两个"已加载"标志一起复位 ——
 * 少了它们，ensure* 会以为数据还在内存里，之后永远查不到价格。
 */
function clearEconIndexes() {
  econLoaded = false;
  econByText = null;
  econById = null;
  econKeyIds = null;
  econTraders = null;
  needsLoaded = false;
  reqDump = null;
  hideoutNeedIndex = null;
  hideoutModules = null;
  barterByReward = null;
  storylineIndex = null;
}

/** 当前生效的模式键（主进程各处读"这个模式的进度/等级"都用它） */
function currentGameMode() {
  return isMode(state.gameMode) ? state.gameMode : 'regular';
}

/**
 * 用户取消勾选的次级目标 -> 需要忽略的 (任务名, 物品 id) 对。
 * settings.quests.hiddenObjectives 渲染层早就存过来了，但以前只有「本图要带」用它，
 * OCR 浮窗和收集清单都不看 —— 取消「酒瘾」里的桶装纯净水后，查价还提示要 3 个。
 */
function hiddenObjectivePairs() {
  const ids = new Set((settings.quests && settings.quests.hiddenObjectives) || []);
  const pairs = new Set();
  for (const t of ensureQuestTasks()) {
    if (!t) continue;
    const name = foldText(String(t.name || ''));
    for (const o of (t.objectives || [])) {
      if (!o) continue;
      const itemIds = (Array.isArray(o.itemIds) ? o.itemIds : []);
      // 大类目标（「上交任意 LBT 品牌装备」ids:12 这种）：requirements-dump 会把 12 个
      // itemId 各拆一条需求，于是这一件胸挂就背上了「人靠衣装 - 2 ×50」。
      // 用户要的是大类只作一类显示、不摊到单件物品上 —— 这些 pair 直接忽略。
      const isGroup = o.item == null && itemIds.length > 1;
      const hidden = isGroup || ids.has(o.id);
      if (!hidden) continue;
      if (o.item) pairs.add(name + '|' + String(o.item));
      for (const iid of itemIds) pairs.add(name + '|' + String(iid));
    }
  }
  return pairs;
}

/** 某件物品的任务需求 + 藏身处需求 + 剧情需求（给浮窗用；没数据就返回空） */
function needsOfItem(itemId, mode) {
  const empty = { rows: [], more: { tasks: 0, hideout: 0, storyline: 0 } };
  if (!itemId) return empty;
  ensureNeedsIndex();
  noteEconUsed();
  // 任务需求：已完成的任务不再提示（连「需战局内带出」一起消失 —— 那个红字是给还在做的任务看的）
  const tasks = reqDump
    ? filterHiddenObjectiveNeeds(filterTaskNeeds(taskNeedsFor(reqDump, mode, itemId), doneTaskNames()), hiddenObjectivePairs())
    : [];
  // 藏身处需求：只留"还没建到的那几级"。过滤必须用 normalizedName（filterHideoutNeeds 的 key），
  // 所以先过滤再翻中文名 —— 反过来查表就永远匹配不上。
  // 等级按**当前模式**取（PVE 和 PVP 的藏身处进度是两份）。
  const hideoutRaw = hideoutNeedIndex ? hideoutNeedsFor(hideoutNeedIndex, itemId) : [];
  const hideout = filterHideoutNeeds(hideoutRaw, hideoutSlice(settings, currentGameMode()))
    // key 保留 normalizedName（medstation）给浮窗点藏身处行跳转用；name 才是显示的中文名
    .map((h) => ({ ...h, key: h.module, name: hideoutName(h.module) }));
  // 剧情需求（用户 2026-12-08）：只收三种货币 + 必须战局内带出（FIR）的剧情物品。
  // **已勾完成的步骤要消失** —— 用户原话「完成了该剧情的某个部分，也要取消需要」，
  // 进度和渲染层剧情面板共用 settings.story.byMode[mode].checked。
  const storyMode = isMode(mode) ? mode : currentGameMode();
  const storyline = filterCompletedStoryline(
    storylineNeedsFor(storylineIndex, itemId),
    doneKeysOf(settings && settings.story, storyMode),
  );
  if (!tasks.length && !hideout.length && !storyline.length) return empty;
  // **一条都不截**（用户 2026-12-06 提出、2026-12-07 再次确认：「还有 x 处藏身处需要，
  // 不要显示，直接全部显示」）。原来传 3，浮窗只列前 3 条 + 一行「还有 N 处藏身处要它」，
  // 而实测单件物品最多有 25 处藏身处需求 —— 等于把 22 条藏起来，玩家还得自己数。
  // 高度由 ocrPriceHeight 估算、再按渲染层量到的真实高度兜底，列多少都不会被裁。
  // 同一件物品在「收集」窗口里记了多少 —— 两份界面共用一份数据（用户 2026-12-15）
  const mine = ((settings.collectCounts && settings.collectCounts[mode]) || {})[itemId] || {};
  const needOf = (list) => list.reduce((s, x) => s + (Number(x && x.count) || 0), 0);
  return {
    ...summarizeNeeds(tasks, hideout, Infinity, storyline),
    collect: {
      have: Math.max(0, Number(mine.have) || 0),
      firHave: Math.max(0, Number(mine.firHave) || 0),
      // 口径和收集窗口一致：need = 无要求（不限战局内带出）的数量，firNeed = 战局内带出的数量，
      // 两者相加才是总需求（用户 2026-12-17：「无要求」+「战局内带出」= 总）
      need: needOf(tasks.filter((t) => t && !t.fir)) + needOf(hideout.filter((h) => h && !h.fir)),
      firNeed: needOf(tasks.filter((t) => t && t.fir)) + needOf(hideout.filter((h) => h && h.fir)),
      done: mine.done === true,
    },
  };
}

/**
 * 收集清单：当前模式下所有"还需要的物品"（任务 + 藏身处）。
 *
 * 和资料库里那份 collectEntries() 不一样：这里按"已完成任务 / 已建藏身处等级"过滤过，
 * 口径和 needsOfItem()（OCR 浮窗）完全一致 —— 否则会出现"浮窗说还要、收集窗口说不要"。
 *
 * 大类目标（比如「上交任意在战局中找到的医疗物品」）**天然不在 requirements-dump 里**：
 * 那张表按 itemId 索引，上游只收录能落到具体物品的需求。这里不再二次猜"哪些算大类"，
 * 避免把「收藏家」这种一件件找的任务也误杀。
 *
 * @returns {Array<{id, need, firNeed, have, firHave, done, sources}>}
 */
function collectList(mode) {
  ensureNeedsIndex();
  noteEconUsed();
  const recipe = recipeMode(mode);         // 需求表只有 regular/pve，PVPS 走 regular
  const done = doneTaskNames();
  const hiddenPairs = hiddenObjectivePairs();
  const levels = hideoutSlice(settings, mode);
  const taskTable = reqDump ? ((reqDump.modes && reqDump.modes[recipe]) || {}) : {};
  const counts = (settings.collectCounts && settings.collectCounts[mode]) || {};

  const map = new Map();
  const get = (id) => {
    let e = map.get(id);
    if (!e) {
      e = { id, need: 0, firNeed: 0, have: 0, firHave: 0, done: false, sources: [] };
      map.set(id, e);
    }
    return e;
  };

  for (const [itemId, list] of Object.entries(taskTable)) {
    // requirements-dump 的条目只有 name/count/foundInRaid，**没有 itemId**；
    // 而 filterHiddenObjectiveNeeds 是按 (任务名|物品id) 匹配的 —— 不补上 itemId，
    // 大类目标（人靠衣装 - 2 ×50）和取消勾选的次级目标都过滤不掉（LBT 胸挂 51 的根因）。
    const withId = (Array.isArray(list) ? list : [])
      .map((x) => (x && typeof x === 'object' ? { ...x, itemId: String(itemId) } : x));
    const afterDone = filterTaskNeeds(withId, done);
    const keep = filterHiddenObjectiveNeeds(afterDone, hiddenPairs);
    if (!keep.length) continue;
    const e = get(itemId);
    for (const t of keep) {
      const c = Number(t.count) || 0;
      if (t.foundInRaid === true) e.firNeed += c;
      else e.need += c;
      if (t.name) e.sources.push({ kind: 'task', name: String(t.name), count: c, fir: t.foundInRaid === true });
    }
  }

  if (hideoutNeedIndex) {
    for (const [itemId, list] of hideoutNeedIndex) {
      // 卢布不再跳过（用户 2026-12-17）：任务需求里有卢布（340 万），藏身处升级也要卢布，
      // 之前这里 continue 掉导致收集窗口只显示任务那份、和 OCR 浮窗口径对不上。
      const keep = filterHideoutNeeds(list, levels);
      if (!keep.length) continue;
      const e = get(itemId);
      for (const h of keep) {
        const c = Number(h.count) || 0;
        if (h.fir === true) e.firNeed += c;
        else e.need += c;
        e.sources.push({
          kind: 'hideout',
          name: `${hideoutName(h.module)} Lv${h.level}`,
          count: c,
          fir: h.fir === true,
        });
      }
    }
  }

  const out = [];
  for (const e of map.values()) {
    const c = counts[e.id] || {};
    e.have = Math.max(0, Number(c.have) || 0);
    e.firHave = Math.max(0, Number(c.firHave) || 0);
    e.done = c.done === true;
    // 名字/图标给渲染层省得它自己再去拉 8MB 的经济表。
    // econById 是 worker 懒建的，第一次打开收集窗口可能还没有 —— 那次就先显示 id，
    // 下次刷新自动补上（不阻塞窗口）。
    const it = econById && econById.get(e.id);
    e.name = it && it.name ? String(it.name) : e.id;
    e.icon = it && it.icon ? String(it.icon) : '';
    // 转生筛选（一转~六转）：这个物品在哪些转生等级会被需要
    e.prestigeLevels = prestigeLevelsByItem ? (prestigeLevelsByItem.get(e.id) || []) : [];
    out.push(e);
  }
  // 大类目标（itemIds 多个，比如「上交任意在战局中找到的医疗物品」）：
  // 不做"把每个物品都算 5 个"的摊派，而是像 eftarkov 收集页那样**自己成一条**：
  // 短分类名（LBT 品牌装备）+ 数量 + 图标（第一个物品），点它列出这一类的物品。
  const doneIds = new Set(questSlice(settings, mode).done || []);
  for (const task of ensureQuestTasks()) {
    if (!task || doneIds.has(task.id)) continue;
    for (const o of task.objectives || []) {
      if (!o || o.item != null || !Array.isArray(o.itemIds) || o.itemIds.length < 2 || !o.id) continue;
      const gid = 'g:' + String(o.id);
      const c = counts[gid] || {};
      const text = String(o.text || task.name);
      const fir = /战局中找到/.test(text);
      const cnt = Number(o.count) || 0;
      const pg = matchPrestigeGroup(o.itemIds, prestigeGroups);
      const firstIt = econById && econById.get(String(o.itemIds[0]));
      out.push({
        id: gid,
        kind: 'group',
        groupId: String(o.id),
        name: groupShortName(text),
        icon: firstIt && firstIt.icon ? String(firstIt.icon) : '',
        need: fir ? 0 : cnt,
        firNeed: fir ? cnt : 0,
        have: Math.max(0, Number(c.have) || 0),
        firHave: Math.max(0, Number(c.firHave) || 0),
        done: c.done === true,
        prestigeLevels: pg && Array.isArray(pg.levels) ? pg.levels : [],
        sources: [{ kind: 'task', id: String(task.id), name: String(task.name), text, count: cnt, fir }],
      });
    }
  }

  // 需求多的排前面；同需求按 id 排，保证顺序稳定（不然每次 +/- 整列表都跳）。
  // 大类现在也有数量，和普通物品一起排（不再沉底成一坨"按类列出来的部分"）。
  out.sort((a, b) => (b.need + b.firNeed) - (a.need + a.firNeed) || String(a.id).localeCompare(String(b.id)));
  return out;
}

/** 某个大类目标包含哪些物品（点收集窗口那一条时展开用） */
function collectGroupItems(groupId) {
  if (!groupId) return [];
  for (const task of ensureQuestTasks()) {
    for (const o of task.objectives || []) {
      if (!o || String(o.id) !== String(groupId)) continue;
      const out = [];
      for (const id of (Array.isArray(o.itemIds) ? o.itemIds : [])) {
        const it = econById && econById.get(String(id));
        out.push({ id: String(id), name: it && it.name ? String(it.name) : String(id), icon: it && it.icon ? String(it.icon) : '' });
      }
      return out;
    }
  }
  return [];
}

/**
 * 剧情进度变了，把开着的查价浮窗重算一遍（用户 2026-12-08：
 * 「完成了该剧情的某个部分，也要取消需要」）。
 *
 * 只在浮窗还开着、而且当前认到的是**同一件物品**时重发；尺寸一起重算 ——
 * 少一条需求行，窗口高度就得跟着缩，否则底部会多出一条空白（或者反过来把行裁掉）。
 */
function refreshOcrNeeds() {
  if (!ocrPriceWin || ocrPriceWin.isDestroyed() || !ocrPricePayload) return;
  const p = ocrPricePayload;
  if (!p.itemId) return;
  const next = { ...p, needs: needsOfItem(p.itemId, p.mode) };
  ocrPricePayload = next;
  const size = ocrPopupSize(next);
  try { ocrPriceWin.setSize(size.w, size.h); } catch {}
  try { ocrPriceWin.webContents.send('ocr:result', next); } catch {}
}

// 已完成任务的名字（折叠后），给 OCR 浮窗过滤"这个任务还要不要这件东西"用。
// 任务 id 来自渲染层（任务线弹窗 / 截图批量勾选推断出来的都算），这里换成名字 ——
// requirements-dump 里只有任务名、没有 id，所以只能按名字对。
// **按模式取**：PVP 做完的任务在 PVE 里可能还没做（用户 2026-11-12 要求分开）。
let doneTaskNameCache = null;
function doneTaskNames() {
  const ids = questSlice(settings, currentGameMode()).done;
  // 一个都没勾完成：直接空集合（别为了这个去读 880KB 的任务表）
  if (!ids.length) return new Set();
  const sig = ids.join(',');
  if (doneTaskNameCache && doneTaskNameCache.sig === sig) return doneTaskNameCache.names;
  const byId = new Map();
  for (const t of ensureQuestTasks()) if (t && t.id) byId.set(t.id, t);
  const names = new Set();
  for (const id of ids) {
    const t = byId.get(id);
    if (t && t.name) names.add(foldText(t.name));
  }
  doneTaskNameCache = { sig, names };
  return names;
}

// ---------------------------------------------------------------------------
// 钥匙：用在哪里 + 怎么获得（资料库「钥匙」页用）
// ---------------------------------------------------------------------------
// 用在哪里：maps-dump 每张图的 detail.locks 里就带 key.id，翻过来建索引即可（见 src/key-usage.js）。
// 怎么获得：商人出售（economy 的 buy 价）、跳蚤价、交换配方（market-dump.barters 按产出物品反查）、
//          任务需求（requirements-dump）。
let keyUsageIndex = null;

function ensureKeyUsageIndex() {
  if (keyUsageIndex) return keyUsageIndex;
  keyUsageIndex = new Map();
  try {
    const data = mapsData.get();
    keyUsageIndex = buildUsageIndex((data && data.maps) || []);
  } catch { /* 地图没加载：返回空索引，页面上就是"没有使用位置" */ }
  return keyUsageIndex;
}

/**
 * 钥匙「地图内刷新点」索引：keyId -> [{ mapId, mapName, x, y, z }]（见 src/key-spawns.js）。
 *
 * 点地图上的钥匙图标时，信息窗口要直接告诉玩家"这把钥匙在本图哪几处能捡到" ——
 * 用户反馈的原话是"如果是地图内搜的，也要找到位置，不能不写"，所以这条链路必须通。
 * 数据是 maps-dump 的 lootLoose，懒加载：只有点过钥匙/开过钥匙页才会建。
 */
let keySpawnIndex = null;
// 只能"随缘摸"的钥匙：只出现在随机战利品堆里、又没有精确点位（见 src/key-spawns.js）。
// 它们不标点，卡片/详情里改写成"随缘摸出" —— 留白会让人以为数据没抓到。
let keySpawnChance = null;

function ensureKeySpawnIndex() {
  if (keySpawnIndex) return keySpawnIndex;
  keySpawnIndex = new Map();
  keySpawnChance = new Set();
  try {
    ensureEconIndex(); // 要拿"哪些物品算钥匙"，和物品表同一份缓存
    // 钥匙 id 以 keys 数组为准（econKeyIds）；types 那份再兜一层，
    // 免得哪天 items 和 keys 对不上时"钥匙刷新点"整块失灵。
    const keyIds = new Set(econKeyIds || []);
    if (econById) {
      for (const it of econById.values()) {
        if (it && Array.isArray(it.types) && it.types.includes('keys') && it.id) keyIds.add(it.id);
      }
    }
    const data = mapsData.get();
    const built = buildKeySpawnResult((data && data.maps) || [], keyIds);
    keySpawnIndex = built.index;
    keySpawnChance = built.chance;
  } catch { /* 地图没加载：空索引，卡片里就走"未收录点位"那句实话 */ }
  return keySpawnIndex;
}

/** 物品 id -> 中文名（查不到就退回 id，别显示空白） */
function econName(id) {
  const it = econById ? econById.get(id) : null;
  return (it && it.name) || String(id == null ? '' : id);
}
/** 交换配方里的商人名：优先查表，查不到退回 dump 里的 slug（ref / prapor…），别显示一串 id */
function barterTraderName(b) {
  const t = econTraders && b && econTraders[b.traderId];
  if (t && t.name) return t.name;
  return (b && b.trader) ? String(b.trader) : '商人';
}

/** 产出这把钥匙的交换配方（按游戏模式过滤；只留前几条，浮窗/详情页放不下更多） */
function bartersFor(itemId, mode, limit = 4) {
  ensureNeedsIndex();
  noteEconUsed();
  if (!barterByReward) return [];
  // 交换配方只有 regular/pve 两套：PVPS 走 recipeMode()（= regular），否则钥匙卡片上一条都查不到
  const rm = recipeMode(mode);
  const list = (barterByReward.get(itemId) || []).filter((b) => !b.mode || b.mode === rm);
  return list.slice(0, limit).map((b) => ({
    trader: barterTraderName(b),
    level: Number(b.level) || 0,
    taskUnlock: b.taskUnlock ? econName(b.taskUnlock) : null,
    require: ((b.require) || []).map((r) => ({ name: econName(r.item), count: Number(r.count) || 0 })),
  }));
}

/** 钥匙详情：使用位置（按图归并）+ 获取方式 + 任务/藏身处需求 */
/**
 * 钥匙详情（获取方式 / 使用位置 / 商人需求 / 泛刷点）。
 *
 * @param {string} id 钥匙物品 id
 * @param {string} [modeArg] 调用方指定的价格模式。资料库窗口顶栏有自己的临时模式
 *   （PVE/PVP/PVPS 随时切，不写回设置），它必须把那个模式传进来 —— 否则
 *   「获取方式」里的跳蚤价按设置页模式算、下面「跳蚤市场」区块按资料库模式算，
 *   同一个物品会显示两个价（用户 2026-11-15 报的就是这个：10,000 vs 5,555）。
 */
/**
 * 钥匙「开锁地点」索引（data/key-locations.json）。
 *
 * 上游 maps-dump 的 `locks` 只有游戏世界坐标，**没有楼层**，也不含保险箱/容器那类锁
 * （所以「疗养院西楼 321 房间保险箱钥匙」这种在图上根本没有锁点）。
 * eftarkov 的钥匙页每把都有「开锁地点及刷点」卡片（地图 + 楼层 + 几处），抓下来做成这份索引补两层信息：
 *   1. 给已有锁点标楼层；
 *   2. 上游缺的图/数量单独列出来（没有坐标，只能写"这张图还有 N 处"）。
 * 它的 marker 坐标是 SVG 像素（2800×2800），**不能**直接当游戏坐标用 ——
 * 但 2026-11-29 验证过：用本地的 transform + bounds + coordinateRotation 反算
 * （见 tools 里的换算脚本），13 张图 325 个点全部落在 bounds 内、误差 0，
 * 所以现在坐标也一起存进了 `points` 字段，信息窗能直接在地图上画点。
 */
let keyLocIndex = null;
function ensureKeyLocations() {
  if (keyLocIndex) return keyLocIndex;
  keyLocIndex = new Map();
  try {
    const f = path.join(DATA_DIR, 'key-locations.json');
    if (fs.existsSync(f)) {
      const j = readJsonRetry(f);
      for (const [id, v] of Object.entries((j && j.keys) || {})) keyLocIndex.set(id, v);
    }
  } catch (e) {
    appLog('[钥匙] 钥匙位置数据读取失败：' + ((e && e.message) || e));
  }
  return keyLocIndex;
}

/**
 * 钥匙「固定刷新点」索引（data/key-spawns.json，eftarkov 地图上的「钥匙刷新点」标记）。
 *
 * 和上面 `ensureKeySpawnIndex()` 推出来的"散落点位"是两回事：那份是从 lootLoose 里反查
 * "哪个随机战利品点可能掉这把钥匙"；这里是一局 **100% 刷新**、带实拍图的人工标注点。
 * 用户 2026-12-10：「有固定钥匙刷新点的钥匙，要在获取方式中加上，比如 tarcone 主管办公室钥匙，
 * 我在资料库中搜索，获取方式在就有按钮，可以一键查看图上的位置」。
 *
 * 数据里只存地图 key（customs / reserve…），定位按钮要 mapId，所以顺手用 maps-dump 建映射；
 * 地图没加载时 mapId 为 null，渲染层就只写地名、不给按钮（点了没反应比没有按钮更糟）。
 */
let keyFixedSpawnIndex = null;
function ensureKeyFixedSpawns() {
  if (keyFixedSpawnIndex) return keyFixedSpawnIndex;
  keyFixedSpawnIndex = new Map();
  try {
    const f = path.join(DATA_DIR, 'key-spawns.json');
    if (!fs.existsSync(f)) return keyFixedSpawnIndex;
    const j = readJsonRetry(f);
    const byKey = new Map();
    try {
      const data = mapsData.get();
      for (const m of ((data && data.maps) || [])) {
        const d = m && m.detail;
        if (d && d.key && d.id) byKey.set(d.key, { id: String(d.id), name: m.name || d.name || d.key });
      }
    } catch { /* 地图没加载：只剩地名，不定位 */ }
    for (const [mapKey, rows] of Object.entries((j && j.maps) || {})) {
      const map = byKey.get(mapKey) || null;
      for (const r of (rows || [])) {
        if (!r || !r.keyId) continue;
        if (!Number.isFinite(Number(r.x)) || !Number.isFinite(Number(r.z))) continue;
        const arr = keyFixedSpawnIndex.get(r.keyId) || [];
        arr.push({
          mapId: map ? map.id : null,
          map: map ? map.name : mapKey,
          floor: r.floor == null ? null : String(r.floor),
          // 底图层名（破冰船这种 floor_key 是竖直层号的图才有，见 tools/fetch-key-spawns.js）
          floorLayer: r.floorLayer || null,
          x: Number(r.x),
          z: Number(r.z),
          title: r.title || '',
          desc: r.desc || '',
        });
        keyFixedSpawnIndex.set(r.keyId, arr);
      }
    }
  } catch (e) {
    appLog('[钥匙] 钥匙刷新点数据读取失败：' + ((e && e.message) || e));
  }
  return keyFixedSpawnIndex;
}

/**
 * 楼层号 → 底图层名。
 *
 * 破冰船的 eftarkov 数据只给**竖直层号**（1=医务室、7=军官甲板、9=舰桥），底图那层叫
 * `Infirmary` / `Officers' Deck` / `Bridge`，直接显示「7层」玩家对不上号。
 * 映射表复用 `data/boss-area-floors.json`（BOSS 范围已经在用同一份，口径一致）。
 *
 * 用户 2026-12-10：「c-1 舱室钥匙卡使用地点在军官甲板」——资料库「使用地点」那一列
 * 要写层名，不是裸层号。
 *
 * @returns {string[]} 认得出来的层名（认不出返回空数组，调用方退回层号）
 */
let floorLayerMapCache = null;
function floorLayerNamesFor(mapId, floors) {
  if (!Array.isArray(floors) || !floors.length) return [];
  if (floorLayerMapCache === null) {
    floorLayerMapCache = {};
    try {
      const f = path.join(DATA_DIR, 'boss-area-floors.json');
      if (fs.existsSync(f)) floorLayerMapCache = readJsonRetry(f) || {};
    } catch (e) {
      appLog('[钥匙] Boss 区域楼层数据读取失败：' + ((e && e.message) || e));
    }
  }
  let key = null;
  try {
    const d = mapsData.getById(mapId);
    key = d && d.detail && d.detail.key;
  } catch { /* 地图没加载：只写层号 */ }
  const perMap = key && floorLayerMapCache[key];
  if (!perMap) return [];
  return floors.map((f) => {
    // key-locations 里写的是 '7层'，映射表的键是 '7'
    const k = String(f == null ? '' : f).replace(/\s*层$/, '').trim();
    const hit = perMap[k];
    if (!hit) return null;
    return Array.isArray(hit) ? hit.join(' / ') : String(hit);
  }).filter(Boolean);
}

function keyInfo(id, modeArg) {
  const mode = isMode(modeArg) ? modeArg : resolvedGameMode().mode;
  ensureEconIndex();
  ensureNeedsIndex();
  noteEconUsed();
  const usage = usageFor(ensureKeyUsageIndex(), id);
  const item = econById ? econById.get(id) : null;
  const p = item && item.p ? (item.p[mode] || item.p.regular) : null;
  const buy = ((p && p.buy) || []).filter((b) => b && b.p != null);
  // 先建索引（ensureKeySpawnIndex 顺带把 keySpawnChance 填好），再读它 ——
  // 别在 return 的字面量里依赖求值顺序，那样加字段的人一挪位置就悄悄变成 false。
  const spawnList = spawnsFor(ensureKeySpawnIndex(), id);
  return {
    mode,
    // 钥匙自己的名字：卡片上「在资料库中打开」要把它填进资料库的搜索框
    // （用户原话："「在资料库中打开」同理" —— 和 OCR 浮窗的「搜」一样，落到钥匙页 + 选中 + 填搜索框）。
    // 用 economy 这份名字而不是地图数据里 l.key.name：资料库的列表就是按 economy 的名字筛的，
    // 两边名字只要差一个引号/空格，搜索框就会筛出 0 行。
    name: (item && item.name) || null,
    usage,
    groups: groupByMap(usage),
    // eftarkov 的开锁地点 / 刷点（地图 / 楼层 / 这张图几处）：上游 locks 没有楼层，
    // 也不含保险箱那类锁，渲染层拿它补"楼层"列和"上游没坐标的那几处"。
    // floorLayers：能对上底图层名的图（破冰船）把层号翻成层名，资料库按它显示。
    locations: ((ensureKeyLocations().get(id) || {}).locations || []).map((l) => ({
      ...l,
      floorLayers: floorLayerNamesFor(l && l.mapId, l && l.floors),
    })),
    // 钥匙自己的刷新点（在哪儿捡到），同样只有地图/楼层/处数
    spawnLocations: ((ensureKeyLocations().get(id) || {}).spawns || []).map((l) => ({
      ...l,
      floorLayers: floorLayerNamesFor(l && l.mapId, l && l.floors),
    })),
    // 地图内刷新点（散落点位），按图归并：点钥匙图标时信息窗口要能直接给出"去哪儿捡"
    // **优先用 eftarkov 换算出来的精确点位**（2026-11-29：原来注释说它的坐标是 SVG 像素
    // 不能当游戏坐标用，所以只取了地图/楼层/数量。实测可以用本地 transform+bounds 反算 ——
    // 13 张图 325 个点全部落在 bounds 内，误差 0。有了坐标就能直接在地图上画点，
    // 而不是只写"这张图有 N 处"）。没有换算点位的钥匙退回原来的按图归并。
    spawns: (() => {
      const pts = (ensureKeyLocations().get(id) || {}).points || [];
      if (!pts.length) return groupSpawnsByMap(spawnList);
      const byMap = new Map();
      for (const p of pts) {
        if (!p || !p.mapId) continue;
        if (!byMap.has(p.mapId)) byMap.set(p.mapId, { mapId: p.mapId, map: p.map || null, points: [] });
        byMap.get(p.mapId).points.push({ x: p.x, z: p.z, floor: p.floor || null });
      }
      return [...byMap.values()];
    })(),
    // 没有精确点位、但确实能从"随机战利品堆"里摸出来（街区那 5 个点就是）。
    // 渲染层据此写"随缘摸出"，而不是留白（留白看着像数据没抓到）。
    lootChance: !!(keySpawnChance && keySpawnChance.has(id)),
    // 泛刷点的地图 / 坐标 / 规模（渲染层据此写"街区 · 5 处高价值战利品点（每处 71~94 件）"）
    chanceSpots: (keySpawnChance && keySpawnChance.get(id)) || [],
    // 固定刷新点（每局 100%，见 ensureKeyFixedSpawns）：资料库「获取方式」里带定位按钮
    fixedSpawns: ensureKeyFixedSpawns().get(id) || [],
    acquire: {
      traders: buy.map((b) => ({ name: traderName(b.t), p: b.p })).sort((a, b) => a.p - b.p),
      flea: p ? (p.last != null ? p.last : (p.avg != null ? p.avg : null)) : null,
      avg24: p && p.avg != null ? p.avg : null,
      barters: bartersFor(id, mode),
      // 上游给不出「从哪拿」的钥匙：人工补的固定文案（见 src/key-usage.js 的 KEY_ACQUIRE_NOTES）
      note: KEY_ACQUIRE_NOTES[id] || null,
      spots: KEY_ACQUIRE_SPOTS[id] || [],
    },
    // 任务需求：已完成的任务不再提示（和 OCR 浮窗同一套过滤 —— 资料库里也不该再劝你留）
    // 需求表同样只有 regular/pve，PVPS 走 recipeMode()
    tasks: reqDump ? filterTaskNeeds(taskNeedsFor(reqDump, recipeMode(mode), id), doneTaskNames()) : [],
    // 藏身处需求：已经建到的等级同样不再提示。过滤必须用 normalizedName（filterHideoutNeeds 的 key），
    // 所以先过滤再翻中文名 —— 反过来查表就永远匹配不上。
    hideout: hideoutNeedIndex
      ? filterHideoutNeeds(hideoutNeedsFor(hideoutNeedIndex, id), hideoutSlice(settings, currentGameMode()))
        .map((h) => ({ ...h, module: hideoutName(h.module) }))
      : [],
  };
}

/** 拿一件物品的跳蚤价 + 商人价（复用 library.js 的价格口径） */
function priceSummary(item, mode) {
  const p = item && item.p ? (item.p[mode] || item.p.regular) : null;
  // updated：上游 tarkov.dev 的这条价格**实际更新时间**（用户 2026-11-25：
  // 浮窗该显示它，而不是我们本地 fetch 的 fetchedAt —— 两者能差好几个小时）。
  const out = { flea: null, avg24: null, sell: [], buy: [], mode: mode, updated: (p && p.updated) || null };
  if (!p) return out;
  if (p.last != null) out.flea = p.last;
  else if (p.avg != null) out.flea = p.avg;
  // 不再拿基准价（p.base）兜底。基准价是物品手册价，不是成交价：
  // 连 24h 均价都没有的东西基本是跳蚤市场**上不了架**的（任务/禁止交易物品），
  // 拿基准价冒充「跳蚤价」会让人以为能卖这个数，比留空更坑。浮窗那边显示「无」。
  // 24h 均价（tarkov.dev 的 avg 字段），用于参考近期价格中枢、避免卖亏
  if (p.avg != null) out.avg24 = p.avg;
  for (const s of (p.sell || [])) {
    if (s && s.p != null) out.sell.push({ name: traderName(s.t), p: s.p });
  }
  for (const b of (p.buy || [])) {
    if (b && b.p != null) out.buy.push({ name: traderName(b.t), p: b.p });
  }
  out.sell.sort((a, b) => b.p - a.p); // 收购价从高到低（玩家最关心谁给的钱多）
  out.buy.sort((a, b) => a.p - b.p);  // 买价从低到高
  // 商人收购价（最高那条）与 24h 均价差距是否在 5% 以内（用户 2026-12-17）：
  // 正常读资料库更新时算好标注的 p.nearAvg；老数据没这个字段时用同一套纯函数兜底算一次。
  out.sellNearAvg = p.nearAvg != null ? p.nearAvg === true : sellNearAvg(out.sell, p.avg);
  return out;
}

function traderName(id) {
  const t = econTraders && econTraders[id];
  return t && t.name ? t.name : String(id == null ? '' : id);
}

/** F3 已确定一件物品时的浮窗数据；自动命中与候选点选共用同一套价格/需求口径。 */
function ocrMatchedPayload(it, mode, text, searchText, count) {
  return {
    text,
    search: searchText,
    name: it.name,
    short: it.short || it.nameEn || '',
    match: priceSummary(it, mode),
    count,
    needs: needsOfItem(it.id, mode),
    itemId: it.id,
    isKey: isKeyItem(it, econKeyIds),
    mode,
  };
}

/**
 * 调 OCR 识别屏幕区域，返回文字（失败返回 null）。
 *
 * 只用 PaddleOCR。没有 fallback 引擎 —— 原来那条 Windows 自带 OCR 会把「惩罚者」
 * 认成「危、讠刂者」，错字比没有更坑。引擎不可用时返回 null，调用方会弹提示。
 */
async function runOcr(x, y, w, h) {
  // 首次触发时初始化常驻服务，模型加载完即可用。
  // 失败过也**别死心**：隔 2 分钟再试一次 —— 一次探测超时不该让整场游戏都用不了 OCR。
  if (!paddleReady && (!paddleInitTried || Date.now() >= paddleRetryAt)) {
    await initPaddleOcr();
  }
  if (!paddleProc || !paddleReady) return null;
  return runPaddleOcr(x, y, w, h);
}

/**
 * 查价取字：新助手走结构化协议；旧版打包助手回 OCR_ERROR/旧格式时自动补走
 * 原来的纯文字协议。这样应用和 OCR 助手可以分开升级，不会出现版本差就无结果。
 */
async function runOcrPriceRegion(x, y, w, h) {
  if (!paddleReady && (!paddleInitTried || Date.now() >= paddleRetryAt)) {
    await initPaddleOcr();
  }
  if (!paddleProc || !paddleReady) return { detail: null, text: null, source: 'unavailable' };
  const detail = await runPaddleOcrDetail(x, y, w, h);
  if (detail) {
    return { detail, text: ocrDetailText(detail), source: 'detail' };
  }
  const text = await runPaddleOcr(x, y, w, h);
  return { detail: null, text, source: 'legacy' };
}

/**
 * 调 OCR 识别**图片文件**（不截屏）。box = {x,y,w,h} 时只识别图内这一块。
 * 「截图添加任务」用它：游戏自己存的 PNG 不在屏幕上摆着，只能读文件。
 * 同样只有 PaddleOCR 一个引擎。
 */
async function runOcrFile(file, box) {
  if (!paddleReady && (!paddleInitTried || Date.now() >= paddleRetryAt)) {
    await initPaddleOcr();
  }
  if (!paddleProc || !paddleReady) return null;
  return runPaddleOcrFile(file, box);
}

// ---------------------------------------------------------------------------
// 截图添加任务：收集玩家在游戏里按 Print Screen 存下的截图，OCR 任务列表，
// 认出来的任务自动勾上（匹配规则见 src/quest-shot.js —— 宁可少勾，绝不勾错）。
//
// 两种模式（用户 2026-11-13）：
//   character = 角色→任务页，状态永远是「进行中」，整块 OCR 认名字，勾进任务栏；
//   trader    = 商人→任务页，状态藏在行底色里（白/棕/蓝/黑），按像素切行逐行 OCR。
// ---------------------------------------------------------------------------
// 不设上限。用户 2026-11-13："把截图上限取消掉，因为都会截很多图" ——
// 以前 12 张封顶，商人页要滚着截十几个商人，第 13 张直接被丢掉。
let questShot = null;                 // { id, dir, mode, files: [{ name, path, thumb, w, h, at }] }
let questTasks = null;                // quests-dump.json 的 tasks（懒加载）
let questShotSeq = 0;                 // 每次会话递增，避免迟到的广播串到下一轮
/**
 * 正在跑 OCR 识别（识别任务截图期间）。
 * 这段时间必须**禁掉查价**：PaddleOCR 是单进程串行服务，两条请求同时在管道里
 * 会互相读到对方的输出（串包），任务识别和查价都会出错。查价那边会直接弹个提示。
 */
let questShotBusy = false;

function questShotTempDir(id) {
  return path.join(QUEST_SHOT_TMP_ROOT, String(id));
}

function questShotSnapshot() {
  return {
    active: !!questShot,
    limit: 0,                         // 0 = 不限张数
    mode: questShot ? questShot.mode : 'character',
    files: questShot ? questShot.files.map((f) => ({ name: f.name, thumb: f.thumb, w: f.w, h: f.h, at: f.at })) : [],
  };
}

function questShotCleanup() {
  if (!questShot) return;
  try { fs.rmSync(questShot.dir, { recursive: true, force: true }); } catch {}
}

/** 开一轮：建临时目录，之后每来一张新截图就复制进去。
 *  换模式 = 换一整轮（角色页和商人页的截图混在一起识别没有意义）。 */
function questShotStart(mode) {
  questShotCleanup();
  questShotSeq += 1;
  const id = `${Date.now()}-${questShotSeq}`;
  const dir = questShotTempDir(id);
  try { fs.mkdirSync(dir, { recursive: true }); } catch (e) { appLog(`[任务截图] 建临时目录失败：${e.message}`); }
  const m = mode === 'trader' ? 'trader' : 'character';
  questShot = { id, dir, mode: m, files: [] };
  appLog(`[任务截图] 开始收集截图（${m}，不限张数）：${dir}`);
  return questShotSnapshot();
}

/** 关一轮：删临时目录（识别结果已经拿走了，图不用留） */
function questShotStop() {
  // 识别中不许删：正在逐张读这些文件，删了后面全部失败。等识别结束再关。
  if (questShotBusy) return questShotSnapshot();
  // 用户 2026-11-15：添加完成后，游戏截图目录里的**原图**也要删掉（不然越攒越多）。
  // 跟「自动删除截图文件」同一个开关 —— 没勾的用户显然想留着自己看，别替他删。
  if (settings && settings.autoDeleteScreenshots && questShot && questShot.files.length) {
    let n = 0;
    for (const f of questShot.files) {
      const src = path.join(settings.screenshotsPath, f.name);
      try { fs.unlinkSync(src); n++; } catch {}
    }
    if (n) appLog(`[任务截图] 已删除 ${n} 张原图（自动删除截图文件已开启）`);
  }
  questShotCleanup();
  questShot = null;
  return questShotSnapshot();
}

/**
 * 新截图进来（ScreenshotWatcher 的"任意新 PNG"回调）。
 * 注意：这里必须先复制文件再返回 —— 设置里开了"自动删除截图"时，
 * applyPosition 会在同一轮事件里把原图删掉。
 */
function questShotTakeFile(fileName) {
  if (!questShot) return;
  const src = path.join(settings.screenshotsPath, fileName);
  const idx = questShot.files.length + 1;
  const dst = path.join(questShot.dir, `${String(idx).padStart(2, '0')}-${fileName}`);
  try {
    fs.copyFileSync(src, dst);
  } catch (e) {
    appLog(`[任务截图] 复制截图失败：${fileName}，${e.message}`);
    return;
  }
  let w = 0, h = 0, thumb = '';
  try {
    const img = nativeImage.createFromPath(dst);
    if (!img.isEmpty()) {
      const size = img.getSize();
      w = size.width; h = size.height;
      // 缩略图只用于界面显示：480 宽 + JPEG 72，一张几十 KB，10 张也不会卡
      thumb = `data:image/jpeg;base64,${img.resize({ width: 480 }).toJPEG(72).toString('base64')}`;
    }
  } catch (e) {
    appLog(`[任务截图] 生成缩略图失败：${e.message}`);
  }
  const entry = { name: fileName, thumb, w, h, at: Date.now() };
  questShot.files.push({ ...entry, path: dst });
  appLog(`[任务截图] 收到第 ${idx} 张：${fileName}（${w}×${h}）`);
  if (mainWin && !mainWin.isDestroyed()) {
    try { mainWin.webContents.send('quest-shot:file', entry); } catch {}
  }
}

/** 懒加载任务表（只读 data/quests-dump.json，和渲染层同一份数据） */
function ensureQuestTasks() {
  if (questTasks) return questTasks;
  // 复用 ensureQuestsLoaded 那一份：再自己 parse 一遍会得到"两份任务库各自带一份补录"，
  // 按 id 查得到查不到全看哪份先加载，排查起来极其费劲（2026-12-11 统一）。
  if (ensureQuestsLoaded()) {
    questTasks = questsData.get().tasks || [];
    return questTasks;
  }
  questTasks = [];
  return questTasks;
}

/**
 * 商人页一张图 -> [{line, status}]。
 *
 * 整块 OCR 只能拿到一堆文字行、拿不到坐标，没法跟"哪一行的底色是蓝的"对上 ——
 * 所以这里先按像素切行，再把**这一行**的矩形喂给 OCR（box 模式在 Python 侧裁剪，
 * 不用落临时文件）。白色那行没有颜色语义，状态读右上角徽标那一小块。
 *
 * 暗红带锁（未解锁）的行**连 OCR 都不做**：用户 2026-11-13 "只认纯黑，没解锁的不理他"。
 * 别把它认出名字再塞进"状态未定"列表 —— 那也是"理他"了，还白烧一次识别。
 */
async function recognizeTraderImage(f, onRow) {
  const img = nativeImage.createFromPath(f.path);
  if (img.isEmpty()) return [];
  const size = img.getSize();
  const W = size.width, H = size.height;
  const bands = detectRows(img.toBitmap(), W, H, traderListBox(W, H));
  const badge = await runOcrFile(f.path, traderStatusBox(W, H));
  const badgeStatus = statusFromBadge(badge);
  const out = [];
  let skippedLocked = 0;
  for (let k = 0; k < bands.length; k++) {
    if (onRow) onRow(k + 1, bands.length);
    const band = bands[k];
    if (band.cls === CLASS.locked) { skippedLocked++; continue; }
    const text = await runOcrFile(f.path, {
      x: Math.round(band.x + band.w * 0.03),
      y: band.y + 2,
      w: Math.max(8, Math.round(band.w * 0.9)),
      h: Math.max(8, band.h - 4),
    });
    if (!text) continue;
    // 顶上"显示已完成 / 显示未解锁"那条过滤栏偶尔会被切进来，它不是任务
    for (const ln of text.split(/\r?\n/)) {
      const line = ln.trim();
      if (!line || /显示已完成|显示未解锁/.test(line)) continue;
      out.push({ line, status: band.cls === CLASS.selected ? badgeStatus : statusOfClass(band.cls) });
    }
  }
  appLog(`[任务截图] 商人页 ${f.name}：${W}×${H}，切出 ${bands.length} 行，跳过未解锁 ${skippedLocked} 行，徽标「${String(badge || '').replace(/\s+/g, '')}」→ ${badgeStatus || '认不出'}`);
  return out;
}

/** 把识别进度推给弹窗（商人页是逐行识别，光报"第几张"看着像卡死） */
function broadcastQuestShotProgress(p) {
  if (mainWin && !mainWin.isDestroyed()) {
    try { mainWin.webContents.send('quest-shot:progress', p); } catch {}
  }
}

/** 识别本轮所有截图，返回匹配结果 */
async function questShotRecognize() {
  if (!questShot) return { ok: false, error: '没有正在进行的截图会话' };
  if (!questShot.files.length) return { ok: false, error: '还没有截到图' };
  if (questShotBusy) return { ok: false, error: '正在识别中，请稍等' };
  // 现在只有 PaddleOCR 一个引擎了：没就绪就直接报错，
  // 别让用户干等一分钟最后收获一堆「识别失败」。
  if (!paddleReady && (!paddleInitTried || Date.now() >= paddleRetryAt)) await initPaddleOcr();
  if (!paddleProc || !paddleReady) {
    appLog('[任务截图] 识别中止：OCR 尚未就绪');
    return { ok: false, error: 'OCR 引擎未就绪（PaddleOCR 加载失败），稍后再试' };
  }
  const files = [...questShot.files];
  const mode = questShot.mode === 'trader' ? 'trader' : 'character';
  const lines = [];
  let failed = 0;
  const t0 = Date.now();
  // 整个识别期间禁掉查价（见 questShotBusy 的注释）：Paddle 是单进程串行服务，
  // 两条请求同时塞进管道会互相读到对方的输出。finally 保证异常时也能恢复。
  questShotBusy = true;
  appLog(`[任务截图] 开始识别 ${files.length} 张（${mode}，识别期间暂停查价）`);
  try {
    for (let i = 0; i < files.length; i++) {
      const f = files[i];
      broadcastQuestShotProgress({ done: i, total: files.length, row: 0, rows: 0, phase: 'image' });
      if (mode === 'trader') {
        const rows = await recognizeTraderImage(f, (row, rows) => {
          broadcastQuestShotProgress({ done: i, total: files.length, row, rows, phase: 'row' });
        });
        if (!rows.length) { failed++; appLog(`[任务截图] 第 ${i + 1} 张没切出任务行：${f.name}`); }
        for (const r of rows) lines.push(r);
      } else {
        const box = (f.w && f.h) ? questListBox(f.w, f.h) : null;
        const text = await runOcrFile(f.path, box);
        if (!text) { failed++; appLog(`[任务截图] 第 ${i + 1} 张识别失败：${f.name}`); continue; }
        for (const ln of text.split(/\r?\n/)) if (ln.trim()) lines.push(ln);
      }
    }
  } finally {
    questShotBusy = false;
  }
  const index = buildQuestIndex(ensureQuestTasks());
  const res = matchQuestLines(lines, index);
  const byStatus = { active: 0, done: 0, failed: 0, unknown: 0 };
  for (const m of res.matched) byStatus[m.status || 'unknown']++;
  appLog(`[任务截图] 识别完成：${files.length} 张图、${lines.length} 行，命中 ${res.matched.length} 个任务（进行中 ${byStatus.active}、已完成 ${byStatus.done}、失败/不想做 ${byStatus.failed}、未定 ${byStatus.unknown}），存疑 ${res.ambiguous.length}，失败 ${failed}，用时 ${Date.now() - t0}ms`);
  return {
    ok: true,
    mode,
    images: files.length,
    failed,
    lines: lines.length,
    byStatus,
    matched: res.matched,
    ambiguous: res.ambiguous,
    unmatched: res.unmatched,
  };
}

// ---------------------------------------------------------------------------
// 通过截图识别截图目录（用户 2026-12-17）：
//   用户在游戏里按截图键 → 弹出保存地址 → 按 PrintScreen → Ctrl+V 粘进弹窗 →
//   这里把图片**横着切成 4 等份，只看最下面那一份**，再扫它的**右下角**，
//   认出形如 `C:\Users\…\Documents\Escape from Tarkov\Screenshots\…` 的地址，
//   把 `…\Escape from Tarkov\Screenshots` 填回设置的「截图目录」。
// ---------------------------------------------------------------------------
const SHOT_PATH_TMP_DIR = path.join(QUEST_SHOT_TMP_ROOT, 'shot-path');

async function recognizeShotPath(dataUrl) {
  try {
    if (typeof dataUrl !== 'string' || !dataUrl.startsWith('data:image/')) {
      return { ok: false, error: '没有收到图片，请先在窗口里按 Ctrl+V 粘贴截图' };
    }
    const b64 = dataUrl.slice(dataUrl.indexOf(',') + 1);
    const buf = Buffer.from(b64, 'base64');
    if (!buf.length) return { ok: false, error: '图片是空的，重新粘贴一次试试' };
    const img = nativeImage.createFromBuffer(buf);
    const { width: W, height: H } = img.getSize();
    if (!(W > 0 && H > 0)) return { ok: false, error: '图片解析失败（不是常见的图片格式？）' };
    if (!paddleReady && (!paddleInitTried || Date.now() >= paddleRetryAt)) await initPaddleOcr();
    if (!paddleProc || !paddleReady) return { ok: false, error: 'OCR 引擎未就绪（PaddleOCR 加载失败），稍后再试' };
    if (questShotBusy) return { ok: false, error: '正在识别任务截图，请稍等' };
    try { fs.mkdirSync(SHOT_PATH_TMP_DIR, { recursive: true }); } catch {}
    const file = path.join(SHOT_PATH_TMP_DIR, `shot-${Date.now()}.png`);
    fs.writeFileSync(file, img.toPNG());
    // 横着切成 4 等份，只看最下面那一份（y 从 3/4 高度到底）
    const qy = Math.floor((H * 3) / 4);
    const qh = H - qy;
    // 先看最下面那一份的右下角（右 70% × 下 60%）；没认出来再放宽到整条最下面那一份
    const corner = {
      x: Math.round(W * 0.3), y: qy + Math.round(qh * 0.4),
      w: Math.round(W * 0.7), h: qh - Math.round(qh * 0.4),
    };
    const boxes = [corner, { x: 0, y: qy, w: W, h: qh }];
    let dir = null;
    let raw = '';
    try {
      for (const box of boxes) {
        if (!(box.w > 0 && box.h > 0)) continue;
        const text = await runPaddleOcrFile(file, box);
        if (text) raw += (raw ? '\n' : '') + text;
        const hit = extractScreenshotDir(text || '');
        if (hit) { dir = hit; break; }
      }
    } finally {
      try { fs.unlinkSync(file); } catch {}
    }
    if (!dir) {
      appLog(`[截图目录] 没认出截图目录（图片 ${W}×${H}，最下方一行识别结果：${raw.slice(0, 120).replace(/\s+/g, ' ')}）`);
      return { ok: false, error: '没在图片最下方找到截图地址（形如 …\\Escape from Tarkov\\Screenshots）', raw: raw.slice(0, 300) };
    }
    const exists = fs.existsSync(dir);
    appLog(`[截图目录] 识别到截图目录：${dir}（${exists ? '目录存在' : '目录不存在'}）`);
    return { ok: true, dir, exists };
  } catch (e) {
    return { ok: false, error: '识别失败：' + ((e && e.message) || e) };
  }
}

// ---------------------------------------------------------------------------
// 后台自动更新资料库/任务数据（不阻塞启动）
// 策略：启动后延迟一段时间，检查 data/ 下关键 dump 的 fetchedAt，超过 AUTO_UPDATE_AGE
// （默认 24h）就后台串行跑对应的 fetch 脚本（economy → market → quests），
// 全部完成后若资料库窗口开着则 reload 让它重新加载。全程静默：失败只记日志、不弹窗。
// ---------------------------------------------------------------------------
const AUTO_UPDATE_AGE = 24 * 60 * 60 * 1000; // 24 小时（任务数据默认每天更新一次）
const AUTO_UPDATE_DELAY = 5000;              // 启动后延迟 5 秒再检查（不抢首屏资源）
// 跳蚤价格刷新间隔。30 分钟 → 10 分钟 → 3 分钟（用户要求，赛季初/活动期价格跳得快）。
// 每次拉 economy(8.5MB) + market(0.8MB)，3 分钟一次约等于 3MB/分钟的下载量 —— 全程静默，
// 失败只记日志，不影响游戏。
const PRICE_UPDATE_INTERVAL = 10 * 60 * 1000;   // 和上游同步：tarkov.dev 大约每 10 分钟出一批新价（2026-11-23 实测 updated 分批间隔）
// 价格相关 dump：economy（跳蚤价 + 商人价）、market（交换/制作/藏身处的成本都按它折算）。
// age=0 → 每次检查都判定"过期"，必刷。
const PRICE_FILES = [
  { name: 'economy-dump.json', script: 'fetch-economy.js', age: 0 },
  { name: 'market-dump.json',  script: 'fetch-market.js',  age: 0 },
];
// 每天一次的重数据：任务、地图底图/点位。只在启动时检查 —— 定时器不碰它们，
// 免得玩到一半突然整页 reload 换地图数据。
// devOnly：打包里没带这个脚本（fetch-all 还要 socket.io + 下载切片），只在源码运行时更新。
const DAILY_FILES = [
  { name: 'quests-dump.json', script: 'fetch-quests.js', age: AUTO_UPDATE_AGE },
  // 任务 id 别名表（PVE id -> regular id）：必须排在 quests-dump 之后跑，
  // 它要拿新的任务库校验"折过去的那条在不在库里"（见 tools/fetch-quest-alias.js）。
  { name: 'quest-id-alias.json', script: 'fetch-quest-alias.js', age: AUTO_UPDATE_AGE },
  // Boss 名单/概率/刷点名（资料库 BOSS 页签用）
  { name: 'bosses-dump.json', script: 'fetch-bosses.js', age: AUTO_UPDATE_AGE },
  // Boss 刷新点（地图标记用）：只写覆盖层 bosses-live.json，不整套重抓 maps-dump
  { name: 'bosses-live.json', script: 'update-bosses.js', age: AUTO_UPDATE_AGE, args: ['--only=maps', '--out=data/bosses-live.json'], timeout: 300000 },
  { name: 'maps-dump.json',   script: 'fetch-all.js',    age: AUTO_UPDATE_AGE, args: ['--auto'], timeout: 300000, devOnly: true },
  // 撤离点"谁能走"以 eftarkov 网站为准（用户 2026-12-10「scav撤离点数量听它的」）。
  // 必须排在 maps-dump 之后：它按我们库里的撤离点名字去配网站的分类。
  { name: 'extract-site-sides.json', script: 'fetch-extract-sides.js', age: AUTO_UPDATE_AGE, timeout: 300000 },
  // 玩偶刷新点：2026-12-10 起听 eftarkov 网站的实标点，旧的 lootLoose 推算已废弃
  { name: 'doll-spawns.json', script: 'fetch-doll-spawns.js', age: AUTO_UPDATE_AGE, timeout: 300000 },
];
let autoUpdateRunning = false;
let priceUpdateTimer = null;
let lastPriceUpdateAt = null;                // 最近一次价格刷新成功的 ISO 时间

/**
 * 系统 node 能不能用 —— 只探测一次并缓存。
 *
 * 原来每次 runFetchScript 都 `execFileSync('node', ['--version'])`，而价格刷新每 3 分钟
 * 要跑两个抓取脚本 → 每分钟两次同步子进程启动（Windows 上 80~200ms/次），全程钉住主进程。
 * 这个结果在一次运行里不可能变，缓存到模块级即可。
 * @type {{node: string, useElectron: boolean} | null}
 */
let nodeBinProbe = null;
function resolveNodeBin() {
  if (nodeBinProbe) return nodeBinProbe;
  const cp = require('child_process');
  const cands = [];
  // ① PATH 里的 node（最优先）
  try {
    cp.execFileSync('node', ['--version'], { stdio: 'ignore' });
    cands.push({ node: 'node', useElectron: false, label: '系统 node(PATH)' });
  } catch {}
  // ② 常见安装路径：桌面 app 的 PATH 里往往没有 node，但机器上其实装了
  const extra = [
    process.env.PROGRAMFILES && path.join(process.env.PROGRAMFILES, 'nodejs', 'node.exe'),
    process.env['PROGRAMFILES(X86)'] && path.join(process.env['PROGRAMFILES(X86)'], 'nodejs', 'node.exe'),
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs', 'nodejs', 'node.exe'),
    'C:\\Program Files\\nodejs\\node.exe',
  ].filter(Boolean);
  for (const p of extra) {
    try {
      if (fs.existsSync(p)) { cp.execFileSync(p, ['--version'], { stdio: 'ignore' }); cands.push({ node: p, useElectron: false, label: `node(${p})` }); break; }
    } catch {}
  }
  // ③ 兜底：Electron 自己当 node 用
  cands.push({ node: process.execPath, useElectron: true, label: 'Electron 内置 node' });
  nodeBinProbe = cands;
  appLog(`[更新] 可用解释器：${cands.map((c) => c.label).join('、')}`);
  return cands;
}

/** 单次尝试：用指定解释器跑脚本，返回 {ok, code, err, timedOut} */
function runFetchOnce(node, useElectron, scriptPath, script, extraArgs, timeoutMs) {
  return new Promise((resolve) => {
    try {
      const { spawn } = require('child_process');
      const env = { ...process.env };
      if (useElectron) env.ELECTRON_RUN_AS_NODE = '1';
      // Electron 自己的环境变量不能污染纯 node 子进程（chihaya 修复：0xC0000005 的诱因之一）
      delete env.ELECTRON_RUN_AS_NODE_IF_NOT;
      if (!useElectron) delete env.ELECTRON_RUN_AS_NODE;
      // 打包后 resources 目录不一定可写：别往 build/upstream 落几十 MB 缓存
      if (app.isPackaged) env.TARKOV_NO_CACHE = '1';
      const proc = spawn(node, [scriptPath, '--refresh', ...extraArgs], {
        windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'], env,
      });
      let errBuf = '';
      try {
        proc.stderr.setEncoding('utf8');
        proc.stderr.on('data', (c) => { if (errBuf.length < 4000) errBuf += c; });
      } catch {}
      let done = false;
      const finish = (r) => { if (!done) { done = true; clearTimeout(timer); resolve(r); } };
      const timer = setTimeout(() => {
        try { proc.kill(); } catch {}
        finish({ ok: false, timedOut: true, err: '' });
      }, timeoutMs);
      proc.on('error', (e) => finish({ ok: false, err: (e && e.message) || String(e) }));
      proc.on('close', (code) => finish({ ok: code === 0, code, err: errBuf.trim() }));
    } catch (e) { resolve({ ok: false, err: (e && e.message) || String(e) }); }
  });
}

/** 退出码人话化（chihaya：别再把"子进程崩了"写成"离线/超时"骗人） */
function fetchExitReason(code, err) {
  if (code === 3221225477 || code === -1073741819) return '子进程崩溃(0xC0000005 访问冲突：多为杀软/反作弊拦截或解释器不兼容)';
  if (code === 3221225786 || code === -1073741510) return '子进程被中断(0xC000013A)';
  if (code != null && code !== 0) return `退出码 ${code}`;
  return err ? `启动失败：${err.split(/\r?\n/)[0]}` : '未知错误';
}

/** 后台跑一个 fetch 脚本：解释器崩溃时自动换下一个候选重试 */
async function runFetchScript(script, extraArgs = [], timeoutMs = 180000) {
  try {
    // 打包后 tools/** 在 app.asar 里，纯 node 子进程读不到归档 —— 换成 .unpacked 下的真实路径
    const scriptPath = unpackedPath(path.join(REPO_ROOT, 'tools', script), app.isPackaged);
    if (!fs.existsSync(scriptPath)) {
      appLog(`[更新] 缺少抓取脚本 ${script}（打包配置里 tools/** 需要加入 files 和 asarUnpack）`);
      return false;
    }
    const cands = resolveNodeBin();
    let lastReason = '';
    for (let i = 0; i < cands.length; i++) {
      const c = cands[i];
      const r = await runFetchOnce(c.node, c.useElectron, scriptPath, script, extraArgs, timeoutMs);
      if (r.ok) return true;
      if (r.timedOut) { appLog(`[更新] ${script} 用 ${c.label} 运行超时（${Math.round(timeoutMs / 1000)} 秒）`); return false; }
      const reason = fetchExitReason(r.code, r.err);
      const tail = r.err ? r.err.split(/\r?\n/).filter(Boolean).slice(-2).join(' | ') : '';
      lastReason = reason;
      if (r.err && !/0xC0000005|访问冲突/.test(reason)) appLog(`[更新] ${script} 用 ${c.label} 运行失败：${reason}${tail ? `；${tail}` : ''}`);
      else appLog(`[更新] ${script} 用 ${c.label} 运行失败：${reason}`);
      // 崩溃/失败且还有候选：换解释器重试一次
      if (i < cands.length - 1) {
        appLog(`[更新] ${script} 换用 ${cands[i + 1].label} 重试`);
        continue;
      }
    }
    appLog(`[更新] ${script} 所有解释器都失败（最后一次：${lastReason}）`);
    return false;
  } catch (e) { appLog(`[更新] ${script} 出错：${(e && e.message) || e}`); return false; }
}

/** 价格 dump 换成了新文件：把所有按旧价建好的内存索引作废，下次用到时按新价重建 */
function resetPriceCaches() {
  // **不在这里清空 econ 索引**（用户 2026-11-23）：以前是"清空 -> 下次用到时同步重建"，
  // 那一次重建就是 3~14 秒的主进程冻结。现在改成双缓冲：
  // 旧索引继续用，worker 建好新的再原子替换；内容没变就连替换都省了。
  keyUsageIndex = null; // 钥匙"怎么获得"（含商人售价）
  keySpawnIndex = null; // 钥匙的地图内刷新点（依赖物品表的 keys 分类）
  // 需求索引依赖物品表：作废后由 ensureNeedsIndex 惰性重建（它读的是 quests/hideout，不是 11MB 价格）
  needsLoaded = false;
  reqDump = null;
  hideoutNeedIndex = null;
  warmEconIndex(true);
  appLog('[价格] 价格已刷新，正在后台重建索引（内容没变则沿用）');
}

/** 通知各窗口"价格变了"：资料库原地重读 economy/market，主窗口作废任务物资总价 */
function sendPricesUpdated() {
  const payload = { at: lastPriceUpdateAt };
  for (const w of [mainWin, miniWin, libraryWin]) {
    if (!w || w.isDestroyed()) continue;
    try { w.webContents.send('prices:updated', payload); } catch {}
  }
}

/** 检查并触发后台更新（幂等，一次只跑一轮）
 *  opts.priceOnly: 只刷价格（economy + market），定时器走这条，不碰任务/地图。
 *  opts.manual:    用户点了「刷新」按钮（不是定时器）。
 *  opts.startup:   启动后那一轮（AUTO_UPDATE_DELAY 之后跑）。
 *  局内允许刷价格的两条路：**手动点刷新**、**启动那一轮**
 *  （用户 2026-12-09：「手动刷新允许，自动刷新关了就行」→「启动软件的时候可以刷」）。
 *  只有 10 分钟定时器那条在局内停。
 *  返回 { busy, okFiles, pricesUpdated, structural, at } —— 手动刷新按钮要靠它给用户回话。 */
async function maybeAutoUpdate(opts = {}) {
  const priceOnly = !!(opts && opts.priceOnly);
  const manual = !!(opts && opts.manual);
  const startup = !!(opts && opts.startup);
  /** 局内也允许刷价格（手动 / 启动）。定时器是 false，所以局内冻结只冻它。 */
  const allowInRaid = manual || startup;
  // 已经在跑一轮了：**不要**排队再来一轮（两个脚本同时写同一个 dump，原子 rename 会互相盖掉），
  // 直接把"正在跑"告诉调用方，让按钮显示成"后台正在刷新"。
  if (autoUpdateRunning) return { busy: true, okFiles: [], pricesUpdated: false, at: lastPriceUpdateAt };
  // 局内（从进场倒计时到回菜单）**自动**不刷 economy/market（用户 2026-12-09）：
  // 8.5MB 的 dump 被 fetch 脚本原子替换时，主进程/渲染层可能正好在读 → EBUSY 或半新半旧；
  // 而且 10 分钟一次的重建索引也会抢主线程。任务/地图等结构数据不受影响。
  // 手动点刷新、启动那一轮都不拦（见 allowInRaid）—— 用户知道在局里，也是他要刷的。
  if (priceOnly && !allowInRaid && inRaidNow()) {
    appLog('[更新] 局内跳过价格刷新（本局结束前不刷价格和市场数据）');
    return { busy: false, okFiles: [], pricesUpdated: false, structural: false, at: lastPriceUpdateAt };
  }
  autoUpdateRunning = true;
  try {
    // 更新频率：economy/market 每次启动都更新（价格变化快），
    // quests（任务）、maps（地图底图+点位）每天更新一次（age=24h）。
    const files = (priceOnly ? PRICE_FILES : [...PRICE_FILES, ...DAILY_FILES])
      .filter((f) => !(f.devOnly && app.isPackaged))
      // 识物关掉（用户 2026-11-26 功能开关）→ 价格数据（纯资料库用）不再后台刷新；
      // 地图/任务数据照常更新，那是主功能要用的，不能跟着停。
      .filter((f) => settings.ocrEnabled !== false || !PRICE_FILES.includes(f))
      // 启动那轮不是 priceOnly：如果启动时已经在局内，同样把价格两件套剔掉。
      // 手动刷新 / 启动轮（allowInRaid）不受这条限制 —— 用户点了、或者刚开软件，就是要现在刷。
      .filter((f) => allowInRaid || !inRaidNow() || !PRICE_FILES.includes(f));
    const now = Date.now();
    const stale = [];
    for (const f of files) {
      try {
        const p = path.join(DATA_DIR, f.name);
        if (!fs.existsSync(p)) { stale.push(f); continue; }
        // 只读文件头找 fetchedAt：原来为了一个时间戳把 maps/economy/quests 等
        // 6 个文件（合计约 30MB）整份 JSON.parse 一遍，启动后 5 秒和每 10 分钟
        // 各卡一次主进程（app.log 的 900ms `[lag]` 就是它）。fetchedAt 都在第一行附近。
        const t = readFetchedAt(p);
        if (!t || now - t > f.age) stale.push(f);
      } catch { stale.push(f); }
    }
    if (!stale.length) {
      appLog('[更新] 数据都没过期，跳过');
      return { busy: false, okFiles: [], pricesUpdated: false, structural: false, at: lastPriceUpdateAt };
    }
    appLog(`[更新] ${stale.map((f) => f.name).join('、')} 已过期，正在后台刷新…`);
    const okFiles = new Set();
    for (const f of stale) {
      // 局中途开始的那一轮：跑到价格这两项时再判一次，别把文件写进正在进行的局。
      // 手动刷新 / 启动轮不看这条：用户自己在局里点的、或者软件刚开（2026-12-09）。
      if (!allowInRaid && PRICE_FILES.includes(f) && inRaidNow()) {
        appLog(`[更新] 局内跳过 ${f.name}（本局结束前不刷价格）`);
        continue;
      }
      const ok = await runFetchScript(f.script, f.args || [], f.timeout || 180000);
      // chihaya：具体失败原因已经在 runFetchScript 里记了真实退出码/崩溃类型，这里不再笼统甩锅"离线/超时"
      appLog(`[更新] ${f.name} ${ok ? '刷新成功' : '刷新失败，保留旧数据（原因见上一条）'}`);
      if (ok) okFiles.add(f.name);
    }
    const pricesUpdated = okFiles.has('economy-dump.json') || okFiles.has('market-dump.json');
    const mapsUpdated = okFiles.has('maps-dump.json');
    // 价格变了：主进程的 OCR 索引、需求/交换索引全部按旧价缓存过，必须作废，
    // 否则浮窗和钥匙页还在按旧价报数。
    if (pricesUpdated) {
      lastPriceUpdateAt = new Date().toISOString();
      resetPriceCaches();
      sendPricesUpdated();
    }
    // 地图数据 / Boss 刷新点刷新成功后：清缓存、重载进内存、刷新地图窗口（含小地图）
    const bossLiveUpdated = okFiles.has('bosses-live.json');
    if (okFiles.has('quests-dump.json')) {
      mergedQuestsBuffer = null; // 任务快照重抓了，补录合并结果重算
      questTasks = null;
    }
    if (mapsUpdated || bossLiveUpdated) {
      try {
        mergedDumpBuffer = null; // 重新合并人工补录 + Boss 覆盖层
        if (mapsUpdated) {
          const reloaded = mapsData.load(path.join(DATA_DIR, 'maps-dump.json'), { dataRoot: DATA_DIR });
          state.mapsVersion = (reloaded && reloaded.fetchedAt) || null;
        }
        appLog(`[更新] 地图数据已重新加载${bossLiveUpdated ? '（含 Boss 刷新点）' : ''}，正在刷新窗口…`);
      } catch (e) { appLog('[更新] 地图数据重新加载失败：' + (e && e.message)); }
      if (mainWin && !mainWin.isDestroyed()) { try { mainWin.webContents.reload(); } catch {} }
      if (miniWin && !miniWin.isDestroyed()) { try { miniWin.webContents.reload(); } catch {} }
    }
    // 资料库：只有地图/任务这类结构数据变了才整页 reload（会丢页签、搜索、分页）；
    // 单纯价格变化已经在上面用 prices:updated 让它原地重读，用户正在看的页面不动。
    const structural = mapsUpdated || okFiles.has('quests-dump.json') || okFiles.has('bosses-dump.json');
    if (structural && libraryWin && !libraryWin.isDestroyed() && libraryWin.isVisible()) {
      try { libraryWin.webContents.reload(); } catch {}
    }
    appLog('[更新] 全部完成');
    return {
      busy: false, okFiles: [...okFiles], pricesUpdated,
      structural: !!structural, at: lastPriceUpdateAt,
    };
  } catch (e) {
    appLog('[更新] 出错：' + (e && e.message));
    return { busy: false, okFiles: [], pricesUpdated: false, structural: false, at: lastPriceUpdateAt, error: String(e && e.message) };
  } finally {
    autoUpdateRunning = false;
  }
}

function startAutoUpdate() {
  // 启动那一轮：局内也照刷（用户 2026-12-09「启动软件的时候可以刷」）——
  // 常见场景就是"已经在局里了才想起来开软件"，这时候价格最需要是最新的。
  setTimeout(() => { maybeAutoUpdate({ startup: true }); }, AUTO_UPDATE_DELAY);
  // 跳蚤价格每 10 分钟刷一次：只刷 economy/market（age=0，每次都会判定过期并重抓）
  // 这条**不带** startup/manual，所以局内会被冻结（见 maybeAutoUpdate 的 allowInRaid）。
  if (priceUpdateTimer) return;
  priceUpdateTimer = setInterval(() => {
    try { maybeAutoUpdate({ priceOnly: true }); } catch (e) { appLog('[价格] 定时刷新跳蚤市场价格出错：' + (e && e.message)); }
  }, PRICE_UPDATE_INTERVAL);
}

// ---------------------------------------------------------------------------
// 配置
// ---------------------------------------------------------------------------
const DEFAULT_SCREENSHOTS_DIR = path.join(
  os.homedir(), 'Documents', 'Escape from Tarkov', 'Screenshots'
);

/**
 * 清空截图目录（用户 2026-11-27 选定方案 A：每次开始匹配就清空）。
 *
 * 只删**文件**、不碰子目录；单个文件删不掉（被占用/权限不足）就跳过，不中断整轮。
 * 注意：游戏自动截图和软件按 F2 截的图文件名格式完全一样，没法区分，
 * 所以这里是真的"全删"—— 用户自己的手动截图也会一起清掉，已明确同意。
 */
function clearScreenshotsDir(why = '') {
  // 字段名是 screenshotsPath（配置里的名字），不是 screenshotsDir ——
  // 原来写错成 screenshotsDir，永远取到 undefined，于是**永远清默认目录**：
  // 用户把截图目录改到别处后，它会去删 Documents 下那个旧目录，新目录一张不动。
  const dir = (settings && settings.screenshotsPath) || DEFAULT_SCREENSHOTS_DIR;
  let n = 0, failed = 0;
  try {
    for (const f of fs.readdirSync(dir)) {
      const p = path.join(dir, f);
      try {
        if (!fs.statSync(p).isFile()) continue;
        fs.rmSync(p, { force: true });
        n++;
      } catch { failed++; }
    }
    appLog(`[截图] ${why}：清空截图目录，共删除 ${n} 个文件${failed ? `（${failed} 个删不掉）` : ''} · ${dir}`);
  } catch (e) {
    appLog(`[截图] ${why}：清空截图目录失败，${e.message}`);
  }
}

/**
 * 用户 2026-11-14 指定的日志目录候选盘符/库布局（按顺序轮询）：
 *   C~I://SteamLibrary//steamapps//common//Escape from Tarkov\build\Logs
 *   C~I://steam//steamapps//common//Escape from Tarkov\build\Logs
 * 顺序照用户给的原话：先整轮 SteamLibrary，再整轮 steam。纯函数，方便单测钉住。
 */
function steamLogsCandidates() {
  const out = [];
  for (const lib of ['SteamLibrary', 'steam']) {
    for (const drive of ['C', 'D', 'E', 'F', 'G', 'H', 'I']) {
      out.push(path.join(drive + ':\\', lib, 'steamapps', 'common', 'Escape from Tarkov', 'build', 'Logs'));
    }
  }
  return out;
}

/** 自动探测游戏安装目录（用户指定盘符轮询 + 注册表 + 常见路径），返回现有的日志/截图目录 */
/**
 * 把一次探测结果应用到设置上（用户 2026-12-23「自动获取」）：
 *   - 探测到有效日志根：保持/打开 autoLogsPath，写入路径；
 *   - 探测不到：**自动关闭 autoLogsPath**（之后不再自动纠正，交给用户手动选）。
 * @returns {{ok:boolean, path:string, changed:boolean}}
 */
function applyAutoLogsDetect(det, reason) {
  const exists = (p) => { try { return !!p && fs.existsSync(p); } catch { return false; } };
  const hit = det && det.logsPath && exists(det.logsPath) ? det.logsPath : null;
  if (hit) {
    const next = fixLogsPath(hit, reason || '自动获取') || hit;
    const changed = settings.logsPath !== next || settings.autoLogsPath === false;
    settings.autoLogsPath = true;
    settings.logsPath = next;
    appLog(`[日志] 自动获取游戏日志目录成功（${reason || '自动获取'}）：${next}`);
    return { ok: true, path: next, changed };
  }
  const changed = settings.autoLogsPath !== false;
  settings.autoLogsPath = false;
  appLog(`[日志] 自动获取游戏日志目录失败（${reason || '自动获取'}）→ 已自动关闭「自动获取」，请手动选择目录`);
  return { ok: false, path: settings.logsPath || '', changed };
}

/**
 * 首帧后补探测游戏目录（loadSettings 里因路径无效登记了 pendingGameDirDetect）。
 * 只填空着的路径，已配置的不动；探测到了就落盘，用户下次打开设置页能看到。
 */
function runDeferredGameDirDetect() {
  if (!pendingGameDirDetect) return;
  pendingGameDirDetect = false;
  const __t = Date.now();
  try {
    const det = detectGameDirs();
    const exists = (p) => { try { return !!p && fs.existsSync(p); } catch { return false; } };
    let changed = false;
    let note = '';
    // 自动获取开着：当前路径不是有效日志根时才探测；探测失败就自动关掉开关
    if (settings.autoLogsPath !== false && !resolveLogsRoot(settings.logsPath, dirIo)) {
      const r = applyAutoLogsDetect(det, '启动探测');
      if (r.changed) changed = true;
      note = r.ok ? `自动获取成功 ${r.path}` : '自动获取失败，已关闭自动获取';
    }
    if (!settings.screenshotsPath && exists(det.screenshotsPath)) { settings.screenshotsPath = det.screenshotsPath; changed = true; }
    appLog(`[启动] 自动探测游戏目录（耗时 ${Date.now() - __t}ms）${changed ? '：已写入设置' : '：未探测到'}`
      + `${note ? '（' + note + '）' : ''}${changed ? ' ' + settings.logsPath + ' | ' + settings.screenshotsPath : ''}`);
    if (changed) { saveSettings(); broadcast({}); }
  } catch (e) {
    appLog('[启动] 自动探测游戏目录出错：' + ((e && e.message) || e));
  }
}

function detectGameDirs() {
  // 1) 用户给的 16 个盘符路径优先：绝大多数 Steam 版塔科夫都在这里
  const logsCandidates = steamLogsCandidates();
  // 1.5) 官方（Battlestate 启动器）的日志位置。**以前整条漏掉了** ——
  //      正版客户端的日志在 %LOCALAPPDATA%\Temp\Battlestate Games\...\Logs，
  //      不在 Steam 库里，探测不到就只能让用户手选，手选又容易选到游戏根目录。
  logsCandidates.push(...officialLogsCandidates(process.env));
  const shotCandidates = [DEFAULT_SCREENSHOTS_DIR];

  // 只认"真的有会话目录"的那一层：光判存在会把游戏安装根目录当成日志根，
  // 路径检查全过、界面一句提示没有，监听器却永远读不到会话（用户 2026-12-02）。
  const firstLogsRoot = (list) => {
    for (const p of list) {
      if (!p) continue;
      const hit = resolveLogsRoot(p, dirIo);
      if (hit) return hit.dir;
    }
    return null;
  };

  // 1) 注册表卸载信息 -> 游戏根目录
  const regKeys = [
    'HKEY_LOCAL_MACHINE\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\EscapeFromTarkov',
    'HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\EscapeFromTarkov',
  ];
  for (const key of regKeys) {
    try {
      // stdio 必须写死：execSync 默认把子进程的 stderr **继承给父进程**，
      // 而父进程的 stderr 可能是管道（验收脚本 spawn、无控制台启动器、CI、某些终端）。
      // 管道一断，reg 那边写 stderr 就是 EPIPE —— 未捕获异常会让主进程在启动阶段弹框退出，
      // 症状是"窗口一闪就没了"，极难查（v2.2.0 及以前就潜伏着这个问题）。
      const out = execSync(`reg query "${key}" /v UninstallString`, {
        encoding: 'utf-8', timeout: 4000, stdio: ['ignore', 'pipe', 'ignore'],
      });
      const m = out.match(/UninstallString\s+REG_SZ\s+(.+)/);
      if (m) {
        const raw = m[1].trim().replace(/^"|"$/g, '');
        const root = raw.replace(/[\\/]Uninstall\.exe$/i, '');
        if (root) {
          logsCandidates.push(path.join(root, 'build', 'Logs'), path.join(root, 'Logs'));
          shotCandidates.push(path.join(root, 'build', 'Screenshots'), path.join(root, 'Screenshots'));
        }
      }
    } catch {}
  }
  // 2) Steam / 常见安装位置
  const roots = [
    'C:\\Program Files (x86)\\Steam\\steamapps\\common\\Escape from Tarkov',
    'C:\\Program Files\\Steam\\steamapps\\common\\Escape from Tarkov',
    'C:\\Battlestate Games\\EFT',
    'C:\\Games\\Escape from Tarkov',
  ];
  for (const r of roots) logsCandidates.push(path.join(r, 'build', 'Logs'), path.join(r, 'Logs'));
  const firstExisting = (list) => list.find((p) => {
    try { return fs.existsSync(p); } catch { return false; }
  }) || null;

  return {
    // 全都没找到就返回 null —— 不要再塞一个不存在的默认路径假装设好了，
    // 设置页会显示「需要手动设置」（用户 2026-11-14 明确要求）。
    logsPath: firstLogsRoot(logsCandidates),
    screenshotsPath: firstExisting(shotCandidates) || DEFAULT_SCREENSHOTS_DIR,
  };
}

/** resolveLogsRoot 的注入接口：真实磁盘。单测里换成假目录树。 */
const dirIo = {
  isDir: (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } },
  list: (p) => fs.readdirSync(p),
};

// ---------------------------------------------------------------------------
// 全局快捷键（OCR 查价 / 自动截图开关）
// ---------------------------------------------------------------------------
// 归一化/校验放在 src/hotkey.js（纯函数，有单测）：能认的写法统一成标准写法，
// 认不出的判非法（回退默认键），避免把非法字符串塞给 globalShortcut.register 抛异常。
// 注册结果会广播给设置页 —— 注册失败的唯一症状就是"按了没反应"，必须让它看得见。
//
// 两个键共用同一套注册/回滚/广播逻辑：新键注册不上时把旧键接回去，
// 否则用户改错一次，这个功能就整个没了，还得自己去翻 settings.json。
const HOTKEY_SLOTS = {
  ocrHotkey: { label: 'OCR 查价', now: null, extra: [], prevWant: null, err: null },      // 当前真正注册成功的键（null = 没注册上）
  autoShotHotkey: { label: '自动截图开关', now: null, extra: [], prevWant: null, err: null },
  miniHotkey: { label: '小地图开关', now: null, extra: [], prevWant: null, err: null },
  bigMapHotkey: { label: '大地图', now: null, extra: [], prevWant: null, err: null },
  miniSizeUpHotkey: { label: '雷达变大', now: null, extra: [], prevWant: null, err: null },
  miniSizeDownHotkey: { label: '雷达变小', now: null, extra: [], prevWant: null, err: null },
  fitnessMacroHotkey: { label: '自动健身宏', now: null, extra: [], prevWant: null, err: null },
};

/** F1~F12（归一化后的主键）：按不按 Shift 都算同一个键（用户 2026-12-23） */
function isFunctionHotkeyKey(key) {
  return /^F([1-9]|1[0-2])$/.test(String(key || '').toUpperCase());
}

/** 把 F1~F12 加速键里的 Shift 剥掉（'Shift+F4' → 'F4'），其余原样返回 */
function stripShiftFromFunctionKey(accel) {
  const parts = String(accel || '').split('+').map((s) => s.trim()).filter(Boolean);
  if (!parts.length) return accel;
  if (!isFunctionHotkeyKey(parts[parts.length - 1])) return accel;
  return parts.filter((p) => !/^shift$/i.test(p)).join('+');
}

/**
 * 字母/数字/F1~F12（可带 Shift）加速键解析，给 uiohook 键盘监听用。
 * 只认「无修饰键」或「仅 Shift」：带 Ctrl/Alt/Super 的组合仍走 globalShortcut。
 * F1~F12 无视 Shift；字母/数字按配置决定是否必须按着 Shift（用户 2026-12-23）。
 * @returns {{accel:string, mapKey:string, key:string, needShift:boolean}|null}
 */
function letterAccelParts(accel) {
  const parts = String(accel || '').split('+').map((s) => s.trim()).filter(Boolean);
  if (!parts.length) return null;
  const key = parts[parts.length - 1].toUpperCase();
  if (!/^([A-Z0-9]|F([1-9]|1[0-2]))$/.test(key)) return null;
  let needShift = false;
  for (const p of parts.slice(0, -1)) {
    if (/^shift$/i.test(p)) { needShift = true; continue; }
    return null;
  }
  if (isFunctionHotkeyKey(key)) needShift = false;
  const mapKey = needShift ? `Shift+${key}` : key;
  return { accel: mapKey, mapKey, key, needShift };
}

/**
 * 注册（或换注册）一个全局快捷键。
 * @param {string} name 配置字段名（同时是 HOTKEY_SLOTS 的键、广播的字段名）
 * @param {string} input 用户填的写法（可能不规范）
 * @param {string} defaultAccel 认不出来时回退的默认键
 * @param {Function} action 按下时要干的事
 * @returns {{accel:string, ok:boolean, error:string|null, active:string|null, warn:string}}
 */
function applyHotkey(name, input, defaultAccel, action) {
  const slot = HOTKEY_SLOTS[name];
  let want = normalizeAccelerator(input) || defaultAccel;
  // F1~F12 按不按 Shift 都算同一个键（用户 2026-12-23）：去归一化时剥掉 Shift。
  want = stripShiftFromFunctionKey(want);
  // 先把这个槽位占过的所有组合都放开
  for (const acc of [slot.now, ...(slot.extra || [])]) {
    if (acc) { try { globalShortcut.unregister(acc); } catch {} }
  }
  // 上次若是“游戏前台动态登记”的系统热键，先归还台账；否则换成同一个 F3
  // 时 sync 会以为仍登记着，跳过重新注册。
  if (systemHotkeyLive.get(name)) systemHotkeyLive.set(name, false);
  slot.now = null;
  slot.extra = [];
  slot.mode = null;
  clearLetterHotkey(name);   // 这个槽位以前若是字母监听，一并清掉
  clearMouseHotkey(name);    // 以前若是鼠标侧键监听，也一并清掉
  // 换键后同步状态必须作废：systemHotkeyLive 记的是"旧键现在占着没"，
  // 不清就会让新键一直走不到"注册"那一支（用户 2026-12-07 换键后按不出来）。
  try { systemHotkeyLive.delete(name); } catch {}
  try { systemHotkeyFailLogged.delete(name); } catch {}

  // 鼠标键（中键 / 两个侧键，用户 2026-12-07）：走 uiohook 的 mousedown 监听。
  // globalShortcut 不支持鼠标键，而且它要"吞键"；这里只观察不拦截，
  // 门控和键盘热键同一套（识物=没锁才响应，自动截图开关=游戏/本软件在前台）。
  if (isMouseAccelerator(want)) {
    registerMouseHotkey(name, want, action);
    slot.now = want;
    slot.err = null;
    slot.prevWant = want;
    if (settings && settings[name] !== want) {
      settings = { ...settings, [name]: want };
      saveSettings();
    }
    return { accel: want, ok: true, error: null, active: want, warn: acceleratorAdvice(want) };
  }

  // 单个字母/数字（可带 Shift）：**不能**用 globalShortcut —— 它会把键全局吞掉，
  // 用户在浏览器、聊天框里按 M 就打不出字（用户 2026-11-25）。改走 uiohook：
  // 只观察、不拦截，且只在游戏锁住鼠标时响应，解锁状态让键正常输入。
  // uiohook 没加载成功时退回 globalShortcut（会吞键，但至少热键能用）。
  // 单键（字母/数字/F1~F12）一律走 uiohook：globalShortcut 会全局吞键，
  // 把游戏自己的 F2 截图键也吃了（用户 2026-11-26 实测确认）。
  // 普通键 + Shift 走这里：按键时必须按着 Shift 才匹配（F1~F12 上面的归一化已经无视 Shift）。
  //
  // **大地图例外**（用户 2026-11-26）：塔科夫用 Raw Input，uiohook 这种低级键盘钩子
  // 在游戏里**收不到按键**（实测：只有本软件窗口是焦点时才响应）。
  // 大地图必须在游戏里能用 → 它走 globalShortcut（系统级热键，Raw Input 拦不住）。
  // 代价是 M/F8 这类键被全局接管 —— 它们不是打字键，影响比 F2 小得多。
  // 2026-12-23 定稿（用户）：系统热键（大地图 M / 自动截图 F4 / 小地图 F6）也完全走 uiohook，
  // 不再同时用 globalShortcut 注册 —— globalShortcut 在系统层吞键（RegisterHotKey），
  // 会吃掉游戏需要的按键事件。uiohook 只观察、不拦截，不会吞任何键。
  if (uiohook && letterAccelParts(want)) {
    registerLetterHotkey(name, want, action);
    slot.now = want;
    slot.mode = 'hook';
    slot.err = null;
    slot.prevWant = want;
    // **必须落盘**（用户 2026-12-07：「已经改回 F3，但显示的还是 mouse4」）：
    // 这个分支原来直接 return，settings 里还是旧键 —— 下一次任何广播都会把旧值
    // 推回设置页（看着像"改了没生效"），重启后更是彻底丢掉。
    if (settings && settings[name] !== want) {
      settings = { ...settings, [name]: want };
      saveSettings();
    }
    return { accel: want, ok: true, error: null, active: want, warn: acceleratorAdvice(want) };
  }

  // 其余组合键（带 Ctrl/Alt 等 uiohook 单键监听覆盖不了的，或 uiohook 没加载成功时的兜底）
  // 才走 globalShortcut。
  const combos = [want];

  let ok = false;
  let error = null;
  for (const acc of combos) {
    let one = false;
    try {
      one = globalShortcut.register(acc, action);
    } catch (e) {
      error = (e && e.message) ? e.message : String(e);
    }
    if (!one) continue;
    ok = true;
    slot.mode = 'global';
    if (!slot.now) slot.now = acc;
    else slot.extra.push(acc);
  }
  if (ok) {
    slot.err = null;
    appLog(`[热键] ${slot.label}快捷键已注册：${[slot.now, ...slot.extra].join('、')}`);
  } else {
    slot.err = error || '注册失败（可能被其它程序占用）';
    appLog(`[热键] ${slot.label}快捷键注册失败：${want}（${slot.err}）`);
    const prev = slot.prevWant;
    if (prev && prev !== want) {
      try {
        if (globalShortcut.register(prev, action)) { slot.now = prev; ok = true; slot.err = null; }
      } catch {}
      if (ok) slot.mode = 'global';
    }
  }
  slot.prevWant = want;
  // 落盘的是归一化后的写法：手改配置写成 ctrl+alt+q 也会被纠正成标准写法
  if (settings && settings[name] !== want) {
    settings = { ...settings, [name]: want };
    saveSettings();
  }
  return { accel: want, ok, error: slot.err, active: slot.now, warn: acceleratorAdvice(want) };
}

/** OCR 查价快捷键：注册结果广播给设置页的提示行 */
function applyOcrHotkey(input) {
  const info = applyHotkey('ocrHotkey', input, OCR_HOTKEY_DEFAULT, () => triggerOcrPrice());
  try { broadcast({ ocrHotkey: info }); } catch {}
  return info;
}

/**
 * 快捷键切换自动截图开关。
 * 和设置页那个复选框走同一条路：改配置 → 落盘 → syncAutoShot()（启停 runner）→ 广播，
 * 所以按 F4 之后设置页的勾、状态栏那行都会立刻跟着变，不会出现"勾着但其实没跑"。
 * @returns {boolean} 切换后的状态（true = 已开启）
 */
function toggleAutoShot() {
  const on = !(settings && settings.autoShot && settings.autoShot.enabled);
  settings = { ...settings, autoShot: { ...settings.autoShot, enabled: on } };
  saveSettings();
  syncAutoShot();
  try { broadcast({}); } catch {}
  // 游戏在前台时看不到界面：开/关都给一声确认音（设置里关掉"声音提示"就不响）。
  // 走 raidAlert 这条通道是为了复用渲染层现成的 beep；提示音是**事件**不是状态，
  // 广播完立刻清掉，否则后面每条状态推送都会再响一遍。
  try {
    broadcast({ raidAlert: { kind: on ? 'autoshot-on' : 'autoshot-off', at: Date.now(), remain: 0 } });
  } catch {}
  state.raidAlert = null;
  appLog(`[自动截图] 自动截图已${on ? '开启' : '关闭'}`);
  return on;
}

/** 自动截图开关快捷键：默认 F4，可在设置页改（注册结果同样广播回设置页） */
function applyAutoShotHotkey(input) {
  const info = applyHotkey('autoShotHotkey', input, AUTO_SHOT_HOTKEY_DEFAULT, () => toggleAutoShot());
  // 用户 2026-11-26：把开关热键设成 F2（和游戏截图键同一个）时，
  // 我们模拟按 F2 截图 → 又被自己的热键接住 → 自己触发自己，还吞掉游戏按键。
  try {
    const shotKey = String((settings.autoShot && settings.autoShot.key) || '').toUpperCase();
    if (shotKey && String(want).toUpperCase() === shotKey) {
      appLog(`[热键] 自动截图开关热键和游戏截图键都是 ${want}，两者会互相触发，建议换一个（如 F4）`);
    }
  } catch {}
  try { broadcast({ autoShotHotkey: info }); } catch {}
  return info;
}

/** 小地图开关快捷键：默认 F6，行为等同顶栏「小地图雷达」按钮 */
function applyMiniHotkey(input) {
  const info = applyHotkey('miniHotkey', input, MINI_HOTKEY_DEFAULT, () => toggleMiniVisible());
  try { broadcast({ miniHotkey: info }); } catch {}
  return info;
}

// ---------------------------------------------------------------------------
// 自动健身宏（按住热键 0.5 秒触发）
// ---------------------------------------------------------------------------
let fitnessMacroHelper = null;
let fitnessMacroRunning = false;
let fitnessHoldTimer = null;
let fitnessHoldActive = false;
// 按住多久才触发。用户 2026-11-17："双击 F9 不灵敏，改成按住 F9 半秒"。
const FITNESS_HOLD_MS = 500;
// 宏运行中鼠标移动超过这个距离（DIP）就取消，避免后面几次左键点到别处
// 防误触阈值（用户 2026-12-07）：原来 20px —— 第一段延迟就有 2450ms，
// 手搭在鼠标上、高 DPI、游戏里轻微抖动都能挪过 20px，于是宏在第一次点击前就自己中止了。
// 日志里全是「中止：鼠标移动超过 20px」，用户看到的就是"按了完全没反应"。
// 放到 300px：真去操作鼠标的人一定超过它，手放在鼠标上不动则不会被误判。
const FITNESS_MOVE_CANCEL_PX = 300;
// Esc 取消（用户 2026-12-07：「如果按下了 esc，健身宏应该取消」）。
// 用虚拟键码而不是 uiohook：游戏走 Raw Input，低级钩子在游戏里**收不到按键**，
// 所以只能让助手用 GetAsyncKeyState 读物理键状态（只读、不改系统状态）。
const FITNESS_ESC_VK = 0x1b;
// 轮询间隔：太勤会把助手进程刷满（一次往返几毫秒），太慢取消不及时。
const FITNESS_ESC_POLL_MS = 150;
// 前台瞬时抖动重试（用户 2026-12-21 日志）：游戏窗口失焦/复焦只隔几十毫秒，
// 但助手会在那一刻回 skip:not-foreground，原来一次就中止整段宏。
// 等最多 3 秒，期间游戏回到前台就补上这一步；一直没回来仍按原样中止，不往桌面点。
const FITNESS_FG_RETRY_MS = 3000;
const FITNESS_FG_POLL_MS = 100;
/** 宏运行期间检测到 Esc（轮询或钩子任一来源置位，tick 里统一处理） */
let fitnessEscHit = false;

/**
 * Electron accelerator -> uiohook 键码。健身宏只支持单键（F9 / F10 / A / 1 …），
 * 带修饰键的组合不支持：按住检测要靠 keydown/keyup，组合键容易和游戏/系统冲突。
 * @returns {number|null}
 */
function fitnessHoldKeycode(accel) {
  if (!uiohook || !uiohook.UiohookKey) return null;
  const parts = String(accel == null ? '' : accel).split('+').filter(Boolean);
  if (parts.length !== 1) return null;
  const raw = parts[0];
  const alias = {
    Return: 'Enter', Escape: 'Escape', Space: 'Space',
    Capslock: 'CapsLock', Numlock: 'NumLock', Scrolllock: 'ScrollLock',
    Up: 'ArrowUp', Down: 'ArrowDown', Left: 'ArrowLeft', Right: 'ArrowRight',
    PageUp: 'PageUp', PageDown: 'PageDown', Delete: 'Delete', Insert: 'Insert',
    Home: 'Home', End: 'End', Backspace: 'Backspace', Tab: 'Tab', PrintScreen: 'PrintScreen',
  };
  const num = /^num([0-9])$/i.exec(raw);
  const name = alias[raw] || (num ? `Numpad${num[1]}` : raw);
  const code = uiohook.UiohookKey[name];
  return typeof code === 'number' ? code : null;
}

function clearFitnessHold() {
  if (fitnessHoldTimer) {
    clearTimeout(fitnessHoldTimer);
    fitnessHoldTimer = null;
  }
  fitnessHoldActive = false;
}

/**
 * 中止健身宏（用户 2026-12-07：「如果按下了 esc，健身宏应该取消」）。
 *
 * 两个来源：
 *   ① uiohook 的 keydown —— 本软件是焦点、或游戏跑在窗口模式下能收到；
 *   ② 宏运行时的 GetAsyncKeyState 轮询（见 triggerFitnessMacro 的 pollEsc）——
 *      游戏走 Raw Input，低级钩子在里面收不到按键，只能这样读物理键状态。
 *
 * 顺带把"按住 500ms 待触发"的定时器也掐掉：按住 F9 期间按 Esc，不该再启动。
 */
function cancelFitnessMacro(reason) {
  const wasHolding = !!fitnessHoldTimer;
  if (fitnessHoldTimer) { clearTimeout(fitnessHoldTimer); fitnessHoldTimer = null; }
  fitnessHoldActive = false;
  if (!fitnessMacroRunning) {
    if (wasHolding) appLog(`[健身宏] ${reason || 'Esc'}：取消还没开始的按键`);
    return false;
  }
  fitnessEscHit = true;   // 真正的日志由 tick 统一写（那里才知道为什么中止）
  return true;
}

function ensureFitnessMacroHelper() {
  if (!fitnessMacroHelper) {
    fitnessMacroHelper = createKeyPressHelper({
      log: (msg) => appLog(`[健身宏] ${msg}`),
    });
  }
  return fitnessMacroHelper;
}

function stopFitnessMacro() {
  fitnessMacroRunning = false;
  clearFitnessHold();
  if (fitnessMacroHelper) {
    fitnessMacroHelper.stop();
    fitnessMacroHelper = null;
  }
}

/**
 * 按住热键 0.5 秒后：先按一次 F，再按用户给的 15 个毫秒延迟点左键。
 * 游戏不在前台就整段不跑，避免在桌面/浏览器里乱点。
 */
async function triggerFitnessMacro() {
  if (!settings || !settings.fitnessMacroEnabled || fitnessMacroRunning) return;
  fitnessMacroRunning = true;
  fitnessEscHit = false;
  const helper = ensureFitnessMacroHelper();
  let cancelReason = '';
  try {
    const fg = await helper.gameForeground();
    if (fg !== true) {
      appLog('[健身宏] 游戏不在前台，忽略这次触发');
      return;
    }
    const startPt = screen.getCursorScreenPoint();
    // 等待期间每 50ms 看一眼光标：移动超过阈值就 reject，宏立刻中止。
    // 不能只在两次左键之间检查 —— 单个延迟有 2.4 秒，等完再查已经点下去了。
    //
    // 同一拍顺带轮询 Esc（用户 2026-12-07）：按 Esc 立刻取消，不用等下一次点击。
    let escBusy = false;
    let escCheckedAt = 0;
    const pollEsc = () => {
      const now = Date.now();
      if (escBusy || now - escCheckedAt < FITNESS_ESC_POLL_MS) return;
      escCheckedAt = now;
      escBusy = true;
      Promise.resolve(helper.keyDown(FITNESS_ESC_VK)).then((down) => {
        escBusy = false;
        // 只在宏还在跑的时候认：收尾阶段迟到的回复不该污染下一次
        if (down === true && fitnessMacroRunning) fitnessEscHit = true;
      }).catch(() => { escBusy = false; });
    };
    const waitWithMoveCancel = (ms) => new Promise((resolve, reject) => {
      const t0 = Date.now();
      const tick = () => {
        if (!fitnessMacroRunning) {
          cancelReason = '已停止';
          reject(new Error('fitness-cancelled'));
          return;
        }
        if (fitnessEscHit) {
          cancelReason = '按下了 Esc';
          reject(new Error('fitness-cancelled'));
          return;
        }
        let p;
        try { p = screen.getCursorScreenPoint(); } catch { p = startPt; }
        if (Math.hypot(p.x - startPt.x, p.y - startPt.y) > FITNESS_MOVE_CANCEL_PX) {
          cancelReason = `鼠标移动超过 ${FITNESS_MOVE_CANCEL_PX}px`;
          reject(new Error('fitness-cancelled'));
          return;
        }
        pollEsc();
        if (Date.now() - t0 >= ms) { resolve(); return; }
        setTimeout(tick, 50);
      };
      tick();
    });
    // 游戏临时失焦时等它回来：每 100ms 问一次前台，最久 FITNESS_FG_RETRY_MS。
    // 等待期间照样查 Esc / 鼠标移动 / 宏是否被停，取消条件与正常延迟一致。
    const waitForegroundRetry = () => new Promise((resolve, reject) => {
      const deadline = Date.now() + FITNESS_FG_RETRY_MS;
      const tick = async () => {
        if (!fitnessMacroRunning) {
          cancelReason = '已停止';
          reject(new Error('fitness-cancelled'));
          return;
        }
        if (fitnessEscHit) {
          cancelReason = '按下了 Esc';
          reject(new Error('fitness-cancelled'));
          return;
        }
        let p;
        try { p = screen.getCursorScreenPoint(); } catch { p = startPt; }
        if (Math.hypot(p.x - startPt.x, p.y - startPt.y) > FITNESS_MOVE_CANCEL_PX) {
          cancelReason = `鼠标移动超过 ${FITNESS_MOVE_CANCEL_PX}px`;
          reject(new Error('fitness-cancelled'));
          return;
        }
        pollEsc();
        let fg = false;
        try { fg = await helper.gameForeground(); } catch { fg = false; }
        if (fg === true) { resolve(true); return; }
        if (Date.now() >= deadline) { resolve(false); return; }
        setTimeout(tick, FITNESS_FG_POLL_MS);
      };
      setTimeout(tick, FITNESS_FG_POLL_MS);
    });
    const withForegroundRetry = async (call) => {
      const first = await call();
      if (first !== 'skip:not-foreground') return first;
      appLog(`[健身宏] 游戏暂时不在前台，${FITNESS_FG_RETRY_MS}ms 内等它回来`);
      const back = await waitForegroundRetry();
      return back ? await call() : first;
    };
    appLog('[健身宏] 开始：按 F 再点 15 次左键');
    const ok = await runFitnessMacro({
      // 每一步都记日志（用户 2026-12-07：「其实没开始」）。
      // 原来只在失败时记，导致"F 到底按出去没有"完全查不到 —— 只能靠猜。
      pressF: async () => {
        const r = await withForegroundRetry(() => helper.press('KeyF'));
        appLog(`[健身宏] 按 F：${r}`);
        return r;
      },
      leftClick: async () => {
        const r = await withForegroundRetry(() => helper.leftClick());
        if (r !== 'ok') appLog(`[健身宏] 点左键：${r}`);
        return r;
      },
      delays: settings.fitnessMacroDelays,
      wait: waitWithMoveCancel,
      log: (msg) => appLog(`[健身宏] ${msg}`),
    });
    appLog(`[健身宏] ${ok ? '已完成' : '已中止'}`);
  } catch (e) {
    appLog(`[健身宏] 中止原因：${cancelReason || (e && e.message) || e}`);
  } finally {
    fitnessMacroRunning = false;
  }
}

/** 按住热键：keydown 起 500ms 定时器，keyup 前没满 500ms 就取消 */
function onFitnessKeyDown(keycode) {
  // Esc 取消（用户 2026-12-07）：正在跑、或正等着按住触发，都要停。
  // 放在最前面 —— 后面那些门控（没启用/已触发）都不该挡住"取消"这个动作。
  if (uiohook && uiohook.UiohookKey && keycode === uiohook.UiohookKey.Escape) {
    if (fitnessHoldTimer || fitnessMacroRunning) { cancelFitnessMacro('Esc'); return; }
  }
  if (!settings || !settings.fitnessMacroEnabled || fitnessHoldTimer || fitnessHoldActive) return;
  const want = fitnessHoldKeycode(settings.fitnessMacroHotkey);
  if (want == null || keycode !== want) return;
  fitnessHoldTimer = setTimeout(() => {
    fitnessHoldTimer = null;
    fitnessHoldActive = true;
    triggerFitnessMacro().catch(() => {});
  }, FITNESS_HOLD_MS);
}

function onFitnessKeyUp(keycode) {
  if (!settings || !settings.fitnessMacroEnabled) return;
  const want = fitnessHoldKeycode(settings.fitnessMacroHotkey);
  if (want == null || keycode !== want) return;
  if (fitnessHoldTimer) {
    clearTimeout(fitnessHoldTimer);
    fitnessHoldTimer = null;
  }
  fitnessHoldActive = false;
}

/** 更新健身宏热键状态：不占用 globalShortcut，按住检测走 uiohook */
function applyFitnessMacroHotkey(input) {
  let want = normalizeAccelerator(input) || FITNESS_MACRO_HOTKEY_DEFAULT;
  let keycode = fitnessHoldKeycode(want);
  let warn = acceleratorAdvice(want);
  if (keycode == null) {
    want = FITNESS_MACRO_HOTKEY_DEFAULT;
    keycode = fitnessHoldKeycode(want);
    warn = '健身宏只支持单键（如 F9），已回退 F9';
  }
  if (settings && settings.fitnessMacroHotkey !== want) {
    settings = { ...settings, fitnessMacroHotkey: want };
    saveSettings();
  }
  const slot = HOTKEY_SLOTS.fitnessMacroHotkey;
  slot.now = settings && settings.fitnessMacroEnabled ? want : null;
  slot.err = null;
  if (!settings || !settings.fitnessMacroEnabled) {
    clearFitnessHold();
    stopFitnessMacro();
    const info = {
      accel: want, ok: false, error: null, active: null,
      warn, disabled: true,
    };
    try { broadcast({ fitnessMacroHotkey: info }); } catch {}
    return info;
  }
  const info = { accel: want, ok: true, error: null, active: want, warn, disabled: false };
  try { broadcast({ fitnessMacroHotkey: info }); } catch {}
  return info;
}

/**
 * 图例单类倍率是否合法：只认 0.5 / 1 / 2 / 3 / 4（用户 2026-11-15 追加 0.5x）。
 * 手改配置写 7、写 "abc"、写 -1 一律丢掉。
 */
function isGroupScale(n) {
  return n === 0.5 || (Number.isInteger(n) && n >= 1 && n <= 4);
}

let pendingGameDirDetect = false;
function loadSettings() {
  const defaults = {
    // 全新安装时日志目录留空：先按 detectGameDirs() 轮询，全都没有就保持空，
    // 设置页显示「需要手动设置」。截图目录按用户要求固定给 Documents 下那个。
    logsPath: '',
    // 「自动获取」游戏日志目录（用户 2026-12-23）：默认开。开着时启动/目录失效会自动探测；
    // 探测失败自动关闭，用户手动换目录也会自动关闭（之后不再自动纠正用户选的路径）。
    autoLogsPath: true,
    screenshotsPath: DEFAULT_SCREENSHOTS_DIR,
    // OCR 查价快捷键（Electron accelerator 写法，设置页可改）
    ocrHotkey: OCR_HOTKEY_DEFAULT,
    // 小地图雷达**总开关**（用户 2026-11-21）：关掉后 miniVisible / 快捷键 / 自动居中 /
    // 匹配自动打开全部失效。默认开，老用户升级后行为不变。
    miniRadar: true,
    miniVisible: true,    // 「显示小地图」：默认启用，启动就挂在桌面上
    miniSize: 220,               // 雷达窗口边长（DIP，180~560；设置页可调，改动即时生效）
    // 雷达形状（用户 2026-11-22）：circle = 圆形（默认）| square = 方形
    miniShape: 'circle',
    miniAutoCenter: true,        // 定位后自动居中到玩家（用户 2026-11-15 要求恢复这个开关）
    miniScale: 1.0,
    miniPos: null,               // 小地图悬浮窗位置 {x,y}（拖动后自动记忆）
    // 小地图固定显示在哪个显示器（用户 2026-11-26：多显示器场景）。
    // null = 跟随窗口位置；填显示器 id = 固定在这个屏
    miniDisplayId: null,
    miniOpacity: 0.8,            // 雷达整体透明度（默认"有一点点透明"）
    miniRotate: false,           // 雷达是否随角色朝向旋转（默认 false = 固定地图方向）
    // 点击穿透固定开启（设置项 2026-11-15 删除）：雷达不挡游戏鼠标，右下角「解锁」小条仍可临时恢复操作
    miniClickThrough: true,
    // 定时自动截图（默认关）：按配置的间隔替你按一次游戏截图键，
    // 让游戏写出带坐标的截图 -> 定位/轨迹持续刷新。按键可配置（游戏内改过截图键就填那个）
    autoShot: {
      enabled: true,
      intervalSec: 15,          // 1~600 秒
      key: 'F2',                // 键名用 DOM e.code 那套写法（PrintScreen / F12 / KeyP …）
    },
    // 自动截图开关的全局快捷键（Electron accelerator 写法，默认 F4，设置页可改）
    autoShotHotkey: AUTO_SHOT_HOTKEY_DEFAULT,
    // 小地图雷达开关的全局快捷键（默认 F6）
    miniHotkey: MINI_HOTKEY_DEFAULT,
    // 大地图（用户 2026-12-07）：改回 M，走「普通按键 + 只在操作角色时占用」——
    // 鼠标锁着（正在操作人物）时才 globalShortcut 抢下 M，解锁立刻还回去，
    // 这样在浏览器/聊天框里按 M 还是正常打字。
    bigMapHotkey: 'F7',
    // 大地图总开关（用户 2026-12-21，默认开）：关掉后 F7 和顶栏按钮都不开图
    bigmapEnabled: true,
    // 2026-12-01 移除 bigmapOnlyWhenLocked（用户：「这个设置去掉，不生效」）：
    // 曾经的「仅在操作人物时打开大地图」在无边框/窗口模式下鼠标一直是锁的，
    // 判定不可靠，留着只会让人以为按了没反应。现在 F7 任何时候都能开。
    // 大地图常驻（用户 2026-12-01，默认关）：
    // 勾上后大地图窗口建一次就留着，再按 F7 只是 show/hide，不再重建页面。
    // 实测（`npm start -- --bigmap-bench`，2560x1440）：按下到"地图真正可用"从 371ms → 12ms，
    // 代价是常驻一个渲染进程（约 +200MB）。默认关 = 保持老行为（关窗即释放）。
    bigmapResident: false,
    // 雷达大小快捷调节（用户 2026-11-23）：默认小键盘的 - 和 +，一次 20px
    miniSizeUpHotkey: '=',
    miniSizeDownHotkey: '-',
    // 底图模式（用户 2026-11-24）：'svg' 抽象图（默认）| 'tiles' 卫星图
    mapRenderMode: 'svg',
    // 雷达大小快捷键（= / -）总开关（用户 2026-11-24）：可能和游戏按键冲突，给个关掉的入口。
    // 2026-11-25 用户要求改成**默认关**：= / - 先还给系统/游戏，需要的人自己去设置里勾。
    miniSizeHotkeys: false,
    // 自动健身宏（默认关）：双击热键 -> 按 F + 15 次左键
    fitnessMacroEnabled: false,
    fitnessMacroHotkey: FITNESS_MACRO_HOTKEY_DEFAULT,
    fitnessMacroDelays: [...FITNESS_MACRO_DELAYS],
    mapOpacity: 1.0,
    rotateWithHeading: false,
    followPlayer: true,
    showAllMarkers: false,      // 表层显示全部标记
    // 上次看的那张图（用户 2026-11-21：「每次打开地图默认是上一次开启的地图，
    // 如果是第一次打开那么就放中心区」）。空串 = 没打开过，启动时落到中心区。
    lastMapId: '',
    // 其它楼层的标记怎么处理：all=全显示（老行为）| ghost=虚线淡显 | hide=隐藏。
    // showAllMarkers 是它的老写法（true=all / false=hide），两者在 loadSettings 里对齐。
    offFloorStyle: 'ghost',
    autoFloor: true,            // 自动切换地图图层
    // 关闭主窗口时最小化到系统托盘而不是退出（用户 2026-11-24，默认关：不改变现有行为）
    minimizeToTray: false,
    sound: true,                // 声音提示（只用于战局：开始匹配 / 匹配到了 / 进图倒计时最后几秒）
    alertLeadSec: 3,            // 进图倒计时"最后几秒"开始提示（1~10 秒）
    // 自动更新（用户 2026-12-01）：启动后台查一次 GitHub Release，有新版本就提示。
    // 这是本项目**唯一**的联网行为，所以必须能关 —— 关了就连检查请求都不发。
    autoUpdateCheck: true,
    // 是否接收预发布版本（版本号带 -beta / 测试版 这类后缀）。
    // 默认关：普通用户只该收到正式版；作者自己调试时可在设置里打开。
    autoUpdatePrerelease: false,
    // 上次检查的时间（只用于日志/诊断；不再阻止下次开机检查，避免一重启就漏过新版本）
    lastUpdateCheckAt: '',
    // 用户点了「忽略，不再提示」的那个版本号（用户 2026-12-20）。
    // 只忽略这一个版本：下一版发布后仍会弹窗提醒；旧存档没有这个字段 -> 空串。
    ignoredUpdateVersion: '',
    // 功能开关（用户 2026-11-26）：识物默认开、低性能默认关。
    // ocrEnabled 关掉后：不初始化 PaddleOCR 常驻服务、F3 查价不工作、资料库后台刷新也停
    // （省约 300MB 内存）。
    ocrEnabled: true,
    // 只在塔科夫运行时才安装全局键鼠钩子（用户 2026-12-20）：默认关 = 跟原来一样，启动就装、
    // 退出才卸。勾上后不先开游戏就不装钩子（修复「软件先开、游戏后开，进对局闪退」）。
    hookOnlyWhenGameRunning: false,
    // 软件缩放倍率（用户 2026-11-26）：1 = 100%。只缩放主窗口，小地图不受影响
    uiScale: 1,
    // 开始匹配自动打开地图、一局结束自动最小化（默认关：会动窗口，交给用户自己决定）
    autoShowMap: true,
    // 三狗追踪提醒（用户 2026-11-22）：**只做 PVE**（PVP/PVPS 明确不做）。
    // 开始匹配/进图时，若 eftarkov 追踪网站最近 3 次上报里有这张图，就响一声并弹提示。
    goonAlert: true,
    autoDeleteScreenshots: true, // 自动删除截图文件
    // 游戏模式（用户 2026-11-12 两条要求一起落地）：
    //   "默认模式最好改为 PVE" + "PVP和PVPS日志识别" —— 出厂档位是 `auto`（读日志），
    //   **日志认不出时才回退 DEFAULT_MODE='pve'**（src/game-mode.js 唯一来源）。
    //   明确锁过 pve/regular/pvps 的以手动档为准；设置页最上面那排按钮随时可锁。
    //   真实日志实测（183 个会话）：`Session mode: Pve`(179) / `Regular`(3) / `PvpSeason`(2)，
    //   `PvpSeason` 就是赛季，不用猜网关。
    // 注意网关**不可靠**：赛季会话的主网关可能是 gw-pvp（312 次）而赛季网关只有 28 次；
    // PVE 会话的主网关反而可能是 gw-pvp-season（466 次）。所以 Session mode 才是主证据。
    gameMode: 'auto',
    gameModeDefaultRev: 0,      // 老存档一次性迁移标记（见 loadSettings），别删
    markerScale: 0.5,           // 标记大小乘数
    // 图例里单独调的倍率（用户 2026-11-15）：marker group key -> 1~4。没调过的类不出现。
    markerGroupScales: {},
    // 图例「目标物品」（用户 2026-12-09）：{id, name}，null = 没选。选了就把所有能刷它的
    // 点位用特殊图标标出来（见 renderer/common/map-view.js 的 setWantedItem）。
    wantedItems: [],
    // 图例项折叠状态（用户 2026-12-09：「记住图例项是展开还是收起」）：被折叠的大类 id 列表。
    // 图例是每次重画都重建 DOM，所以折叠状态必须落在配置里，否则一刷新全展开。
    legendCollapsed: [],
    markerMinSize: 4,           // 图标最小像素（缩小时图标不低于此，避免看不见）
    markerMaxSize: 13,          // 图标最大像素（放大时图标不超过此，避免挡完地图）
    labelScale: 0.8,            // 地名文字大小乘数
    markerLabelScale: 1,        // 图标名字大小乘数（「SCAV营地（合作撤离点）」这种）
    // 图例开关的出厂值：跟着日常用法走 —— 默认只留"找东西用得上"的几类
    // （保险箱/锁门/BTR 站/任务区域/队友/轨迹/标注），其余一律关掉，
    // 免得新装好的地图一打开就是一片图标海，什么都看不见。
    // 老存档没有这两项 → 由渲染层按"全部开启"兜住；这里只影响全新安装。
    markerToggles: {
      // 用户 2026-11-15：全新安装默认就把撤离点全打开（含名字），新图打开就能看到出口
      // 出生点拆成 PMC / Scav / 共用三类（2026-11-30），默认仍全部关着
      spawn_pmc: false, spawn_scav: false, spawn_all: false,
      boss: false, extract_shared: true, transit: true,
      extract_scav: true, label: false,
      'loot:medbag-smu06': false, 'loot:medcase': false, 'loot:wooden-ammo-box': false,
      switch: false, hazard: false, weapon: false,
      'loot:pc-block': false, 'loot:drawer': false, 'loot:technical-supply-crate': false,
      'loot:pmc-body': false, 'loot:dead-scav': false, 'loot:duffle-bag': false,
      'loot:weapon-box': false, 'loot:wooden-crate': false, 'loot:toolbox': false,
      'loot:grenade-box': false, 'loot:buried-barrel-cache': false,
      'loot:civilian-body': false, 'loot:jacket': false, 'loot:ration-supply-crate': false,
      'loot:ground-cache': false, 'loot:medical-supply-crate': false,
      'loot:safe': true, 'loot:shturmans-stash': false,
      // 散落物资 2026-12-09 改成"图例里一类物品一行"（loose:<类型名>，键是按图动态的），
      // 整组的默认开关仍然是 `loose`：具体类型没有自己的键时都跟着它（见 map-view 的 #off）。
      loose: false, 'eftarkov:label': false, extract_pmc: true,
      lock: true, btrStop: true,
      'quest:zone': true, 'quest:spot': true,
      player: true, trail: true, anno: true,
      'loot:cash-register': false, 'loot:plastic-suitcase': false,
      'loot:scav-body': false,
      'loot:lab-technician-body': false,
      'loot:medbag': false, 'loot:bank-cash-register': false,
    },
    // 图例大类的"文字"开关：默认只给撤离点写字（地图上的字越少越好认）
    labelToggles: {
      'g-loot': false, 'g-hazard': false,
      'g-access': false, 'g-threat': false, 'g-extract': true,
    },
    // 任务侧边栏：勾选的任务 id + 面板状态（由渲染层管理，这里只给默认值）
    quests: {
      // 进度按模式分开存（用户 2026-11-12："PVPS，PVP，PVE的任务和藏身处等级分开处理"）。
      // 三套模式 = 三份独立存档：赛季角色和常规角色的任务进度毫无关系，
      // 混在一起就会出现"我在 PVE 做完了，切回 PVP 也画成已完成"。
      // UI 偏好（open / 筛选 / 透明度 / 视图…）仍然共享，见下面。
      byMode: {
        regular: { checked: [], done: [], doneSkip: [], ignored: [] },
        pve: { checked: [], done: [], doneSkip: [], ignored: [] },
        pvps: { checked: [], done: [], doneSkip: [], ignored: [] },
      },
      open: true,               // 面板是否展开
      // 三个筛选的出厂值：**一个都不选**（用户 2026-11-11："软件默认任务过滤应该是一个不选"）。
      // 以前 本图/有地点/已勾选 全开，新装打开就是"还没有勾选任何任务"的空列表，
      // 用户根本看不到任务库长什么样，还以为数据没加载。
      mapOnly: false,           // 只看当前地图
      locationOnly: false,      // 只看有地点的
      checkedOnly: false,       // 只看已勾选
      taskColors: false,        // 同图多个已勾选、有地点的任务分色（默认关）
      logSync: true,            // 日志识别任务：自动同步任务栏/任务线（默认开）
      // 「日志识别任务」开启前的风险提示进度：seen = 弹过几次（最多 3 次），never = 点过「不再提示」。
      // 转生过的账号 / 日志被清过，识别结果会错或不全（用户 2026-11-20）。
      logSyncNotice: { seen: 0, never: false },
      // 转生切点（用户 2026-11-22）：模式 -> 时间戳，早于它的日志通知一律不认。
      // 只有用户点了弹窗里的「删除」才会写，见 src/prestige.js 与 rebuildQuestLogProgress。
      logCutoff: {},
      filtersRev: 2,            // 上面三个筛选的默认值版本（老存档由 loadSettings 一次性迁移，见那里）
      showKill: false,          // 显示击杀/刷怪区（默认关：区域很大很糊）
      showDone: false,          // 只看已完成的任务（默认关 = 这类不进列表；开了列表里就只剩这一类）
      peerCheckedOnly: false,   // 只看队友勾选的（房间共享的勾选）
      trader: '',               // 商人过滤（空 = 全部）
      levelMax: 0,              // 等级上限（0 = 不限）
      opacity: 0.48,            // 任务区域透明度（区域多边形 + 任务物品刷新点圈）
      carryOpen: true,          // 底栏「本图要带」汇总条是否展开
      // 任务线（questline）：done = 已完成的环节 id（手动勾的 + 从截图勾选推断的），
      // doneSkip = 手动取消过的（挡住自动推断）。done 同时用于 OCR 浮窗过滤已做完的任务需求。
      // **这三个和 checked 一样按模式分开存**（见上面 byMode），这里是共享的视图状态。
      showIgnored: false,       // 勾上 = 把「不想做/失败」的任务也放出来并单独置顶（默认关 = 这类不进列表；和 showDone 同一套逻辑）
      lineExpanded: [],         // 展开的任务线 id
      lineAutoHide: true,       // 自动隐藏已完成（整条线做完就整条收起）
      lineSingle: false,        // 是否显示只有一步的孤立任务线
      lineView: 'list',         // 任务线弹窗的视图：'list' 列表（默认，逐条打勾）/ 'graph' 连线图
      collapsedGroups: [],      // 上次折叠起来的任务分组（商人 / 未完成 / 已完成 / 忽略）；剧情与藏身处按用户要求每次默认收起，不记
    },
    // 剧情面板（storyline）：勾选过的步骤 `${storyId}:${objId}`，跨会话保留 —— 出厂为空
    // choices：路线选择 `${storyId}:${objId}` -> 选项 value（和原站按钮一样可切换）
    story: {
      // 剧情进度按模式分开存（renderer/map.js 的 loadStoryByMode）；
      // 老存档只有下面这两个全局字段，加载时会复制到三个模式。
      checked: [],
      choices: {},
      byMode: {},
    },
    // 藏身处设施等级（设置页「藏身处设施等级」）：normalizedName -> 当前等级（0/缺省 = 没建）。
    // OCR 查价浮窗只提示"还没建到的那一级"要什么材料，已建好的不再刷屏。
    // **按模式分开**（用户 2026-11-12）：PVE 的藏身处是另起炉灶的，和 PVP 进度没关系。
    hideoutLevelsByMode: { regular: {}, pve: {}, pvps: {} },
    // 收集清单里玩家手动记的"已有数量"（地图收集窗口 + OCR 查价浮窗共用一份）。
    // 按模式分开，和任务/藏身处进度同口径；{ itemId: { have, firHave, done } }
    collectCounts: { regular: {}, pve: {}, pvps: {} },
    // 本机房间服务端（设置页「启动服务端」）：打包后没有 node/npm，
    // 由主进程内嵌跑 server/server.js，让用户点一下就能自己开房
    serverAutoStart: false,     // 开机自动起服务端（默认关：绝大多数人只是客户端）
    serverPort: 8787,           // 服务端监听端口（默认值与 server/server.js 一致）
    serverListen: 'all',        // all = 局域网/EasyTier；loopback = 只给本机 SakuraFrp 等隧道
    serverPublicUrl: '',        // 给朋友的入口（LAN/EasyTier IP 或穿透域名:远程端口）
    // 房间联机（v2.0）：默认**不联机**，什么都不填时一行网络代码都不会执行
    room: {
      enabled: false,           // 总开关
      url: '',                  // 服务器地址（IP 或域名，可带端口/协议）
      port: 8787,
      roomId: '',               // 房间号（你们自己商量的暗号）
      pass: '',                 // 口令（可空）
      nick: '',                 // 昵称（地图上用第一个字 + 箭头）
      peerId: '',               // 身份标识（自动生成，用来固定颜色与图例开关）
      sharePos: true,           // 共享我的定位
      shareAnno: true,          // 共享我的标注
      shareQuests: true,        // 共享我勾选的任务（服务端支持能力协商时才发）
    },
  };
  let merged = defaults;
  try {
    const raw = readJsonFile(SETTINGS_FILE);
    merged = {
      ...defaults,
      ...raw,
      markerToggles: { ...defaults.markerToggles, ...(raw.markerToggles || {}) },
      labelToggles: { ...defaults.labelToggles, ...(raw.labelToggles || {}) },
      room: { ...defaults.room, ...(raw.room || {}) },
      autoShot: { ...defaults.autoShot, ...(raw.autoShot || {}) },
    };
  } catch {}
  // 身份标识第一次用的时候生成一次就固定下来：换房间/重连/重启后颜色和图例勾选不会跳
  if (!/^[A-Za-z0-9_-]{4,40}$/.test(String(merged.room.peerId || ''))) {
    merged.room.peerId = randomPeerId();
  }
  // 自动截图：手改坏/老存档没有的字段要能兜住（键名不合法 -> 回默认键，间隔夹到 5~600）
  {
    // 单键和组合键（Ctrl+Shift+P）都走 normalizeKeyCombo：认不出来才回默认
    const key = normalizeKeyCombo(merged.autoShot.key);
    if (!key) {
      appLog(`[设置] 自动截图按键不合法（${merged.autoShot.key}），已改回默认 ${defaults.autoShot.key}`);
      merged.autoShot.key = defaults.autoShot.key;
    } else {
      merged.autoShot.key = key;
    }
    merged.autoShot.intervalSec = clampIntervalSec(merged.autoShot.intervalSec);
  }
  // 全局快捷键（OCR 查价 / 自动截图开关）：老存档没有这些字段 -> 默认；
  // 手改坏（空串/两个主键/裸字母拼错）-> 默认，并把原文记进日志方便排查
  for (const [field, def] of [
    ['ocrHotkey', defaults.ocrHotkey],
    ['autoShotHotkey', defaults.autoShotHotkey],
    ['miniHotkey', defaults.miniHotkey],
    ['fitnessMacroHotkey', defaults.fitnessMacroHotkey],
    ['bigMapHotkey', defaults.bigMapHotkey],
    ['miniSizeUpHotkey', defaults.miniSizeUpHotkey],
    ['miniSizeDownHotkey', defaults.miniSizeDownHotkey],
  ]) {
    const accel = normalizeAccelerator(merged[field]);
    if (!accel) {
      if (merged[field] != null && merged[field] !== '') {
        appLog(`[设置] ${field} 的值不合法（${merged[field]}），已改回默认 ${def}`);
      }
      merged[field] = def;
    } else {
      merged[field] = accel;
    }
  }
  // 「忽略这个版本的更新提示」：只认字符串版本号并去空白；手改坏/老存档 -> 空串
  merged.ignoredUpdateVersion = typeof merged.ignoredUpdateVersion === 'string'
    ? merged.ignoredUpdateVersion.trim()
    : '';
  // 大地图快捷键（2026-12-13 用户要求）：默认从 M 改回 F7。
  //
  // 当年 12-07 从 F7 改到 M 时留了一条"老存档 F7 → M"的一次性迁移，现在方向反了，
  // 那条迁移必须**删掉**：留着的话，凡是还存着 F7 的存档（= 从没自己改过的人）
  // 每次启动都会被强行改回 M，新默认等于白设。
  // 用户自己改过的键（M、F8、鼠标侧键……）存在 settings 里，不受影响。
  // 旧的 bigMapHotkeyMigratedToM 标记留在存档里不动 —— 删了没有意义，也不会再被读。
  // 健身宏开关：老存档没有这个字段 -> 默认关；手改字符串也按布尔处理
  merged.fitnessMacroEnabled = merged.fitnessMacroEnabled === true;
  merged.fitnessMacroDelays = normalizeFitnessDelays(merged.fitnessMacroDelays);
  // 其它楼层的标记怎么画：认不出来的值回默认；老存档只有 showAllMarkers 的按它推导
  {
    const style = merged.offFloorStyle;
    if (style !== 'ghost' && style !== 'hide' && style !== 'all') {
      merged.offFloorStyle = merged.showAllMarkers === false ? 'hide' : 'all';
    }
    // 两个字段永远保持一致：雷达和一堆老代码还在读 showAllMarkers
    merged.showAllMarkers = merged.offFloorStyle === 'all';
  }
  // 图例单独倍率：只认 1~4 的整数（手改配置 / 老存档带脏值都兜住）
  {
    const src = merged.markerGroupScales;
    const clean = {};
    if (src && typeof src === 'object') {
      for (const [k, v] of Object.entries(src)) {
        const n = Number(v);
        if (isGroupScale(n)) clean[k] = n;
      }
    }
    merged.markerGroupScales = clean;
  }
  // 目标物品（图例里搜"我正在找的东西"）：数组 [{id,name,on}]，脏值一律过滤掉。
  // 老配置是单件 wantedItem —— 读的时候直接迁移成一条，别让用户之前选的物品消失。
  {
    const src = merged.wantedItems;
    const list = [];
    const seen = new Set();
    if (Array.isArray(src)) {
      for (const x of src) {
        if (!x || typeof x !== 'object' || typeof x.id !== 'string' || !x.id || seen.has(x.id)) continue;
        seen.add(x.id);
        list.push({ id: x.id, name: String(x.name || x.id), on: x.on !== false });
      }
    }
    const w = merged.wantedItem;
    if (!list.length && w && typeof w === 'object' && typeof w.id === 'string' && w.id) {
      list.push({ id: w.id, name: String(w.name || w.id), on: true });
    }
    merged.wantedItems = list;
    merged.wantedItem = null;
  }
  // 图例折叠状态：只收字符串、去重、限长（手改坏配置不至于让图例整块不弹）
  {
    const src = merged.legendCollapsed;
    merged.legendCollapsed = Array.isArray(src)
      ? [...new Set(src.filter((k) => typeof k === 'string' && k).slice(0, 200))]
      : [];
  }
  // 本机服务端端口：手改坏/超范围一律夹回 1~65535（0 是"随便挑一个"，只有测试会用到）
  {
    const n = Math.round(Number(merged.serverPort));
    merged.serverPort = Number.isFinite(n) && n >= 1 && n <= 65535 ? n : defaults.serverPort;
    merged.serverAutoStart = !!merged.serverAutoStart;
    merged.serverListen = merged.serverListen === 'loopback' ? 'loopback' : 'all';
    merged.serverPublicUrl = String(merged.serverPublicUrl == null ? '' : merged.serverPublicUrl).trim();
  }
  // 战局提示音"最后几秒"：手改坏/老存档没有这个字段都要兜住（夹到 1~10）
  {
    const n = Math.round(Number(merged.alertLeadSec));
    merged.alertLeadSec = Number.isFinite(n)
      ? Math.max(MIN_LEAD_SEC, Math.min(MAX_LEAD_SEC, n))
      : defaults.alertLeadSec;
  }
  // 雷达窗口大小：老存档没有这个字段 -> 300；手改坏/超范围一律夹回可用区间
  merged.miniSize = clampMiniSize(merged.miniSize, defaults.miniSize);
  merged.miniShape = merged.miniShape === 'square' ? 'square' : 'circle';
  // 一次性标记（2026-11-12）：2.6.4 曾把出厂 `auto` 直接搬成 `pve` 锁定，
  // 结果日志里明明写着 `Session mode: PvpSeason` 也显示 PVE —— 用户要的是
  // "日志能识别 PVP / PVPS，读不到才默认 PVE"。把被搬过的存档改回 `auto`：
  // auto 的兜底本来就是 PVE，界面观感不变，但恢复日志识别能力。
  // rev=2 之后用户手动锁的 pve 不会被再动。
  if (merged.gameModeDefaultRev !== 2) {
    const wasMigrated = merged.gameModeDefaultRev === 1 || merged.gameMode === 'pve';
    merged.gameModeDefaultRev = 2;
    if (wasMigrated && merged.gameMode === 'pve') merged.gameMode = 'auto';
  }
  // 一次性迁移：0.18 是"每个任务一个颜色 + 实心圆点"时代的老默认值，现在任务标记
  // 统一成图例的橘色半透明样式。只搬"恰好还是老默认"的存档，
  // 用户自己调过的数值（0.20/0.30…）不动。
  if (merged.quests && Number(merged.quests.opacity) === 0.18) merged.quests.opacity = defaults.quests.opacity;
  // 一次性迁移：任务侧边栏那三个筛选（本图 / 有地点 / 已勾选）的出厂值改成"一个都不选"。
  // 光改 defaults 对老存档没用 —— settings.json 存的是整份合并结果，三个键早就写进去了
  // （上一版出厂值全是 true）。用 filtersRev 标记只搬一次：搬完用户自己勾的会保留。
  // 逻辑在 src/quest-filters.js（纯函数，能单测）。
  merged.quests = migrateQuestFilters(merged.quests, defaults.quests);
  // 藏身处设施等级：只认 { normalizedName: 1~10 的整数 }。0 / 空 = 没建，不存（省得配置里一堆 0）。
  // 手改坏的键值一律丢掉 —— 反正过滤逻辑对认不出来的键是"不生效"，不会因此少提示。
  // **每个模式各洗一遍**（用户 2026-11-12 要求 PVP/PVE/PVPS 分开）。
  {
    const raw = merged.hideoutLevelsByMode;
    const out = {};
    for (const mode of ['regular', 'pve', 'pvps']) {
      const one = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw[mode] : null;
      const clean = {};
      if (one && typeof one === 'object' && !Array.isArray(one)) {
        for (const [k, v] of Object.entries(one)) {
          if (!/^[a-z0-9-]{2,40}$/i.test(String(k))) continue;
          const n = Math.round(Number(v));
          if (!Number.isFinite(n) || n <= 0) continue;
          clean[k] = Math.min(10, n);
        }
      }
      out[mode] = clean;
    }
    merged.hideoutLevelsByMode = out;
  }
  // 存下来的日志目录可能"存在但不是日志根"（选成了游戏根目录 / build 目录），
  // 也可能盘符变了。**先纠正再判存在** —— 否则路径存在就永远不会触发下面的兜底探测，
  // 用户只会看到"路径填着呢，但什么数据都没有"（用户 2026-12-02 的实际症状）。
  // 「自动获取」关掉后不再自动纠正用户手动选的路径（用户 2026-12-23）。
  merged.autoLogsPath = merged.autoLogsPath !== false;
  if (merged.autoLogsPath !== false) merged.logsPath = fixLogsPath(merged.logsPath, '启动');
  // 配置中的目录无效时，自动探测游戏目录兜底
  const exists = (p) => { try { return !!p && fs.existsSync(p); } catch { return false; } };
  if (!exists(merged.logsPath) || !exists(merged.screenshotsPath)) {
    // detectGameDirs() 会同步探测 16 条盘符路径 + 两次 execSync 查注册表（各 4 秒超时），
    // 慢盘/断网盘/杀软机器上能把启动卡死几十秒（2026-12-15 白屏排查）。
    // 这里只登记待探测，主窗口建好后再跑；探测不到就保持空，设置页统一提示手动设置。
    pendingGameDirDetect = true;
    if (!exists(merged.logsPath)) merged.logsPath = '';
  }
  // 路径存在但不是日志根（选了游戏根 / build）：自动获取开着就再探一次
  if (merged.autoLogsPath !== false && merged.logsPath && !resolveLogsRoot(merged.logsPath, dirIo)) {
    pendingGameDirDetect = true;
  }
  return merged;
}

/**
 * 把已经存下来的 logsPath 纠正到真正的日志根（用户 2026-12-02）。
 *
 * 老存档里可能是游戏安装根目录、build 目录，甚至盘符已经变了（游戏搬过家）。
 * 启动、换目录、探测三条路都要过一遍，否则用户得自己发现"路径存在但没数据"。
 *
 * @param {string} cur 存下来的路径
 * @param {string} why 纠正原因（只用于日志）
 * @param {object} [io] 注入的磁盘接口（单测用），默认真实磁盘
 * @returns {string} 纠正后的路径；认不出来就原样返回，交给界面去提示
 */
function fixLogsPath(cur, why, io = dirIo) {
  cur = String(cur == null ? '' : cur).trim();
  if (!cur) return '';
  const hit = resolveLogsRoot(cur, io);
  if (!hit) return cur;                     // 认不出来：保持原样，别乱改
  if (hit.dir === cur) return cur;          // 已经是日志根（原样返回，免得来回跳）
  appLog(`[日志] 游戏日志目录已自动纠正（${why}）：${cur} → ${hit.dir}`);
  return hit.dir;
}

// ---- 配置落盘：合并 + 异步（**不要在 IPC 处理里同步写盘**）----
// 踩过的坑：以前这里是 `fs.writeFileSync`。而 `config:set` 是"勾选任务 / 切筛选 / 开合任务面板 /
// 拖透明度 / 开关图例"**每一次交互**都会走的路径，配置又落在用户选的盘上（G:\… 机械盘、
// 网络盘、或者被杀软实时扫描），一次同步写盘能把主进程卡几百毫秒到一秒。
// 主进程一卡，整个窗口的鼠标键盘事件全排队 —— 用户看到的就是"点一下，整台机器像卡死一秒，
// 然后自己好了"（而且跟点哪儿、雷达开不开都没关系）。
// 现在：同一轮里的多次改动合并成一次；写盘走异步 API（在线程池里做），事件循环永远不被挡住。
let settingsSaveTimer = null;
let settingsSaving = false;
let settingsDirty = false;
const SETTINGS_SAVE_DELAY = 80; // 合并窗口：连点几下只落一次盘

function settingsBody() {
  try { return JSON.stringify(settings, null, 2); } catch { return null; }
}

function scheduleSettingsSave() {
  if (settingsSaveTimer || settingsSaving) return;
  settingsSaveTimer = setTimeout(settingsPump, SETTINGS_SAVE_DELAY);
  // 别让这个定时器拖住进程退出（退出前有 flushSettingsSync 兜底）
  if (settingsSaveTimer.unref) settingsSaveTimer.unref();
}

async function settingsPump() {
  settingsSaveTimer = null;
  if (settingsSaving || !settingsDirty) return;
  settingsDirty = false;
  const body = settingsBody();
  if (body == null) return;
  settingsSaving = true;
  try { await fs.promises.writeFile(SETTINGS_FILE, body); } catch {}
  settingsSaving = false;
  // 写这一份的期间又改过：再排一次，保证"最后一次状态"一定落盘
  if (settingsDirty) scheduleSettingsSave();
}

function saveSettings() {
  settingsDirty = true;
  // 配置改了：下一次广播必须带上完整 config（否则渲染层会一直沿用旧设置）。
  // 用 var 声明见下面的说明，这里只保证赋值不抛。
  configDirty = true;
  scheduleSettingsSave();
}

/** 退出兜底：把还没落盘的改动同步写一次（这时候已经不在乎阻塞了） */
function flushSettingsSync() {
  if (settingsSaveTimer) { clearTimeout(settingsSaveTimer); settingsSaveTimer = null; }
  if (!settingsDirty) return;
  settingsDirty = false;
  const body = settingsBody();
  if (body != null) { try { fs.writeFileSync(SETTINGS_FILE, body); } catch {} }
}

// ---- 卡顿探针：主进程事件循环一旦被同步调用拖住，整个窗口的鼠标键盘都会排队 ----
// 只在真的卡了（>300ms）时往 app.log 写一行，平时完全静默。
// 有这一行就能立刻分清"主进程卡"还是"渲染层卡"，不用再靠猜。
const LAG_TICK_MS = 500;
const LAG_REPORT_MS = 800;
let lagWatchdog = null;
function startLagWatchdog() {
  if (lagWatchdog) return;
  let last = Date.now();
  lagWatchdog = setInterval(() => {
    const now = Date.now();
    const late = now - last - LAG_TICK_MS;
    last = now;
    if (late > LAG_REPORT_MS) appLog(`[卡顿] 主进程卡顿了 ${late}ms`);
  }, LAG_TICK_MS);
  if (lagWatchdog.unref) lagWatchdog.unref();
}

let settings = null;

// ---------------------------------------------------------------------------
// 应用状态（广播给所有窗口）
// ---------------------------------------------------------------------------
const state = {
  mapId: null,        // detail.id
  mapKey: null,
  floor: 'auto',      // 'auto' | svgLayer 名
  position: null,     // {x, y(高度), z}
  quaternion: null,
  headingDeg: null,
  positionAt: null,    // 最近一次截图定位的时间戳（用于判断轨迹是不是上一局的）
  trail: [],          // [{x, z, at, file}]
  lastMapSource: null, // 'logs' | 'manual' | 'screenshot-check'
  logSummary: null,   // {session, version, lastEvent}
  mapsVersion: null,
  appVersion: null,   // 关于页面显示用（app.getVersion()）
  annosAt: null,      // 标注数据最后一次变更的时间戳（雷达靠它决定要不要重取）
  autoShotStatus: null, // 定时自动截图的运行状态（见 src/auto-shot.js#stats）
  ocrHotkey: null,      // OCR 查价快捷键的注册状态 {accel, ok, error, active}（设置页提示行用）
  autoShotHotkey: null, // 自动截图开关快捷键的注册状态（同上）
  raidAlert: null,    // 最近一次战局提示音 {kind, at, remain}（渲染层按 at 变化响一次）
  gameMode: DEFAULT_MODE, // 实际生效的模式：'regular'(PVP) | 'pve' | 'pvps'(PVP 赛季)；默认 PVE
  gameModeSource: null, // 'logs' = 日志判定 | 'config' = 手动锁定 | null = 默认
  // undefined = 还没判过；null = 判过但认不出（回退默认，不许沿用上一次判定）
  gameModeLogs: undefined,
  // 日志里读到的原始证据 {sessionMode, gateway, seasonHost}：
  // 用户报"认不出 PVPS"时，这几个值能直接说明是日志里压根没有赛季信息，还是我们没解析到
  gameModeDetail: null,
};

let lastStateWrite = 0;

// ---------------------------------------------------------------------------
// 游戏模式（PVP / PVE / PVPS）
// ---------------------------------------------------------------------------
// 日志里每个会话都会写一行 `Session mode: Pve` / `Session mode: Regular`（application_*.log），
// 后端日志里每行请求都带网关域名（`gw-pve` / `gw-pvp`）。两个信号都看，见 detectGameMode()。
// 这是离线可得的唯一可靠来源，所以只扫最新几个会话的日志尾巴，认不出就沿用上次结果。
/**
 * 读文件**开头** N 字节。
 *
 * `Session mode:` 是游戏在会话启动时写在日志**开头**的，而 readTail 读的是末尾 ——
 * 一局打久了日志超过 512KB，末尾就再也读不到那一行。
 */
function readHead(file, bytes) {
  try {
    const fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    const len = Math.min(bytes, size);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, 0);
    fs.closeSync(fd);
    return buf.toString('utf-8');
  } catch { return ''; }
}

/** 只从文件头读 fetchedAt（数据文件的第一行附近），避免为了时间戳整份 JSON.parse */
function readFetchedAt(file) {
  const head = readHead(file, 64 * 1024);
  // doll-spawns.json 用的是 `_fetchedAt`（脚本历史写法），兼容两种字段名 —— 否则它永远
  // 读不到时间、每次启动都被判过期重抓（用户 2026-12-23 排查时发现日志里它每次都在刷）。
  const m = /"_?fetchedAt"\s*:\s*"([^"]+)"/.exec(head);
  if (!m) return 0;
  const t = new Date(m[1]).getTime();
  return Number.isFinite(t) ? t : 0;
}

function readTail(file, bytes) {
  try {
    const fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    const len = Math.min(bytes, size);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    fs.closeSync(fd);
    return buf.toString('utf-8');
  } catch { return ''; }
}

/**
 * 模式判定的 3 秒缓存。
 *
 * 日志监控里**每个进图事件**都会问一次模式（进图/过图/回菜单都会触发 refreshGameMode），
 * 而底层要同步读最近 3 个会话目录的 application 日志（每次最多 ~1MB）。
 * 原来每次都重扫，游戏里事件一密就把主进程事件循环堵死 —— 用户 2026-11-15 的 app.log 里
 * 有 `[卡顿] 主进程事件循环卡了 117521ms / 29630ms`，紧跟在进图前后。
 * 3 秒足够覆盖同一局里的一串事件，切模式后最多延迟 3 秒生效。
 */
let modeCacheAt = 0;
let modeCacheVal = null;
function detectGameMode() {
  const now = Date.now();
  if (modeCacheAt && now - modeCacheAt < 3000) return modeCacheVal;
  const v = detectGameModeUncached();
  modeCacheAt = now;
  modeCacheVal = v;
  return v;
}

function detectGameModeUncached() {
  const root = settings && settings.logsPath;
  if (!root) return null;
  try {
    const dirs = fs.readdirSync(root, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => {
        const full = path.join(root, d.name);
        let ts = 0;
        try { ts = fs.statSync(full).mtimeMs; } catch {}
        return { full, ts };
      })
      .sort((a, b) => b.ts - a.ts)
      .slice(0, 3);
    for (const d of dirs) {
      let files = [];
      try { files = fs.readdirSync(d.full); } catch { continue; }

      // ① `Session mode:` —— application 日志里每个会话一行。
      // 注意别再用 `(Pve|Pvp)` 这种前缀白名单：游戏哪天打 `PvpSeason`，那个正则会把
      // 它截成 `Pvp` 当成常规 PVP，赛季价一套都用不上，而且一声不吭。
      let token = null;
      for (const fn of files.filter((n) => /application_\d+\.log$/i.test(n)).sort().reverse()) {
        // 头尾都读：正常写在开头（会话启动时），但过图/重连时也可能追加到末尾。
        // 只读 tail 的话，一局打久了日志超过 512KB 就再也读不到那一行 —— 模式会退回网关判定。
        const appText = readHead(path.join(d.full, fn), 128 * 1024) + '\n' + readTail(path.join(d.full, fn), 256 * 1024);
        // **取最后一个**：同一份日志里每切一次模式就追加一行（实测一个会话里出现过 10 次：
        // Pve → PvpSeason → Pve → Regular → … → PvpSeason）。取第一个读到的是游戏启动时那个 Pve，
        // 于是玩家明明在打 PVPS、界面一直显示 PVE（用户 2026-11-15 报的就是这个）。
        const allModes = [...appText.matchAll(/Session mode:\s*([A-Za-z0-9_-]+)/g)];
        if (allModes.length) { token = allModes[allModes.length - 1][1]; break; }
      }

      // ② 网关域名 —— backend 日志里每行请求都带完整 URL。
      // **一个会话里会同时出现多个**：实测 2026-11-11 的 PVE 会话是 1252 次 gw-pve + 2 次 gw-pvp
      // （客户端偶尔会去另一个网关问账号信息）。所以不能"取第一个命中"当结论 ——
      // 按出现次数取最多的那个才是本次会话的主网关；同时**任何一次**带 season 的都单独记下来，
      // 那是赛季的强信号（赛季要是走独立网关，哪怕只出现一次也说明问题）。
      let host = '';
      let seasonHost = '';
      for (const fn of files.filter((n) => /backend_\d+\.log$/i.test(n)).sort().reverse()) {
        const text = readTail(path.join(d.full, fn), 512 * 1024);
        if (!text) continue;
        const counts = new Map();
        for (const m of text.matchAll(/gw-[a-z0-9-]+\.escapefromtarkov\.com/gi)) {
          const h = m[0].toLowerCase();
          counts.set(h, (counts.get(h) || 0) + 1);
          if (!seasonHost && h.includes('season')) seasonHost = h;
        }
        let best = 0;
        for (const [h, c] of counts) if (c > best) { best = c; host = h; }
        if (host) break;
      }

      // 纯函数放 src/game-mode.js（可单测）。seasonHost 只是"日志里闪过赛季网关"的证据，
      // 留给界面解释用，**不参与判定** —— 一次噪声不该把常规 PVP 顶成 PVPS。
      const mode = resolveModeSignals(token, host);
      // 合并规则（2026-11-12 修「PVP 也被检测为 PVPS」）：
      //   - `Session mode` 是**主证据**：明说 Regular / Pve / PvpSeason 就照它。
      //     老规则是 `if (mode !== 'pve' && (byToken === 'pvps' || seasonHost)) mode = 'pvps'`
      //     —— 只要 backend 日志里出现过**一次**带 season 的网关，就把常规 PVP 顶成 PVPS。
      //     实测一个 PVE 会话里都有 1252 次 gw-pve + 2 次 gw-pvp 的噪声，
      //     PVP 会话偶尔去一次赛季网关问账号信息再正常不过：一次噪声判错整局。
      //   - token 认不出时才看网关，而且只看**主网关**（上面按出现次数取出的 host），
      //     不是任何单次命中。赛季网关真的成了主网关，才判 PVPS。
      //   - 认不出就返回 null，交给 resolvedGameMode() 回退默认；不瞎猜。
      // 代价：赛季角色如果日志里仍写 Regular、网关仍是 gw-pvp，那就确实没有自动信号，
      // 只能用设置页最上面那排按钮手动锁 PVPS —— 这是诚实的，比误判强。
      if (mode) {
        // 原始证据留给界面显示：用户报"认不出 PVPS"时，这几个值能直接说明原因。
        // 单独记 seasonHost 是为了让人一眼看出"日志里确实闪过一次赛季网关，但没采信"。
        state.gameModeDetail = { sessionMode: token || '', gateway: host || '', seasonHost: seasonHost || '' };
        return mode;
      }
    }
  } catch (e) {
    appLog('[模式] 判定失败：' + (e && e.message));
  }
  return null;
}

/** 生效模式：手动锁定 > 日志判定 > 默认(PVE)。认不出**不沿用**上一次判定 */
function resolvedGameMode() {
  const cfg = String((settings && settings.gameMode) || DEFAULT_MODE);
  // 手动锁定优先：日志认不出赛季时（游戏只打 Regular + gw-pvp），这是唯一能给到 PVPS 的路。
  // 新装默认就是 pve 锁定，所以正常压根不会走到日志判定。
  if (isMode(cfg)) return { mode: cfg, source: 'config' };
  // undefined = 还没判过（启动早期）；null = 判过但认不出。后者必须回退默认，
  // 不能沿用上一次的判定 —— 一次误判会一直挂着（用户："PVP 也被检测为 PVPS 了"）。
  let det = state.gameModeLogs;
  if (det === undefined) det = detectGameMode();
  if (det) return { mode: det, source: 'logs' };
  return { mode: DEFAULT_MODE, source: null };
}

/** 重新判定并广播（启动、切目录、进新局时调用） */
function refreshGameMode() {
  // 每次都覆盖（包括 null）：旧代码只在 det 非空时写，认不出就把上一次的结果一直带着，
  // 于是"某局偶然判了 PVPS"会污染后面所有会话。
  state.gameModeLogs = detectGameMode();
  const prev = state.gameMode;
  const prevSrc = state.gameModeSource;
  const prevDetail = JSON.stringify(state.gameModeDetail || null);
  const r = resolvedGameMode();
  // 老存档迁移：进度原来不分模式（quests.checked / done / hideoutLevels 都在顶层）。
  // 第一次拿到确定的模式时，把老数据挂到**这个模式**名下，然后删掉老字段。
  // 放在这里而不是 loadSettings：读日志判模式要等日志监听起来，那时才知道该挂给谁。
  if (migrateLegacyProgress(settings, r.mode)) {
    appLog(`[模式] 旧存档已迁移：任务进度和藏身处等级归到「${modeLabel(r.mode)}」名下`);
    saveSettings();
  }
  // 模式没变、但日志证据变了也要广播：界面那行"日志：Session mode: …"要跟着更新，
  // 否则用户看到的是上一次会话的旧证据，排查时会往错误的方向想
  if (r.mode !== prev || r.source !== prevSrc || JSON.stringify(state.gameModeDetail || null) !== prevDetail) {
    const d = state.gameModeDetail;
    appLog(`[模式] 当前为 ${r.mode}（来源：${r.source || '默认'}${d ? `，游戏日志里的模式 ${d.sessionMode || '未知'}、网关 ${d.gateway || '未知'}` : ''}）`);
    broadcast({ gameMode: r.mode, gameModeSource: r.source, gameModeDetail: state.gameModeDetail });
    // 换了模式 = 换了一套进度：房间那边队友看到的勾选也要跟着换
    if (room) pushQuests();
  }
}

/**
 * 已经收到过一次**完整配置**的 webContents。
 *
 * 广播里最贵的一项是 `config: settings`（这台机器上 20.7KB，其中任务进度占 11.4KB）。
 * 原来每次 `broadcast()` 都把它全量克隆给每个窗口 —— 而广播的高频来源是"截图定位"
 * （每秒 1~2 次）和"拖设置页滑块"（一次拖动几十上百个 input 事件 = 几十次 config:set）。
 * 位置更新时配置根本没变，那 20KB 是纯浪费。
 *
 * 现在：配置只在真的变过（`configDirty`）或这个窗口还没收到过全量时带上；
 * 渲染层 `applyMainState` 会把上一次的 config 沿用到新的 state 上。
 */
const configSentTo = new WeakSet();
let configDirty = true;   // 配置变过 = 下一次广播必须带上

/**
 * 只该下发一次的字段：广播完立刻从 state 里摘掉。
 * 留在 state 里的话，每一次增量广播都会重放，渲染层会把一次性事件当常态反复处理
 * （questReset 被重放 -> 每 400ms 清一次任务进度 + 弹一次提示，见 broadcast 里的注释）。
 */
const ONESHOT_STATE_KEYS = ['questReset', 'logsPathCorrected'];

/**
 * 日志目录被自动纠正的一次性事件（用户 2026-12-02）。
 * 设置页据此弹一条"已把目录改到 …\Logs"，否则用户明明选了游戏根目录、
 * 界面却默默改成另一个路径，下次又手改回去，来回打架。
 * 广播一次就清空（见 ONESHOT_STATE_KEYS）。
 */
let logsPathCorrected = null;

/**
 * 渲染层状态里那几个"运行环境"字段。
 *
 * **两条下发路径必须共用它**：broadcast（增量广播）和 state:get（页面首次加载时主动拉）。
 * 以前只加在 broadcast 上，于是页面第一次加载拿不到 → 形状/提示条都按默认值走，
 * 看起来就像"改了没生效"（2026-11-30 修）。
 */
function envFields() {
  return {
    // 本次是否走了沙箱崩溃兜底（关沙箱）。渲染层据此显示顶部横条、说明小地图为什么是方形。
    sandboxFallback: sandboxFromCrash,
    // 当前小地图窗口是不是"不透明"建的：圆形雷达在不透明窗口里会露出四角底色，得画方形。
    miniOpaque: miniOpaqueMode === null ? shouldUseOpaqueWindows() : miniOpaqueMode,
    // 沙箱问题**还没解决**时给渲染层的诊断（用户 2026-12-01："假如沙箱依旧报错，打开软件后出现横幅"）。
    // null = 没问题/已恢复；有值 = 要在顶部弹一条明确的横幅，说清卡在哪、下一步做什么。
    sandboxTrouble: sandboxTrouble(),
  };
}

function broadcast(patch) {
  Object.assign(state, patch);
  // 记住最后看的那张图：下次启动直接恢复到它（见 whenReady 里的"启动地图"）。
  // 放在这里是因为换图的所有入口（日志识别 / 手动选图 / 资料库跳转）最后都走 broadcast，
  // 只写一处就不会漏。settings 还没加载时（极早期）跳过。
  if (patch && patch.mapId && settings && settings.lastMapId !== patch.mapId) {
    settings.lastMapId = patch.mapId;
    scheduleSettingsSave();
  }
  // 换图（日志识别 / 手动选图 / 楼层）顺手上报给房间：队友能看到"他在哪张图"
  if (room && Object.prototype.hasOwnProperty.call(patch, 'mapId')) room.setMap(state.mapId);
  const roomSnap = room ? room.snapshot() : null;
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue;
    const wc = win.webContents;
    const withConfig = configDirty || !configSentTo.has(wc);
    // 每个窗口一份 payload：带不带 config 可能不同（新窗口要补一次），
    // 而窗口只有 1~2 个，比"无条件带 20KB"划算得多。
    // sandboxFallback：本次是否走了沙箱崩溃兜底（关沙箱）。渲染层据此显示顶部横条，
    // 说明小地图为什么被切成方形、怎么恢复（用户 2026-11-26）。
    // 显示器列表（多显示器时让用户选小地图放哪个屏）
    let displays = [];
    try {
      displays = screen.getAllDisplays().map((d, i) => ({
        id: d.id,
        label: d.label || `显示器 ${i + 1}`,
        primary: d.id === screen.getPrimaryDisplay().id,
        w: d.workArea.width, h: d.workArea.height,
      }));
    } catch {}
    // miniOpaque：当前小地图窗口是不透明建的吗。渲染层据此把雷达画成方形
    // （圆形雷达在不透明窗口里会露出四角底色），**不再改用户的 miniShape 设置**。
    // 注意：state:get 那条路径也必须带上这两个字段 —— 两条下发路径不一致的话，
    // 页面首次加载（走 state:get）会拿到 undefined，形状就还是圆的（2026-11-30 踩过）。
    const payload = withConfig
      ? { ...state, config: settings, room: roomSnap, displays, ...envFields() }
      : { ...state, room: roomSnap, displays, ...envFields() };
    if (withConfig) configSentTo.add(wc);
    wc.send('state', payload);
  }
  configDirty = false;
  // **一次性字段广播完立刻摘掉**（用户 2026-12-01 报「这个提示不会消失」的根因）。
  //
  // broadcast() 的语义是 Object.assign(state, patch) 之后把**整个 state** 下发，
  // 所以 patch 里的键会永久留在 state 里 —— 下一次任何增量广播（位置、监听状态…每几百毫秒一次）
  // 都会把它原样重放一遍。questReset 是"清空任务进度"的一次性事件，被重放就等于
  // 渲染层每收一次推送就 resetQuestProgress() 一次，里面的 storyToast 每次都会重置
  // 2.8 秒的定时器 —— 提示被无限续命，永远关不掉。
  for (const k of ONESHOT_STATE_KEYS) {
    if (Object.prototype.hasOwnProperty.call(state, k)) delete state[k];
  }
  // 运行状态转储（便于排查：地图识别/会话/监听状态/定位）
  // 关键变化立即落盘；高频位置更新最多每 500ms 一次
  const important = ['mapId', 'mapKey', 'position', 'lastFile', 'logWatcherStatus', 'shotWatcherStatus', 'floor']
    .some((k) => Object.prototype.hasOwnProperty.call(patch, k));
  const now = Date.now();
  if (important || now - lastStateWrite > 500) {
    lastStateWrite = now;
    // 诊断转储，**异步写**：这里原来也是 writeFileSync，而 broadcast() 在每一次 config:set
    // （勾选任务 / 切筛选 / 开合面板）的路径上 —— 盘一卡就是"点一下整窗失灵 1 秒"。
    // 它是给人看的调试文件，晚几毫秒落盘完全无所谓，绝不能挡住事件循环。
    const body = JSON.stringify({
      at: new Date().toISOString(),
      mapKey: state.mapKey,
      mapName: state.mapId && mapsData.getById(state.mapId) ? mapsData.getById(state.mapId).name : null,
      lastMapSource: state.lastMapSource,
      position: state.position,
      headingDeg: state.headingDeg,
      trailLen: state.trail ? state.trail.length : 0,
      lastFile: state.lastFile || null,
      logWatcher: state.logWatcherStatus || null,
      shotWatcher: state.shotWatcherStatus || null,
    }, null, 2);
    fs.promises.writeFile(path.join(app.getPath('userData'), 'state.json'), body).catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// app:// 协议：renderer 静态资源与数据文件
// ---------------------------------------------------------------------------
protocol.registerSchemesAsPrivileged([
  { scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } },
]);

// 渲染层是直接 fetch('app://data/maps-dump.json') 拿地图数据的（不走 IPC），
// 所以人工补录点位（data/manual-extracts.json）必须在这里也合并一次，否则
// 主进程内存里有、画面上却没有。序列化结果缓存起来，避免每次换图重算 7MB。
let mergedDumpBuffer = null;
function mergedDump() {
  if (mergedDumpBuffer) return mergedDumpBuffer;
  // **复用 mapsData.load() 已经解析并合并过的那份对象**。
  // 原来这里又 readFileSync + JSON.parse 一遍 5.95MB、再跑一遍 overlay，
  // 启动时白冻 150~300ms，还多留一份解析中间态（用户点名要优化的第 6 条）。
  // load() 里的 applyOverlay / applyExtractConditions / applyBossOverlay / applyBossFixes
  // 都是就地改 maps 数组里的对象，所以 raw.maps 已经是合并后的结果。
  let raw;
  try {
    const data = mapsData.get();
    raw = data.raw || { maps: data.maps };
  } catch {
    // 还没 load（理论上不会：app:// 请求都发生在 load 之后）—— 退回老路，保证能用
    raw = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'maps-dump.json'), 'utf-8'));
    mapsData.applyOverlay(raw.maps, DATA_DIR);
    mapsData.applyExtractFixes(raw.maps, DATA_DIR);
    mapsData.applyExtractSides(raw.maps, DATA_DIR);
    mapsData.applyExtractConditions(raw.maps, DATA_DIR);
    mapsData.applyBossOverlay(raw.maps, DATA_DIR);
    mapsData.applyBossFixes(raw.maps, DATA_DIR);
    mapsData.applyBossPoints(raw.maps, DATA_DIR);
    mapsData.applyBossAreas(raw.maps, DATA_DIR);
    mapsData.applyLabelOverrides(raw.maps, DATA_DIR);
  }
  const stat = mapsData.manualStats() || { applied: 0, skipped: 0 };
  // 玩偶刷新点（用户 2026-12-10：「之前的娃娃刷新点全部废弃吧」+ 给了 eftarkov 页面）：
  // 改用网站「物品刷新点 - 塔科夫玩偶」的实标点（data/doll-spawns.json，每日刷新）。
  // 旧的「economy-dump 玩偶 id × lootLoose 战利品池」推算逻辑整个删掉 ——
  // 那是猜的，网站现在是实标；而且站点明确写了"所有刷新点刷的都是同一批玩偶"，
  // 图例不用再按娃娃种类拆行。
  try {
    const dollDoc = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'doll-spawns.json'), 'utf-8'));
    // 坐标校正（用户 2026-12-10 逐条给「原始坐标 -- 软件内正确坐标」）：
    // eftarkov 的自动标定在工厂有约 +1.4/+1.9m 的整体偏移（6 个实测点全为正），
    // 这里按 data/doll-coord-sites.json 的拟合套用。**只动玩偶点**，
    // 全局标定（钥匙/物资/任务）和玩家坐标各自独立，别混。
    const dollCoords = require('./src/doll-coords');
    let dollPts = 0;
    let dollFixed = 0;
    for (const x of raw.maps || []) {
      if (!x || !x.detail) continue;
      delete x.detail.dolls;                       // 旧推算数据可能还挂在 dump 上，先清干净
      const pts = (dollDoc.maps || {})[x.detail.key];
      if (!pts || !pts.length) continue;
      x.detail.dolls = pts.map((d) => {
        const c = dollCoords.correct(x.detail.key, d);
        if (!c.corrected) return d;
        dollFixed += 1;
        return { ...d, x: c.x, z: c.z, rawX: d.x, rawZ: d.z };
      });
      dollPts += pts.length;
    }
    appLog(`[玩偶] 已改用 eftarkov 实测刷新点：${dollPts} 个点（旧推算数据已废弃）`
      + (dollFixed ? `，其中 ${dollFixed} 个已按实测同位点校正` : ''));
  } catch (e) {
    appLog(`[玩偶] 玩偶刷新点数据读取失败，本轮没有玩偶刷新点：${e.message}`);
  }
  try {
    const econ = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'economy-dump.json'), 'utf-8'));
    // 散落物资（用户 2026-12-09）：渲染层只认物品 id，名字和图鉴分类得在这里补。
    // 每张图存一份小字典 detail.looseItemMeta（id -> {n 名称, s 短名, c 分类}）+
    // detail.looseCats（[{name, count}]，count = 能刷这一类的点位个数）——
    // 图例那一栏「散落物资」就是拿 looseCats 生成"一行一种物品类型"的。
    const byId = new Map();
    const catName = new Map((econ.categories || []).map((c) => [c.id, c.name]));
    // 上游图鉴分类名有一小撮是英文（Keycard / Fuel / Flyer …），图例是中文界面，
    // 这里补一层显示名。认不出来的**原样保留** —— 宁可中英混着，也别猜错意思。
    // 中文分类也能在这里改显示名（用户 2026-12-10：「饮品改名为私酒，反正只有私酒吧」
    // 「传单改名为海报」—— 传单那一类里 77 件全是「×× 海报」，叫传单本就不准）。
    const catZh = {
      // 这一行现在用不上了（下面把整类剔除了，图例里不会再出现它）——
      // 留着是给"以后想恢复"的时候用的，别删。
      'Battle Pass Document': '通行证文件', Flyer: '海报', Fuel: '燃料',
      Keycard: '钥匙卡', 'Mechanical Key': '机械钥匙', 'Repair Kits': '修理工具',
      'Secret Exit': '秘密出口',
      // 「饮品」是图鉴里水/果汁/汽水/酒共用的大类；散落点上玩家实际会去捡的就是私酒，
      // 图例按用户要求显示成「私酒」。只改这一行的显示名，物品名字和分类 id 都没动。
      '饮品': '私酒',
    };
    const catLabel = (c) => (c ? (catZh[c] || c) : '');
    for (const it of econ.items || []) byId.set(it.id, it);
    // ---- 「整类都是玩偶」的图鉴分类不参与散落物资图例（用户 2026-12-10）----
    // 上游图鉴里 40 件「×× 玩偶」都挂在同一个分类 `6a9ff38924680d57d406b619` 下，
    // 那个分类的名字就叫「Tarko」—— 系列品牌名，不是物品也不是 BOSS。既然玩偶刷新点
    // 已经在「物资」里单独占了一行，散落物资里再冒出一行「Tarko」纯属重复，
    // 用户原话「不需要，去除，玩偶已经有对应的类了」。
    // 只剔除"整类都是玩偶"的分类：将来某一类里混进别的物品，它照常保留。
    // 例外是「Tarko」—— 上游把 40 件玩偶和 1 件「BTR 模型」都挂在这个系列分类下，
    // 它不是"全玩偶"，但整类就是玩偶手办的系列名，同样不该在散落物资里占一行。
    const DOLL_SERIES_CAT_NAMES = new Set(['Tarko']);
    const dollOnlyCats = new Set();
    {
      const tally = new Map(); // catId -> { dolls, others }
      for (const it of econ.items || []) {
        if (!it || !it.cat) continue;
        const rec = tally.get(it.cat) || { dolls: 0, others: 0 };
        if (/(玩偶|娃娃|doll)/i.test(String(it.name || ''))) rec.dolls += 1;
        else rec.others += 1;
        tally.set(it.cat, rec);
      }
      for (const [cat, rec] of tally) {
        if (!rec.dolls) continue;
        if (!rec.others || DOLL_SERIES_CAT_NAMES.has(catName.get(cat))) dollOnlyCats.add(cat);
      }
    }
    // ---- 「赛季（战斗通行证）文件」整类剔除（用户 2026-12-09：「赛季文件没用了，删除」）----
    // 上游战利品池里现在还挂着这 9 件（PMC 个人档案 / 财务文件 / … / 秘密文件），
    // 全图 42 个点位能刷到，图例里因此多出「通行证文件」一行 —— 赛季翻篇了，纯噪音。
    //
    // **只在合并层过滤，绝不动 data/maps-dump.json**：那份文件每天自动更新，改磁盘等于白改；
    // 而且它同时是"上游原始数据"的存档，删了以后想查都查不回来。
    // 规则和理由见 src/season-docs.js 顶部注释；想恢复让 seasonCatIds 为空集即可。
    const seasonCatIds = seasonDocs.seasonCatIdsOf(econ.categories);
    let seasonRefs = 0;
    for (const x of raw.maps || []) {
      if (!x || !x.detail) continue;
      // 破冰船：渲染层不画它的散落物资（见 map-view.js `const noLoose = detail.key === 'icebreaker'`），
      // 所以这里也不能给图例算行 —— 否则图例里列着「散落物资 · 机械钥匙 3」，地图上一个点都没有。
      if (x.detail.key === 'icebreaker') continue;
      // 先把赛季文件从每个点位的战利品池里摘掉，再算 meta / 分类（图例那一行才会消失）。
      if (seasonCatIds.size && Array.isArray(x.detail.lootLoose)) {
        const r = seasonDocs.stripSeasonDocs(x.detail.lootLoose, byId, seasonCatIds);
        x.detail.lootLoose = r.kept;
        seasonRefs += r.removedRefs;
      }
      const meta = {};
      const catTally = new Map();
      for (const l of x.detail.lootLoose || []) {
        const cats = new Set();
        for (const ref of l.items || []) {
          const id = ref && ref.id;
          if (!id) continue;
          const o = byId.get(id);
          // 全是玩偶的分类（图鉴里叫「Tarko」）不算散落物资的类型，见上面 dollOnlyCats
          const c = o && !dollOnlyCats.has(o.cat) ? catLabel(catName.get(o.cat)) : '';
          if (!meta[id]) meta[id] = { n: o ? o.name : id, s: (o && o.short) || '', c };
          if (c) cats.add(c);
        }
        for (const c of cats) catTally.set(c, (catTally.get(c) || 0) + 1);
      }
      if (Object.keys(meta).length) x.detail.looseItemMeta = meta;
      if (catTally.size) {
        x.detail.looseCats = [...catTally]
          .map(([name, count]) => ({ name, count }))
          .sort((a, b) => b.count - a.count || String(a.name).localeCompare(String(b.name), 'zh'));
      }
    }
    // 剔了多少说一句：以后用户说"这个分类怎么没了"或者"想加回来"，看日志就知道动过什么
    if (seasonRefs) {
      appLog(`[物资] 已从散落物资中剔除赛季（战斗通行证）文件：${seasonRefs} 处引用、`
        + `${seasonCatIds.size} 个图鉴分类`);
    }
    // 图例「目标物品」的搜索索引（用户 2026-12-09）：一次算好"哪件物品能在哪些图的
    // 哪些散落点刷出来"，渲染层按名字搜就不用逐图扫 lootLoose。
    //   [{ id, n: 名称, s: 短名, c: 分类, maps: { 地图key: 能刷它的点位数 } }]，按总点位倒序。
    // 只收已经有 looseItemMeta 的图 —— 破冰船被上面 continue 掉了（图上不画，就别搜得出来）。
    const wantedIndex = new Map();
    for (const x of raw.maps || []) {
      if (!x || !x.detail) continue;
      const meta = x.detail.looseItemMeta;
      if (!meta) continue;
      const mapKey = x.detail.key || x.detail.id;
      for (const l of x.detail.lootLoose || []) {
        const seen = new Set();
        for (const ref of l.items || []) {
          const id = ref && ref.id;
          if (!id || seen.has(id)) continue;
          seen.add(id);
          const mm = meta[id];
          if (!mm) continue;
          let e = wantedIndex.get(id);
          if (!e) { e = { id, n: mm.n, s: mm.s || '', c: mm.c || '', maps: {} }; wantedIndex.set(id, e); }
          e.maps[mapKey] = (e.maps[mapKey] || 0) + 1;
        }
      }
    }
    if (wantedIndex.size) {
      const totalOf = (e) => Object.values(e.maps).reduce((a, b) => a + b, 0);
      raw.looseSearchIndex = [...wantedIndex.values()].sort((a, b) => totalOf(b) - totalOf(a));
      appLog(`[物资] 散落物资搜索索引：${raw.looseSearchIndex.length} 种物品`);
    }
    // 钥匙「100% 刷新点」（用户 2026-12-09）：eftarkov 地图页分类树「钥匙刷新点 - <钥匙名>」
    // 下的点位（描述原文：「三个刷点，每一局百分百刷新在其中一个地方」），每条带实拍图，
    // 信息窗口要显示。按地图 key 挂到 detail.keySpawns；工具见 tools/fetch-key-spawns.js。
    try {
      const ks = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'key-spawns.json'), 'utf-8'));
      for (const x of raw.maps || []) {
        if (!x || !x.detail) continue;
        const rows = ks.maps && x.detail.key ? ks.maps[x.detail.key] : null;
        if (rows && rows.length) x.detail.keySpawns = rows;
      }
    } catch {}
  } catch {}
  const cond = mapsData.conditionsStats() || { applied: 0 };
  const boss = mapsData.bossStats() || { applied: 0 };
  const bossFix = mapsData.bossFixStats() || { removed: 0, added: 0, maps: [] };
  const labelStat = (mapsData.labelStats && mapsData.labelStats()) || { maps: 0, labels: 0 };
  mergedDumpBuffer = Buffer.from(JSON.stringify(raw), 'utf-8');
  appLog(`[数据] 地图数据已加载：人工补录 +${stat.applied} 条（跳过 ${stat.skipped}），撤离点条件 ${cond.applied} 条${cond.tableMissing ? '（条件表缺失）' : ''}，Boss 刷新点 ${boss.applied} 张图，Boss 归属纠正 -${bossFix.removed} +${bossFix.added}${bossFix.maps.length ? `（${bossFix.maps.join('、')}）` : ''}，地名 ${labelStat.maps} 张图共 ${labelStat.labels} 条`);
  return mergedDumpBuffer;
}

// quests-dump.json 的协议响应：渲染层直接 fetch('app://data/quests-dump.json')，
// 补录任务（data/quests-overlay.json）必须在这里合并一次，否则主进程（OCR 匹配）
// 有这些任务、界面上却没有。同样缓存，跟 mergedDumpBuffer 一起作废。
let mergedQuestsBuffer = null;
function mergedQuests() {
  if (mergedQuestsBuffer) return mergedQuestsBuffer;
  const raw = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'quests-dump.json'), 'utf-8'));
  const ov = questsData.applyQuestsOverlay(raw, DATA_DIR);
  // 重名任务去重：同一任务偶尔有两个 id（纺织业 - 1 等），任务栏会显示两行一样的。
  // alias 一并给渲染层，旧勾选/已完成记录折回保留的那条，不会凭空丢失。
  const dedup = questsData.dedupTasks(raw.tasks);
  raw.tasks = dedup.tasks;
  raw.alias = { ...(raw.alias || {}), ...dedup.alias };
  mergedQuestsBuffer = Buffer.from(JSON.stringify(raw), 'utf-8');
  if (ov.applied || ov.patched) appLog(`[任务] 任务数据已加载：补录 +${ov.applied} 条（跳过同名 ${ov.skipped}）` + (ov.patched ? `，补丁 ${ov.patched} 处` : ''));
  return mergedQuestsBuffer;
}

/**
 * 静态资源的缓存策略。
 * 瓦片/图标/字体是**不会变**的二进制：给缓存，缩放时不再反复读盘
 * （原来一律 no-store，滚一次滚轮就把几十张瓦片重读一遍）。
 * 但窗口只给 1 小时：URL 里没有版本号，程序更新后瓦片可能变，
 * 缓存太久会让用户"更新完了还看着旧图"；1 小时足够挡住连续缩放的重读。
 * 代码和页面必须每次校验：改完 JS/CSS 立刻生效，不然 dev 下 reload 看到的是旧代码。
 */
function assetCacheControl(rel) {
  return /\.(png|webp|jpe?g|gif|svg|ico|woff2?|ttf|otf)$/i.test(rel)
    ? 'public, max-age=3600'
    : 'no-cache';
}

function registerAppProtocol() {
  protocol.handle('app', async (request) => {
    const url = new URL(request.url);
    // app://renderer/map.html -> host='renderer', path='/map.html'
    // 我们把 host+pathname 拼成仓库相对路径: renderer/map.html
    const rel = decodeURIComponent(url.hostname + url.pathname).replace(/^\/+/, '');
    const full = path.normalize(path.join(REPO_ROOT, rel));
    if (!full.startsWith(REPO_ROOT)) return new Response('forbidden', { status: 403 });
    try {
      if (rel === 'data/maps-dump.json') {
        return new Response(mergedDump(), {
          headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
          status: 200,
        });
      }
      if (rel === 'data/quests-dump.json') {
        return new Response(mergedQuests(), {
          headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
          status: 200,
        });
      }
      // OCR 查价浮窗页面（内容由主进程动态生成，不落盘）
      if (rel === 'renderer/ocr-price.html') {
        return new Response(ocrPriceHtml(), {
          headers: { 'content-type': 'text/html', 'cache-control': 'no-store' },
          status: 200,
        });
      }
      const type = full.endsWith('.html') ? 'text/html'
        : full.endsWith('.css') ? 'text/css'
        : full.endsWith('.js') ? 'text/javascript'
        : full.endsWith('.svg') ? 'image/svg+xml'
        : full.endsWith('.json') ? 'application/json'
        : full.endsWith('.png') ? 'image/png'
        : full.endsWith('.jpg') || full.endsWith('.jpeg') ? 'image/jpeg'
        : full.endsWith('.webp') ? 'image/webp'
        : 'application/octet-stream';
      // **必须异步读**。踩过的坑（2026-11-11，用户："缩小任务还是会卡死"）：
      // 这里原来是 `fs.statSync` + `fs.readFileSync`，而地图瓦片/图标全走这条协议 ——
      // 缩放时渲染层会一口气请求几十上百张瓦片，主进程只能一张张**同步**读盘，
      // 事件循环被占满。实测：滚 20 次滚轮 → `[卡顿] 主进程事件循环卡了 3007ms`，
      // 表现就是"滚一下，整个窗口的鼠标键盘失灵几秒"。
      // 另外原来一律 `cache-control: no-store`，每次缩放都重新读盘，雪上加霜。
      const body = await fs.promises.readFile(full);
      return new Response(body, {
        headers: { 'content-type': type, 'cache-control': assetCacheControl(rel) },
        status: 200,
      });
    } catch (e) {
      return new Response(String(e.message || e), { status: 404 });
    }
  });
}

// ---------------------------------------------------------------------------
// 状态流转
// ---------------------------------------------------------------------------
// 战局提示音：只认"开始匹配 / 匹配到了 / 进图倒计时最后几秒"（见 src/raid-alerts.js）。
// 截图定位、队友位置、换图一律不响 —— 渲染层那边也不再有对应的 beep 调用。
let raidAlerts = null;
let raidAlertTimer = null;

// 自动开小地图 / 收小地图（见 src/auto-show.js）：开始匹配弹出来，一局结束收回去。
//
// 注意：这里操作的是**小地图雷达窗口（miniWin）**，不是主窗口。
// 之前实现成 show/focus 主窗口，用户完全感知不到（主窗口本来就开着），
// 而且全屏游戏里 focus 主窗口会把游戏踢出全屏 —— 所以改成开关小地图。
//
// 只改 settings.miniVisible 的内存值，**不写盘**：自动开关不该覆盖用户自己的偏好。
let autoShow = null;
// 日志识别任务：事件去重 + 按模式合并后的快照；Watcher 只负责把新通知喂进来。
let questLogWatcher = null;
let questLogEvents = [];
const questLogSeen = new Set();
let questLogProgress = null;

/** 转生检测要在弹窗里说"哪个任务接了两次"，按 id 现查任务库（带缓存，查不到就空串） */
const questNameCache = new Map();
/**
 * 已经报过「任务库没收录这个 id」的集合。
 *
 * 为什么要有（用户 2026-12-09：「(PVP) 结尾的任务不会日志自动识别接取与完成」）：
 * 主进程解析事件时**不查任务库**，渲染层才用 `known` 集合过滤 —— 于是 id 对不上时
 * 事件被**静默丢掉**，app.log 里一个字都没有，只能靠猜。
 * 现在每个陌生 id 只记一行，拿日志就能直接定位是"游戏 id 变了"还是"任务库缺条目"。
 */
const unknownQuestLogged = new Set();

/**
 * 把任务库灌进 `src/quests-data.js`（按 id 查名字 / 判断"我们收没收录"都靠它）。
 *
 * **为什么必须有这一步**（2026-12-11 查出来的）：`quests-data` 的 `DATA` 只有
 * `load()` / `loadFrom()` 会填，而 main.js 原来**从来没调过** —— `get()` 直接抛
 * "quests data not loaded"，被调用处的 `try{}catch{}` 一吞，`known` 就恒为 false。
 * 结果是那条「未收录的任务 id」诊断会**给每一个 id 都打一行**（包括认得的），
 * 比不打还糟。同理 `questNameOf()` 拿到的一直是空串。
 *
 * 用 `loadFrom` 而不是 `load(path)`：这里已经有解析好的 dump（`mergedQuests()` 那份，
 * 带补录），再读一遍盘会变成两份数据各带一份补录。
 */
function ensureQuestsLoaded() {
  if (questsData.isLoaded()) return true;
  try {
    const file = path.join(DATA_DIR, 'quests-dump.json');
    const dump = JSON.parse(fs.readFileSync(file, 'utf-8'));
    questsData.applyQuestsOverlay(dump, DATA_DIR);   // 先合补录，再建索引
    questsData.loadFrom(dump);
    return true;
  } catch (e) {
    appLog('[任务] 任务库加载失败，按编号查名字和判断是否收录会失效：' + ((e && e.message) || e));
    return false;
  }
}

function questNameOf(id) {
  const key = String(id || '').toLowerCase();
  if (!key) return '';
  if (questNameCache.has(key)) return questNameCache.get(key);
  let name = '';
  try {
    // 必须用 getTask（按 id 查）；写成 questsData.get(key) 拿到的是整份数据，
    // `DATA.name` 恒为 undefined，任务名永远是空串 —— 转生检测按名字找新手任务就一直找不到。
    const t = questsData.getTask(key);
    if (t && t.name) name = t.name;
  } catch {}
  questNameCache.set(key, name);
  return name;
}

/** 渲染层内存里的 cutoffSeen 需要清一次（换目录 / 撤销切点 / 否认转生）：随下一次进度快照带下去，发完复位 */
let pendingCutoffClear = false;

/**
 * 清掉所有模式的转生切点（换日志目录 / 用户否认转生时）。
 * 连渲染层落盘的 cutoffSeen 一起清 —— 那是"这个切点已处理过"的标记，留着新切点不会触发清上一世进度。
 */
function clearPrestigeCutoffs() {
  if (!settings || !settings.quests) return;
  const q = settings.quests;
  if (!q.logCutoff && !q.cutoffSeen && !q.logCutoffDir) return;
  delete q.logCutoff;
  delete q.cutoffSeen;
  delete q.logCutoffDir;
  pendingCutoffClear = true;
  saveSettings();
  try { rebuildQuestLogProgress(); } catch {}
}

/**
 * 切点是按"某个日志目录"的事件算的（用户 2026-12-02：换了日志目录，记录的转生时间应该重置）。
 * 启动 / 改设置时对一遍：目录变了就清掉切点；老存档没记目录（logCutoffDir 为 undefined）只补记录、不清。
 */
function ensureCutoffDirMatches() {
  if (!settings || !settings.quests) return;
  const q = settings.quests;
  const cur = settings.logsPath || '';
  const dir = q.logCutoffDir;
  if (!q.logCutoff || !Object.keys(q.logCutoff).length) {
    if (dir !== undefined) { delete q.logCutoffDir; saveSettings(); }
    return;
  }
  if (settings.quests.logCutoff && dir === undefined) {
    // 老存档：有切点但没目录标记 -> 认作属于当前目录，只补记录不清（别无故抹掉用户的切点）
    settings.quests.logCutoffDir = cur;
    saveSettings();
    return;
  }
  if (dir !== undefined && dir !== cur) {
    appLog(`[任务] 日志目录变了（${dir || '空'} -> ${cur || '空'}），清掉转生切点`);
    clearPrestigeCutoffs();
  }
}

function rebuildQuestLogProgress() {
  ensureQuestsLoaded();   // 没有这一步，"未收录" 判断会把所有任务都当成未收录
  const byMode = {};
  for (const ev of questLogEvents) {
    const m = ev.mode || 'unknown';
    if (!byMode[m]) byMode[m] = [];
    byMode[m].push(ev);
  }
  // 转生切点：转生过的模式，把上一世的通知全部丢掉（用户 2026-11-22）。
  // 存的是"最近一批新手任务的第一条"的时间戳，见 src/prestige.js。
  const cutoffs = (settings && settings.quests && settings.quests.logCutoff) || {};
  const deniedMap = (settings && settings.quests && settings.quests.prestigeDenied) || {};
  const modes = {};
  // 先把每个模式的判定都算出来：日志里要能说清"为什么没触发" ——
  // 尤其是"转生痕迹被分到两个模式"这种最容易误判的情况（2026-11-30 用户踩到：
  // 两条伪造的新手任务接取一条落在 Regular、一条落在 Pve，各自只有 1 批，谁都不够）。
  const prestigeByMode = {};
  for (const [m, evs] of Object.entries(byMode)) {
    try {
      prestigeByMode[m] = detectPrestige(evs, questNameOf);
    } catch (e) {
      // 模组日志可能造出我们没见过的形状：认不出来就当没转生，别让整个任务识别挂掉
      appLog('[任务] 转生检测失败，按未转生处理：' + ((e && e.message) || e));
      prestigeByMode[m] = null;
    }
  }
  for (const [m, evs] of Object.entries(byMode)) {
    const prestige = prestigeByMode[m];
    const cut = Number(cutoffs[m]);
    const usable = Number.isFinite(cut) && cut > 0 ? evs.filter((ev) => !(Number(ev.dt) > 0 && Number(ev.dt) < cut)) : evs;
    const p = mergeQuestProgress(usable);
    // 认不出来的任务 id 单独记一行（见 unknownQuestLogged 的说明）。
    // 渲染层用 `known` 集合过滤，未收录的会被静默丢掉 —— 不记日志就完全查不出原因。
    for (const id of new Set([...p.checked, ...p.done, ...p.failed])) {
      if (unknownQuestLogged.has(id)) continue;
      let known = false;
      // 同理：`questsData.get(id)` 返回整份数据、恒为真，这条诊断等于没写。
      // 用户 2026-12-11 的日志里就是被它坑的 —— 游戏发了一条新任务的完成通知，
      // 库里没有，事件被渲染层静默丢掉，而日志里连一行「未收录」都没有。
      try { known = !!questsData.getTask(id); } catch {}
      if (known) continue;
      unknownQuestLogged.add(id);
      appLog(`[任务] 未收录的任务 ${id}（${m}）：游戏发了这条任务的通知，`
        + '但任务库里没有它，界面不会自动勾选或完成。把这一行发出来就能补进任务库。');
    }
    // **把检测结果写进日志**（用户 2026-11-30「没识别出来我转生」，但 app.log 里
    // 连一行 prestige 都没有 —— 到底 detectPrestige 返回了什么，完全看不见）
    if (prestige && prestige.prestige) {
      appLog(`[任务] ${m}：检测到转生（依据：${prestige.source}，时间 ${prestige.at ? new Date(prestige.at).toISOString() : '未知'}，分 ${prestige.batches} 批${prestige.inferred ? '，日志不全，按旧任务记录推断' : ''}）`);
    } else {
      // 判不出来时必须说清"差在哪"：批次不够？还是新手任务压根没接？
      const batches = (prestige && prestige.batches) || 0;
      const starterAt = evs
        .filter((ev) => STARTER_QUESTS.includes(String(ev.questId || '').toLowerCase())
          && (ev.status === 'started' || Number(ev.type) === 10))
        .map((ev) => {
          const ms = Number(ev.dt) < 1e12 ? Number(ev.dt) * 1000 : Number(ev.dt);
          return new Date(ms).toISOString().slice(0, 16).replace('T', ' ');
        })
        .sort();
      const others = Object.entries(prestigeByMode)
        .filter(([k, v]) => k !== m && v && v.batches > 0)
        .map(([k, v]) => `${k} 里有 ${v.batches} 批`);
      const hint = others.length
        ? `；注意 ${others.join('、')}新手任务接取 —— 转生痕迹可能被分到两个模式了`
        : '';
      appLog(`[任务] ${m}：未检测到转生（事件 ${usable.length} 条，新手任务接取 ${starterAt.length} 次、`
        + `分成 ${batches} 批，需要至少 2 批，或 1 批且前面还有旧任务记录${starterAt.length ? '；时间 ' + starterAt.join('、') : ''}）${hint}`);
    }
    modes[m] = {
      checked: [...p.checked],
      done: [...p.done],
      failed: [...p.failed],
      lastAt: p.lastAt || null,
      // 界面拿这个在「日志识别任务」的弹窗里提示要不要清掉上一世
      prestige,
      cutoff: Number.isFinite(cut) && cut > 0 ? cut : null,
      prestigeDenied: Number(deniedMap[m]) || 0,
    };
  }
  // 有切点但一条事件都不剩（切点前的通知被清掉 / 新目录没日志）：也补一条空条目，
  // 否则渲染层 `if (!m) return` 直接跳过，连"设了切点"都不知道（用户 2026-12-02）。
  for (const [m, cut] of Object.entries(cutoffs)) {
    if (modes[m]) continue;
    const at = Number(cut);
    if (!Number.isFinite(at) || at <= 0) continue;
    modes[m] = { checked: [], done: [], failed: [], lastAt: null, count: 0, prestige: null, cutoff: at, prestigeDenied: Number(deniedMap[m]) || 0 };
  }
  // count 给设置页「目录」那张卡用：重新读取后显示"上次读取 hh:mm:ss · N 条事件"
  questLogProgress = {
    at: Date.now(),
    count: questLogEvents.length,
    modes,
    ...(pendingCutoffClear ? { cutoffCleared: true } : {}),
  };
  pendingCutoffClear = false;
  try { broadcast({ questLogProgress }); } catch {}
}

/** 最多留这么多条任务通知：再多也只会拖慢合并、吃光内存，对界面没有任何帮助 */
const QUEST_LOG_MAX_EVENTS = 20000;
/** 去重集合的上限：超过就整体清空（代价只是可能重复统计几条，换来内存不炸） */
const QUEST_LOG_SEEN_MAX = 100000;

/**
 * 任务 id 别名表（PVE id -> regular id）的懒加载缓存。
 *
 * 读不到 / 文件是坏的都退化成空表 —— **别名表坏了不能连带任务识别一起挂**。
 * @type {Map<string,string>|null}
 */
let questAliasIndex = null;
/** 已经为哪些 id 打过"别名折回去了"的日志（只记一次，别把 app.log 刷满） */
const questAliasLogged = new Set();

function ensureQuestAlias() {
  if (questAliasIndex) return questAliasIndex;
  try {
    const doc = JSON.parse(fs.readFileSync(path.join(DATA_DIR, QUEST_ALIAS_FILE), 'utf-8'));
    questAliasIndex = aliasIndexOf(doc);
    const n = questAliasIndex.size;
    if (n) {
      appLog(`[任务] 任务编号别名表已加载：${n} 条（PVE 与 PVP 是两套编号）`);
    }
  } catch (e) {
    // 文件不存在是正常情况（老包没带），不吵；解析失败才值得说一句
    questAliasIndex = new Map();
    if (e && e.code !== 'ENOENT') {
      appLog(`[任务] 任务编号别名表读取失败，按没有别名处理：${(e && e.message) || e}`);
    }
  }
  return questAliasIndex;
}

function addQuestLogEvents(events) {
  const alias = ensureQuestAlias();
  let added = 0;
  for (const ev of events || []) {
    // **认不出来的就跳过**（用户 2026-11-23）：整合包/模组的任务 id 不在我们的库里，
    // 没必要为它保留任何东西 —— 之前是照单全收，日志一大就把内存吃到 4.5GB。
    if (!ev || !ev.questId) continue;
    if (ev.eventId && questLogSeen.has(ev.eventId)) continue;
    if (ev.eventId) questLogSeen.add(ev.eventId);
    // **PVE 的事件折回任务库里那条**（用户 2026-12-09）：同一个任务在 PVE / PVP 里
    // 是两个不同的 id，任务库只收了 PVP 那套。不折的话渲染层 `known` 集合会把它
    // 静默丢掉 —— 界面不勾选、不完成，日志里一个字都没有，只能靠猜。
    if (alias.size) {
      const mapped = resolveQuestId(alias, ev.questId);
      if (mapped !== ev.questId) {
        if (!questAliasLogged.has(ev.questId)) {
          questAliasLogged.add(ev.questId);
          const nm = questNameOf(mapped) || mapped;
          appLog(`[任务] 编号别名：${ev.questId} → ${mapped}（${nm}），这是同一任务在 PVE / PVP 下的两套编号，已折回任务库`);
        }
        ev.questId = mapped;
      }
    }
    // 通知里的 dt 是**秒**，统一成毫秒：转生切点、按时间过滤都拿它比大小，
    // 单位不统一就会把"几秒"当成"几毫秒"，切点直接失效（2026-11-22 踩过）。
    const dt = Number(ev.dt);
    if (Number.isFinite(dt) && dt > 0 && dt < 1e12) ev.dt = dt * 1000;
    questLogEvents.push(ev);
    added++;
  }
  // 上限：超了就从最旧的开始丢（转生切点/任务进度都按时间合并，丢最旧的损失最小）
  if (questLogEvents.length > QUEST_LOG_MAX_EVENTS) {
    questLogEvents.splice(0, questLogEvents.length - QUEST_LOG_MAX_EVENTS);
  }
  if (questLogSeen.size > QUEST_LOG_SEEN_MAX) {
    questLogSeen.clear();
    appLog('[任务] 去重记录超过上限，已清空（可能重复统计几条，不影响功能）');
  }
  if (added) rebuildQuestLogProgress();
  return added;
}

/** 启动时扫历史；只读日志，不动任务进度。
 *
 * @param {{all?:boolean}} [opts]
 *   `all: true` = **扫整个日志目录**（设置页「重新读取」用，用户 2026-12-11 要求）。
 *   默认（启动 / 换目录）只扫最近 12 个会话：再往前翻会把几个月前的"接取"重新灌进任务栏
 *   （用户报的"战争迷雾根本没这个任务却被勾上"就是 10 月的老通知）。完成/失败也一样，
 *   太老的记录不代表当前档案；需要更早的历史用截图添任务。
 *   手动重读是用户明确点的动作，全读；真读回老记录还有转生切点兜底（rebuildQuestLogProgress
 *   会按 cutoff 丢掉切点之前的事件）。
 */
function scanQuestLogHistory(opts = {}) {
  // 目录为空也要重算一次快照（用户 2026-12-02）：换目录/清空目录后，
  // 设置页会一直停在**上一个目录**的「N 条生效」，看着像扫描没生效。
  if (!settings || !settings.logsPath) { rebuildQuestLogProgress(); return 0; }
  const all = opts.all === true;
  try {
    const scan = scanLogRoot(settings.logsPath, { all, maxSessions: 12, log: appLog });
    // 新目录扫到 0 条 = 之前那些事件已经不在这个目录里了，必须重算，
    // 否则界面还显示旧目录的数字（用户 2026-12-02 点名要的）。
    const added = addQuestLogEvents(scan.events);
    if (!added) rebuildQuestLogProgress();
    if (all) {
      // 手动重读要留一行凭据：用户点了按钮、界面数字没变时，能看出到底是"扫了但没新事件"
      // 还是"根本没扫到东西"（会话数 0 = 目录选错了）。
      appLog(`[任务] 重新读取：目录里共 ${scan.totalSessions} 个会话（本次扫描 ${scan.sessions} 个），`
        + `读到 ${scan.events.length} 条通知，其中新增 ${added} 条`);
    }
    return added;
  } catch (e) {
    appLog(`[任务] 历史日志扫描失败：${(e && e.message) || e}`);
    // 路径不存在/读不动：同样要重算，把旧目录的条数清掉
    try { rebuildQuestLogProgress(); } catch {}
    return 0;
  }
}
// 这一局的小地图是不是"自动打开的"：只有自动打开的才在局末关掉。
// 用户本来就常开小地图（miniVisible=true）的话，不能打完一局就被关掉。
// 2026-11-12 用户明确要求「自动开图不管开没开地图都按原本设计办事」，
// 一度改成"常开也一律托管"的版本已回滚。
let autoMiniOpened = false;

/** 开始匹配：把小地图叫出来。
 *
 * 2026-11-22 同一个用户又报「自动开关不起效」：日志里是
 *   `[自动开图] 开始匹配：小地图本来就开着，保持原样` / `本局结束：小地图不是自动打开的，保持原样`
 * —— 他**一直勾着「显示小地图」**，于是自动开关两头都不动作，对他来说功能等于不存在。
 *
 * 所以恢复"接管"语义（2026-11-15 曾这么改过，被「按原本设计办事」那句回滚，这次按最新反馈再改）：
 * 只要「开始匹配自动打开、一局结束自动关闭」开着，这一局就由软件管 —— 该开就开、局末该收就收。
 * 想一直显示的用户把那个开关关掉即可，设置页文案里已经写清楚。
 */
function openMiniForMatch() {
  if (!settings) return;
  const wasOpen = !!(settings.miniVisible && miniAlive() && miniWin.isVisible());
  autoMiniOpened = true;   // 本局由自动开关接管，局末要收起
  if (wasOpen) {
    appLog('[自动开图] 开始匹配：小地图本来就开着，本局由自动开关接管（局末自动收起）');
    return;
  }
  settings.miniVisible = true;
  applyMiniVisible();
  appLog('[自动开图] 开始匹配：已打开小地图');
}

/** 一局结束：把小地图收起来。
 *
 * 用户 2026-11-22 的要求：「无论手动还是自动，只要开了自动开关小地图，就固定匹配打开、结束关闭」。
 * 所以这里**不再看"这一局是不是自动打开的"** —— 只要开关开着，局末一律收起；
 * 开关没开就一概不碰（手动开着的雷达不能被关掉）。
 */
function closeMiniAfterRaid(reason = '本局结束') {
  if (!settings) return;
  if (settings.autoShowMap === false) {
    appLog(`[自动开图] ${reason}：自动开图开关没开，小地图保持原样`);
    return;
  }
  const wasOpen = !!(settings.miniVisible && miniAlive() && miniWin.isVisible());
  autoMiniOpened = false;
  settings.miniVisible = false;
  applyMiniVisible();
  appLog(`[自动开图] ${reason}：已关闭小地图${wasOpen ? '' : '（本来就关着）'}`);
}

/**
 * 会话目录里最新写入距今多久（"· 最后写入 3 分钟前"）。读不到就返回空串。
 *
 * 用来一眼判断"软件是不是在盯着一个已经没人写的旧目录"——用户 2026-11-22 报
 * 「不会自动切换地图」+「自动开小图没效果」，日志里看就是它一直盯着 11-20 的会话。
 */
function sessionAgeNote(root, session) {
  try {
    const dir = path.join(String(root || ''), String(session || ''));
    let newest = 0;
    for (const f of fs.readdirSync(dir)) {
      if (!/application_\d+\.log$/i.test(f)) continue;
      try { newest = Math.max(newest, fs.statSync(path.join(dir, f)).mtimeMs); } catch {}
    }
    if (!newest) return '';
    const min = Math.round((Date.now() - newest) / 60000);
    const txt = min < 1 ? '刚刚' : min < 60 ? `${min} 分钟前` : `${(min / 60).toFixed(1)} 小时前`;
    const warn = min >= 360 ? '（⚠ 可能不是游戏正在写的目录）' : '';
    return ` · 最后写入 ${txt}${warn}`;
  } catch { return ''; }
}

// ── 三狗追踪提醒（用户 2026-11-22，只做 PVE）────────────────────────────────
// 数据：eftarkov 的上报页（本地 / 线上两个范围）。开始匹配那一刻日志里还没有地图，
// 所以先用"软件当前显示的图"，进图（scene-preset）拿到真图后再补一次；一局只提醒一次。
let goonCache = { at: 0, reports: [], error: null };
let goonBusy = false;
let goonAlertedRaid = false;
// 上一次提醒过的图（用户 2026-11-22：连续开好几把同一张图，不要反复弹）。
// 换一张图才清掉 —— 他换图了说明这是新的判断对象。
let goonLastMapKey = null;
const GOON_TTL = 5 * 60 * 1000;   // 上报 5 分钟内不重复抓

/** 拉一次（带 5 分钟缓存）。失败保留旧数据，返回里带 error 供排查 */
async function refreshGoon(force = false) {
  if (!force && Date.now() - goonCache.at < GOON_TTL && goonCache.reports.length) return goonCache;
  try {
    const reports = await fetchGoonReports();
    goonCache = { at: Date.now(), reports, error: null };
    appLog(`[提醒] 上报记录已更新：共 ${reports.length} 条（本地和线上合并）`);
  } catch (e) {
    goonCache = { ...goonCache, at: Date.now(), error: (e && e.message) || String(e) };
    appLog(`[提醒] 拉取上报记录失败：${goonCache.error}`);
  }
  return goonCache;
}

/**
 * 该不该提醒。只在 PVE、只在这四张图、一局只提醒一次。
 * @param {string} mapKey 玩家要打的图（customs/woods/lighthouse/shoreline）
 * @param {string} mapName 中文名，写进日志
 */
function maybeGoonAlert(mapKey, mapName, evTs) {
  if (!settings || settings.goonAlert === false) return;
  // 启动时会回放历史日志：那种 scene-preset 的时间戳是几小时甚至几天前，不能拿来提醒
  // （用户 2026-11-22 实测：开程序回放了上一局海岸线，把这一局灯塔的提醒额度用掉了）
  const ts = Number(evTs);
  if (Number.isFinite(ts) && ts > 0 && Date.now() - ts > 10 * 60 * 1000) {
    appLog(`[提醒] ${mapName}：这是历史进图记录（${Math.round((Date.now() - ts) / 60000)} 分钟前），不提醒`);
    return;
  }
  if (state.gameMode !== 'pve') return;             // PVP / PVPS 不做
  if (!mapKey || !GOON_MAP_KEYS.includes(mapKey)) return;
  if (goonAlertedRaid || goonBusy) return;
  // 连续开同一张图只提醒第一次（用户 2026-11-22）。
  // 中间换过别的图就算打断，回到这张图时重新允许提醒。
  if (goonLastMapKey && goonLastMapKey !== mapKey) goonLastMapKey = null;
  if (goonLastMapKey === mapKey) {
    appLog(`[提醒] ${mapName}：刚提醒过，连续打同一张图不再弹`);
    return;
  }
  goonBusy = true;
  refreshGoon().then((c) => {
    const a = pickGoonAlert(c.reports, mapKey);
    if (!a.hit) {
      appLog(`[提醒] ${mapName}：最近 ${a.recent.length} 次上报里没有这张图，不提醒`);
      return;
    }
    goonAlertedRaid = true;
    goonLastMapKey = mapKey;
    appLog(`[提醒] ${mapName}：最近 ${a.recent.length} 次上报里有 ${a.count} 次是这张图（${a.scopes.join('、')}），弹出提醒`);
    broadcast({ goonAlert: { at: Date.now(), mapKey, mapName, ...a } });
    // 三狗提醒是**一次性事件**，不能赖在持久 state 里。
    // 否则之后每次新开窗口（大地图用的也是 map.html，goonShownAt 从 0 开始）都会收到
    // 这条旧 at，一比对就再弹一次 —— 用户 2026-11-25 报「每次打开大地图都弹三狗提醒」。
    // broadcast 已经把 payload 浅拷贝发给当时所有窗口了，这里摘掉不影响它们收到那一次。
    delete state.goonAlert;
  }).catch((e) => appLog(`[提醒] 弹出提醒失败：${(e && e.message) || e}`))
    .finally(() => { goonBusy = false; });
}

function feedAutoShow(ev) {
  if (!autoShow) return;
  const act = autoShow.feed(ev);
  if (act === 'show') openMiniForMatch();
  else if (act === 'minimize') closeMiniAfterRaid();
}

/**
 * 把主窗口带到前台（资料库「在地图上查看」、钥匙跳转这类场景用）。
 * 和自动开小地图的区别：这里不写 [自动开图] 日志 —— 那是自动开图的专用痕迹，
 * 混进来排查"地图为什么自己弹出来"时会误判。
 */
function focusMainWindow() {
  if (!mainWin || mainWin.isDestroyed()) return false;
  try {
    if (mainWin.isMinimized()) mainWin.restore();
    if (!mainWin.isVisible()) mainWin.show();
    if (!VERIFY_QUIET) mainWin.focus();
    return true;
  } catch (e) {
    appLog(`[跳转] 打开主窗口失败：${e.message}`);
    return false;
  }
}

function broadcastRaidAlerts(list) {
  for (const a of list) {
    appLog(`[响铃] ${a.kind === 'countdown' ? '进图倒计时' : '匹配成功'}响铃${a.remain ? `（还剩 ${a.remain} 秒）` : ''}`);
    broadcast({ raidAlert: { kind: a.kind, at: a.at, remain: a.remain || 0 } });
    // 提示音是**事件**不是状态：广播完就清掉，别让后续每一条状态推送
    // （定位/换图/日志摘要…）都把同一条提示音再带一遍 —— 那会让窗口重载后
    // 还可能补响一次，也让"到底响了几次"没法从状态里看出来。
    state.raidAlert = null;
  }
}

/** 把下一个待响的提示排成定时器（倒计时的几声落在两条日志之间，只能靠定时器） */
function scheduleRaidAlert() {
  if (raidAlertTimer) { clearTimeout(raidAlertTimer); raidAlertTimer = null; }
  if (!raidAlerts) return;
  const at = raidAlerts.nextAt();
  if (at == null) return;
  raidAlertTimer = setTimeout(() => {
    raidAlertTimer = null;
    if (!raidAlerts) return;
    const due = raidAlerts.due();
    if (due.length) broadcastRaidAlerts(due);
    scheduleRaidAlert();
  }, Math.max(0, at - Date.now()));
}

function feedRaidAlerts(ev) {
  if (!raidAlerts) return;
  const immediate = raidAlerts.feed(ev);
  if (immediate.length) broadcastRaidAlerts(immediate);
  scheduleRaidAlert();
}

function applyLogEvent(ev) {
  // 日志里每出现一次 Session mode（切角色 / 进局都会写）就立刻重判模式：
  // 清掉 3 秒缓存再判，不然玩家在菜单里切到 PVPS 要等下一局才认。
  if (ev.type === 'session-mode') {
    modeCacheAt = 0;
    refreshGameMode();
    return;
  }
  // 倒计时开始（GameSpawned）：这一刻起才开始算「最后 8 秒」
  if (ev.type === 'game-spawned' && !countdownSeen) {
    countdownSeen = true;
    raidSeenAt = Date.now();
    enteredMap = false;  // 还在倒计时，加载画面不许截图
    // 真正进场了：把上一局 / 加载画面里攒的「连续没效果」清零。
    // 不清的话，加载画面里按的那几次会带到落地那一刻，刚能动就开始冷却（见 auto-shot.js）。
    try { if (autoShotRunner) autoShotRunner.resetStreak('进图'); } catch {}
    // 用户 2026-11-26：GameSpawned 那一刻还是加载画面，截出来是废图。
    // 等 5 秒（倒计时约 10 秒，此时画面正常、人还没动）再补一张，记下落地位置。
    setTimeout(() => { try { if (autoShotRunner) autoShotRunner.forceShoot('进图'); } catch {} }, 5000);
    if (settings && settings.autoShot.enabled) {
      appLog('[自动截图] 进入倒计时，等真正进场后再自动按键');
    }
  }
  // 倒计时结束 / 已进图：从这里起才允许自动截图（倒计时那几十秒截的是加载画面）。
  if ((ev.type === 'game-starting' || ev.type === 'game-started') && countdownSeen && !enteredMap) {
    enteredMap = true;
    appLog('[自动截图] 已进场，开始自动截图');
    try { syncAutoShotContext(); } catch {}
  }
  feedRaidAlerts(ev);
  feedAutoShow(ev);
  // 回到菜单 = 本局结束（见 src/parsers.js 第 6 条）：自动截图别在菜单里瞎按键，
  // 自动开图那边也会顺手把窗口收起来。
  if (ev.type === 'profile-selected' && raidSeen) {
    raidSeen = false;
    // 「进场倒计时」标志也一起清：下一局必须重新等它自己的 GameSpawned。
    // 不清的话下一局的场景加载阶段就会被当成"已在局内"（见下面 scene-preset 的注释）。
    countdownSeen = false;
    raidSeenAt = 0;
    enteredMap = false;
    syncAutoShotContext();
    goonAlertedRaid = false;   // 下一局可以再提醒一次
    appLog('[对局] 本局结束');
  }
  let raidCode = null;
  let newRaid = false;
  if (ev.type === 'scene-preset') { raidCode = ev.raidCode; newRaid = true; }
  else if (ev.type === 'network-game-create') { raidCode = ev.raidCode; newRaid = true; }
  else if (ev.type === 'transit') return; // 仅参考

  // 匹配开始 / 匹配成功 = 上一局彻底结束（用户 2026-11-21：「如果一直在玩同一个地图匹配了
  // 好几次，下一次匹配把路径删除」）。同一张图连续开局时，从"匹配"到"场景加载完"这一段
  // 会一直挂着上一局的轨迹，看着像"这条路线是我现在这局的"。
  // 两个事件都接：有的日志版本只写「匹配完成」没有「开始匹配」（见 auto-show 的注释），
  // 清空本身是幂等的，重复触发不会有副作用。
  // 同样只在"轨迹比这次匹配更旧"时清 —— 回放历史日志时不能把当前定位抹掉。
  if ((ev.type === 'matching-start' || ev.type === 'matching-completed')
      && (state.positionAt == null || !Number.isFinite(ev.ts) || state.positionAt < ev.ts)) {
    const had = (state.trail && state.trail.length) || state.position;
    if (had) {
      appLog(`[对局] ${ev.type === 'matching-start' ? '开始匹配' : '匹配成功'}：清空上一局的 ${(state.trail || []).length} 个轨迹点和玩家位置`);
      broadcast({ trail: [], position: null, quaternion: null, headingDeg: null, positionAt: null, lastFile: null });
    }
    // 清空截图目录（用户 2026-11-27 选方案 A：每次匹配清空）。
    // 游戏自动截图 + 软件按 F2 截的都堆在这里，不清理会越积越多。
    clearScreenshotsDir(ev.type === 'matching-start' ? '开始匹配' : '匹配成功');
    // 新的一局开始了：把提醒额度复位。**不在这里提醒** —— 匹配那一刻日志里还没有地图，
    // 拿软件当前显示的图猜会猜错（实测显示海岸线、实际进的是灯塔），
    // 而 scene-preset 通常只在 1~2 秒后就到，那时地图是确定的。
    goonAlertedRaid = false;
  }

  // 进图行 = 新一局（或过图）：上一局的玩家位置与轨迹都不再适用，
  // 否则新局一开始就会在图上留一条上一局的假路线，并且玩家箭头停在旧位置。
  // 只在"轨迹比这次进图更旧"时才清：应用启动/重连日志时会回放历史进图行，
  // 那种情况下不能把当前这一局的定位抹掉。
  if (newRaid && (state.positionAt == null || !Number.isFinite(ev.ts) || state.positionAt < ev.ts)) {
    const had = (state.trail && state.trail.length) || state.position;
    if (had) appLog(`[对局] 新的一局（${ev.bundle || ev.raidCode || ev.type}）：清空 ${state.trail.length} 个轨迹点和玩家位置`);
    broadcast({
      trail: [], position: null, quaternion: null, headingDeg: null,
      positionAt: null, lastFile: null, floor: 'auto',
    });
    // 队友上一局留下的位置同样作废（同一张图开新局时最明显）：
    // 本机先清掉"进新局之前收到的"那些点，再告诉服务端清掉我那份并广播给其他人。
    if (room) {
      const dropped = room.newRaid(Number.isFinite(ev.ts) ? ev.ts : Infinity);
      if (dropped) appLog(`[对局] 新的一局：清掉 ${dropped} 个队友的残留位置`);
    }
  }

  if (raidCode) {
    // 识图统一走 mapsData.getByRaidCode：活动图（工厂疫区 factory_event）和主图共用 key，
    // 这里要是自己去查 RAIDCODE_TO_MAPKEY，人在疫区里会给你开普通工厂。
    const detail = mapsData.getByRaidCode(raidCode);
    if (!detail) {
      appLog(`[地图] 认不出的对局编号 ${raidCode}（来自 ${ev.type}）：日志里有这张图，但地图表里没有`);
    } else if (detail.id !== state.mapId) {
      appLog(`[主地图] 切换到 ${detail.name}（${detail.key}，由 ${ev.type} 触发，对局编号 ${raidCode}）`);
      broadcast({ mapId: detail.id, mapKey: detail.key, floor: 'auto', lastMapSource: 'logs' });
    }
    // 三狗提醒：进图时地图是确定的，用它再判一次（匹配阶段可能还没识别出这张图）
    // **detail 可能是 null**（日志里有这张图、映射表里没有，见上面的 UNMAPPED 分支）——
    // 直接读 .key 会让主进程整个崩掉（用户 2026-11-26 破冰船的现场）。
    if (detail) maybeGoonAlert(detail.key, detail.name, ev.ts);
    // 认出进图行 = 这一局真的开始了（自动截图只在这之后才敢按键，免得在大厅里刷截图）
    if (!raidSeen) {
      raidSeen = true;
      // 这里只记「这一局开始了」——自动截图的起点是后面的 GameSpawned（倒计时开始），
      // 场景加载阶段就开始按键会截到加载画面（用户 2026-11-15 复报）。
    }
    // **新一局 = 倒计时标志必须重来一次**（用户 2026-11-17："你在匹配的时候就自动截图"）。
    //
    // countdownSeen 原来只置位不清零（只有应用启动时才复位），于是上一局的 true 留到下一局：
    // 玩家一点匹配 → 日志写 scene-preset → raidSeen 置 true，而 countdownSeen 还是上一局的
    // 残留 true → inRaidNow() 立刻为真 → 加载画面那 1~2 分钟里自动截图拼命按 F2（实测
    // 16:06:34 开始按、16:08:24 才真正进场，中间 110 秒全是废操作），3 次拿不到新坐标就
    // 自己进冷却，玩家落地时功能已经躺平。
    // 现在每局的场景加载都把标志清掉，必须等这一局自己的 GameSpawned。
    if (newRaid && countdownSeen) {
      countdownSeen = false;
      raidSeenAt = 0;
      enteredMap = false;
    }
    syncAutoShotContext();
    refreshGameMode(); // 换局 = 可能换模式（PVE/PVP 混着玩）
  }
  // 认不出来的 bundle 由 logWatcherStatus('unknown-map') 统一记日志（见 startWatchers）
  broadcast({ logSummary: { ...state.logSummary, lastEvent: ev } });
}

function applyPosition(pos) {
  const detail = state.mapId ? mapsData.getById(state.mapId) : null;
  // 玩家坐标按图校正（用户 2026-12-10 给同位点：游戏坐标 -> 软件底图坐标）。
  // 只动玩家点/轨迹的 x/z，y 保持游戏原值（楼层自动切层照旧按 y 落区间判）。
  // 地图、图标、任务点不碰 —— 那套走 eftarkov 标定，和玩家定位是两码事。
  let playerPos = pos;
  if (detail) {
    try {
      const fixed = require('./src/player-coords').correct(detail.key, pos);
      if (fixed.corrected) {
        playerPos = { ...pos, x: fixed.x, z: fixed.z };
        appLog(`[定位] 坐标校正 ${detail.key}：${Number(pos.x).toFixed(1)}, ${Number(pos.z).toFixed(1)}`
          + ` → ${Number(fixed.x).toFixed(1)}, ${Number(fixed.z).toFixed(1)}`);
      }
    } catch (e) { appLog(`[定位] 坐标校正失败：${(e && e.message) || e}`); }
  }
  const headingDeg = pos.quaternion ? require('./src/projection').quaternionToEuler(pos.quaternion)[0] : null;
  // 每次定位都记一行坐标（用户 2026-12-09：「手动截图的坐标也要放在日志里」）。
  // 原来日志里只有"自动截图按了第 N 次"，一个坐标都没有 —— 出问题时只能盯地图上的点，
  // 而地图又不写日志。手动按游戏截图键 / F7 补拍 / 定时自动截图走的都是这里，一并覆盖。
  try {
    const f = (v) => (Number.isFinite(Number(v)) ? Number(v).toFixed(1) : '?');
    appLog(`[定位] 截图定位：x ${f(playerPos.x)}，z ${f(playerPos.z)}，y ${f(playerPos.y)}（截图 ${pos.file || '未知文件'}）`
      + (detail ? `（${detail.name || detail.key}）` : '（还没认出地图）'));
  } catch {}
  const trail = [...state.trail, { x: playerPos.x, z: playerPos.z, at: pos.at, file: pos.file }].slice(-200);
  broadcast({
    position: { x: playerPos.x, y: playerPos.y, z: playerPos.z },
    quaternion: pos.quaternion,
    headingDeg,
    trail,
    positionAt: pos.at || Date.now(),
    lastFile: pos.file,
  });
  pushPosition(); // 房间里的队友也要看到这次定位（截图定位是事件式的，有就发）
  // 自动截图：拿到定位说明按键真的生效了（清掉"连续没效果"的计数，必要时解除暂停）
  if (autoShotRunner) autoShotRunner.notePosition();
  // 自动删除截图文件（读取后删除）。
  // 只删局内用于定位的截图：局外/藏身处截的图不该被后台顺手清掉。
  if (settings.autoDeleteScreenshots && pos.file && inRaidNow()) {
    const full = path.join(settings.screenshotsPath, pos.file);
    fs.unlink(full, () => {});
  }
}

// ---------------------------------------------------------------------------
// 窗口
// ---------------------------------------------------------------------------
let mainWin = null;
let miniWin = null;
// 当前这个小地图窗口是"不透明"还是"透明"建的。
// 渲染层要靠它决定雷达画圆形还是方形 —— 而不是去改用户的 settings.miniShape
// （原来是把用户设置直接改成 square，用户改回圆形又黑，等于把设置当开关用，2026-11-30 修）。
let miniOpaqueMode = null;
let miniWatchdog = null;
let miniHidden = false; // 小地图当前是否处于"隐藏"意图（hide() 与 blur 事件有竞态，靠它兜住）
// 雷达窗口边长（CSS px）：**跟着配置走**（设置页里能拖，改动即时生效）。
// 以前是写死的常量，于是"雷达图太小/太大"只能改代码；现在统一走这个函数，
// 拖动、看门狗自愈、钳制工作区都用同一个值，不会再出现"两处尺寸对不上"。
function miniSize() {
  return clampMiniSize(settings && settings.miniSize);
}

// ---------------------------------------------------------------------------
// 小地图窗口健康检查：透明无边框窗口在 Windows 上可能被系统吞掉层级/停止重绘/崩溃，
// 一旦发生就"看起来窗口消失了"。这里做日志 + 自愈（置顶、强制重绘、必要时重建）。
// ---------------------------------------------------------------------------
/**
 * 往控制台写一行，**绝不能因为控制台出问题而崩主进程**。
 * 踩过：用管道/重定向拉起应用时，父进程一退出 stdout 就断了，
 * console.log 会抛 EPIPE，未捕获异常直接弹"主进程 JavaScript 错误"。
 */
function consoleLog(prefix, msg) {
  try {
    console.log(prefix, msg);
  } catch {}
}

// 小地图诊断日志：以前单独写 userData/mini.log（还会按天滚到 logs\）。
// 用户 2026-12-10：「不要把日志分出来，就全部放在一个文件里面」——
// 现在直接混进 app.log，带 `[mini]` 前缀，只保留一个日志文件。
// 这两个函数留着是为了兼容旧调用点（退出前要 flush 之类），行为是空的。

function flushMiniLog() {
  miniLogTimer = null;
}

function gpuFeatCn(v) {
  const s = String(v || '');
  if (s.startsWith('disabled_software')) return '软件（硬件已禁用）';
  if (s.startsWith('unavailable_software')) return '不可用（软件）';
  if (s === 'enabled_on') return '开启';
  if (s === 'enabled_off' || s === 'disabled_off') return '关闭';
  if (s === 'unavailable_off') return '不可用';
  return s || '未知';
}

function logStamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

const MINI_WHY_CN = {
  startup: '启动', 'config-on': '设置里打开', 'toggle-on': '快捷键打开', 'toggle-restore': '快捷键恢复',
  watchdog: '健康检查', ensure: '确保存在', 'visual-test': '自检',
  closed: '窗口关闭', hide: '窗口隐藏', hidden: '窗口不可见', blur: '失焦', unresponsive: '无响应',
};
function miniWhyCn(why) { return MINI_WHY_CN[why] || why || '未知'; }

function miniLog(msg) {
  consoleLog('[小地图]', msg);
  appLogQueue.push(`${logStamp()} [小地图] ${msg}\n`);
  if (!appLogTimer) appLogTimer = setTimeout(flushAppLog, LOG_FLUSH_MS);
}

// 地图识别诊断日志（userData/app.log）：记录会话切换、地图切换、认不出来的图。
// 用户报"没切换地图"时，先看这个文件就能定位是日志没读到、还是 bundle 名没认出来。
//
// **异步缓冲写**（用户 2026-11-29：日志越加越多，担心卡顿）。
// 原来是 statSync + appendFileSync，每次写都是两次同步 IO 钉住主进程；
// 缩放滑块那种高频操作一次能刷十几行，主进程就跟着一顿一顿的。
// 现在先进内存队列，200ms 合并成一次异步 append —— 顺序不变，主进程不阻塞。
// 合并写盘状态在模块顶部初始化；不能在这里再次归零，否则会丢掉启动诊断。
function flushAppLog() {
  appLogTimer = null;
  if (!appLogQueue.length || appLogFlushing) return;
  const chunk = appLogQueue.join('');
  appLogQueue = [];
  appLogLineCount += chunk.split('\n').length - 1;
  appLogFlushing = true;
  try {
    const file = path.join(app.getPath('userData'), 'app.log');
    // 用户 2026-12-10：「不要把日志分出来，就全部放在一个文件里面」——
    // 不再按天/按大小滚到 logs\，永远只追加 Aquamap_data\app.log 这一个文件。
    fs.appendFile(file, chunk, () => {
      appLogFlushing = false;
      if (appLogLineCount > APP_LOG_TRIGGER_LINES) {
        const n = trimAppLog(file);
        if (n != null) appLogLineCount = n;
      }
      if (appLogQueue.length && !appLogTimer) appLogTimer = setTimeout(flushAppLog, LOG_FLUSH_MS);
    });
  } catch { appLogFlushing = false; }
}

function appLog(msg) {
  const line = `${logStamp()} ${msg}\n`;
  consoleLog('[app]', msg);
  appLogQueue.push(line);
  if (!appLogTimer) appLogTimer = setTimeout(flushAppLog, LOG_FLUSH_MS);
}

function miniAlive() {
  return !!miniWin && !miniWin.isDestroyed();
}

/**
 * 大地图收起/销毁后，主动让小地图重画一帧。
 *
 * 大地图是整屏置顶窗口，打开期间小地图被完全遮住 —— Chromium 判定它"不可见"，
 * 合成器不再出帧。渲染进程里的 state 其实一直是新的（每次截图都 broadcast 了），
 * 但屏幕上停在遮挡前那一帧，于是看着像"小地图不刷新了"；重建/重新显示窗口
 * 会顺手 invalidate() 一次，所以"重新打开小地图才好"（用户 2026-12-11 报的就是这个）。
 *
 * 根治是建窗时 `backgroundThrottling: false`（见 createMiniWindow），这里再补一枪：
 * 有些机器上合成器已经彻底停了，光靠"不节流"叫不醒，得显式要一帧。
 */
function repaintMiniAfterBigmap(reason) {
  if (!miniAlive()) return;
  try {
    miniWin.webContents.invalidate();
    // 用户 2026-12-13：「大地图导致小地图雷达不更新的 bug 又犯了」。
    // `invalidate()` 只重画像素，碰不到渲染层那个卡死的 rAF 哨兵 —— 必须让渲染层
    // 自己再排一帧（view.invalidate()），才能把"被遮挡时暂停的 requestAnimationFrame"续上。
    // 光靠 visibilitychange 不够：窗口被盖住时 document.hidden 仍是 false，事件根本不来。
    miniWin.webContents.send('mini:force-repaint', reason);
    miniLog('大地图收起后请求重绘一帧');
  } catch {}
}

function miniStatus() {
  const alive = miniAlive();
  let scaleFactor = null;
  if (alive) {
    try { scaleFactor = screen.getDisplayMatching(miniWin.getBounds()).scaleFactor; } catch {}
  }
  return {
    radar: !(settings && settings.miniRadar === false),   // 总开关
    enabled: !!(settings && settings.miniVisible) && !(settings && settings.miniRadar === false),
    alive,
    visible: alive ? miniWin.isVisible() : false,
    crashed: alive ? miniWin.webContents.isCrashed() : false,
    focusable: alive && typeof miniWin.isFocusable === 'function' ? miniWin.isFocusable() : null,
    ignoreMouseEvents: !!miniIgnoreMouse,
    // 全局输入钩子的现状（自检/排查"鼠标卡"时用：正常情况下不带 radar-hover 就该是 off）
    inputHook: inputHookState(),
    scaleFactor,
    bounds: alive ? miniWin.getBounds() : null,
  };
}

// 点击穿透状态（Electron 没有对应的读取 API，自己记一份）
let miniIgnoreMouse = false;
// 解锁小条：位置由渲染层上报（DIP，相对窗口左上角），命中判定在主进程做
// （实测 Windows 上 setIgnoreMouseEvents(true,{forward:true}) 并不会把真实鼠标移动
//   转发给渲染层，所以只能像拖动那样在主进程轮询光标）
//   near  = 光标放在雷达圆盘上（或小条上）  -> 让渲染层把「锁/解锁」显示出来
//   onBar = 光标正好在小条上               -> 临时恢复交互，按钮才点得到
let miniUnlockRect = null;
let miniCenterRect = null;   // 「人居中」按钮的矩形（渲染层上报，和 miniUnlockRect 同一套）
let miniUnlockNear = false;
let miniUnlockOnBar = false;
let miniUnlockTimer = null;
// 全局输入钩子的"雷达悬停"状态：radarHookOn 是已经生效的值，radarHookSince 记
// "与它不一致是从什么时候开始的"，用来做 180ms 稳定期（见 startMiniUnlockWatch）。
let radarHookOn = false;
let radarHookSince = 0;

function stopMiniUnlockWatch() {
  if (miniUnlockTimer) { clearInterval(miniUnlockTimer); miniUnlockTimer = null; }
  // 不轮询了就不再需要全局钩子（滚轮缩放只在"光标压在圆盘上"时才用得上）
  setInputHook('radar-hover', false);
  radarHookOn = false;
  radarHookSince = 0;
  // 解锁后必须把"放在雷达上"的状态清掉，否则渲染层会一直显示锁/解锁小条
  if (miniUnlockNear || miniUnlockOnBar) {
    miniUnlockNear = false;
    miniUnlockOnBar = false;
    if (miniAlive()) {
      try { miniWin.webContents.send('mini:lock-hot', { near: false, onBar: false }); } catch {}
    }
  }
}

/** 锁定（点击穿透）期间轮询光标：放在雷达上显示按钮，只在小条上才接管鼠标 */
function startMiniUnlockWatch() {
  stopMiniUnlockWatch();
  if (!miniAlive() || !settings.miniClickThrough) return;
  miniUnlockTimer = setInterval(() => {
    if (!miniAlive() || !settings.miniClickThrough) return stopMiniUnlockWatch();
    try {
      const b = miniWin.getBounds();
      const c = screen.getCursorScreenPoint();
      const cx = b.x + b.width / 2, cy = b.y + b.height / 2;
      const rDisc = b.width / 2 + 4; // 圆盘半径（窗口是正方形，圆盘铺满）
      const dx = c.x - cx, dy = c.y - cy;
      const onDisc = dx * dx + dy * dy <= rDisc * rDisc;
      // 兜底（渲染层还没上报时）：跟 CSS 对齐 —— #mini-lockbar 是 right/bottom: 3px、
      // 按钮约 52×21。原来写 y: height-30 / h: 24，比实际按钮**往上多出 8px**，
      // 于是「解锁」上方几个像素点不透（用户 2026-11-16 一并报的）。
      // 按钮已挪进圆内（CSS right/bottom: 15%），兜底矩形跟着算：约 52x21
      const r = miniUnlockRect || { x: b.width - 55, y: b.height - 24, w: 52, h: 21 };
      // 容差 3px：大了会挡住游戏点击（2026-11-16 的教训，test/mini-button-hit 盯着）。
      // **注意**：3px 只吸收亚像素抖动，光标压在按钮边缘一点仍可能判定不中 ——
      // 那条路由下面的「兜底矩形」和渲染层的 hot=onBar 一起兜（见 onLockHot 注释）。
      const pad = 3;
      // 判定用**两个矩形取或**（用户 2026-11-27：笔记本用户光标压在「解锁」上仍判定不中，
      // 按钮淡出点不了）。渲染层上报的矩形和按 CSS 算的兜底矩形**任一命中**就算在按钮上 ——
      // 笔记本集显/软件渲染时上报值偶尔和实际按钮差几个像素，只认一个矩形就会整块漏掉。
      const hitRect = (rect) => c.x >= b.x + rect.x - pad && c.x <= b.x + rect.x + rect.w + pad
        && c.y >= b.y + rect.y - pad && c.y <= b.y + rect.y + rect.h + pad;
      const FALLBACK_BAR = { x: b.width - 55, y: b.height - 24, w: 52, h: 21 };
      const onBarHit = hitRect(r) || hitRect(FALLBACK_BAR);
      // 右上角「人居中」按钮：和右下角小条**完全同一套** —— 用渲染层上报的矩形判定，
      // 上报还没到就退回按位置估算（right/top 12px，约 62×22，留 10px 容差）。
      const cr = miniCenterRect;
      const onCenterBtn = cr
        ? (c.x >= b.x + cr.x - pad && c.x <= b.x + cr.x + cr.w + pad
           && c.y >= b.y + cr.y - pad && c.y <= b.y + cr.y + cr.h + pad)
        // 兜底（渲染层还没上报时）：跟 CSS 对齐 —— #mini-center 是 right:2px / top:6px、
        // 约 62×22，所以只认 6~30 这一条，别像原来那样放到 4~42（上下各多一截）。
        : (c.x >= b.x + b.width - 84 && c.x <= b.x + b.width - 2
           && c.y >= b.y + 6 && c.y <= b.y + 30);
      const onBar = onBarHit || onCenterBtn;
      const near = onDisc || onBar;
      // 光标压在圆盘上才装全局钩子（滚轮缩放要靠它），离开就卸 —— 见 bindInputHook 的注释。
      // 中间加一道 180ms 的"稳定期"：光标在圆盘边缘抖一下就往系统上装/卸一次钩子，
      // 每次启停都要重建系统级钩子，比一直挂着还糟。
      if (near !== radarHookOn) {
        if (!radarHookSince) radarHookSince = Date.now();
        else if (Date.now() - radarHookSince >= 180) {
          radarHookOn = near;
          radarHookSince = 0;
          setInputHook('radar-hover', near);
        }
      } else {
        radarHookSince = 0;
      }
      if (near !== miniUnlockNear || onBar !== miniUnlockOnBar) {
        miniUnlockNear = near;
        miniUnlockOnBar = onBar;
        // 只在"解锁小条"上才临时接管鼠标（否则解锁按钮点不到）；
        // 圆盘其余区域一律保持点击穿透，点击直接落到游戏里。
        // （Electron 的 setIgnoreMouseEvents 是全有或全无，无法做到"滚轮缩放可用
        //   但点击仍穿透"，所以这里以"点击穿透"为准，滚轮缩放交给未锁定时用。）
        miniWin.setIgnoreMouseEvents(!onBar, { forward: true });
        miniIgnoreMouse = !onBar;
        try { miniWin.webContents.send('mini:lock-hot', { near, onBar }); } catch {}
      }
    } catch (e) { miniLog('解锁小条检测出错：' + e.message); }
  }, 60);
}

/** 应用"点击穿透"设置：锁定时鼠标事件直接穿到游戏里 */
function applyMiniClickThrough() {
  if (!miniAlive()) { stopMiniUnlockWatch(); return; }
  const locked = !!settings.miniClickThrough;
  try {
    miniWin.setIgnoreMouseEvents(locked, { forward: true });
    miniIgnoreMouse = locked;
    if (locked) startMiniUnlockWatch(); else stopMiniUnlockWatch();
  } catch (e) { miniLog('切换点击穿透失败：' + e.message); }
}

// ---------------------------------------------------------------------------
// 全局输入钩子（uiohook）
//
// 这是个**整台机器**的低级钩子，**启动时装一次、退出时卸，中间不启停**。
//
// 历史（反复过两次，别再改回去）：
//   · 2.5.9 及以前：启动时无条件 start()，常驻。当时用户反馈"游戏里鼠标间歇性卡顿"，
//     判断是钩子常驻 + 主进程偶尔一忙（刷价格、解析 JSON、起外部进程）导致的。
//   · 于是改成"按需启停"（radar-hover / ocr 两个理由集合）。
//   · 2026-11-16 用户报：**2.6.0 之后按 F3 会鼠标失焦**（游戏掉前台焦点、光标跑出来）。
//     跟 2.5.9 的 main.js 对比确认：老版常驻没这问题，新版每次按 F3 都会 uIOhook.start()、
//     按任意键再 stop() —— Windows 上反复安装/卸载低级输入钩子会让全屏游戏掉焦点。
//   · 现在折中：**钩子常驻**（消除 F3 那次抖动），代价靠"回调不满足条件立刻返回"压掉
//     （真正的开销是回调里的 getCursorScreenPoint / getBounds，只在光标真压在
//     雷达或浮窗上时才执行）。
// 理由集合（radar-hover / ocr）保留：只用于自检和调试（inputHookState），不再驱动启停。
// ---------------------------------------------------------------------------
// ── 字母/数字热键（M、G、1 …）：不用 globalShortcut ────────────────────────
// RegisterHotKey 会把键**全局吞掉**，于是用户在浏览器、聊天框里按 M 打不出字
// （用户 2026-11-25：「鼠标不锁定的时候应该能用 M 打字」）。
// 改用 uiohook 只观察不拦截，并且只在「游戏锁住鼠标」时响应；解锁状态一律放行，
// 键原样送到当前窗口。
const letterHotkeys = new Map();   // 'M' -> { name, label, action, lastAt }
// 当前按住还没松开的字母/数字键（用户 2026-12-10）：按住不放时系统重复的 keydown 只算一次，
// 否则"开着就关"的大地图会被自身的按键重复关掉。
const letterKeysHeld = new Set();
let uioKeyToChar = null;

/** uiohook 键码 -> 'A'..'Z' / '0'..'9'（认不出返回 null） */
function letterKeyChar(code) {
  if (!uiohook) return null;
  if (!uioKeyToChar) {
    uioKeyToChar = new Map();
    for (const [name, v] of Object.entries(uiohook.UiohookKey || {})) {
      // 字母/数字/F1~F12 都走 uiohook：**绝不吞键**（用户 2026-11-26 的 F2 事故）
      if (/^([A-Z0-9]|F([1-9]|1[0-2]))$/.test(name)) uioKeyToChar.set(v, name);
    }
  }
  return uioKeyToChar.get(code) || null;
}

function clearLetterHotkey(name) {
  for (const [ch, e] of letterHotkeys) if (e.name === name) letterHotkeys.delete(ch);
}

function registerLetterHotkey(name, key, action) {
  const parts = letterAccelParts(key);
  if (!parts) return false;
  const slot = HOTKEY_SLOTS[name] || {};
  // 门控模式（用户 2026-12-07 最终版）：
  //  - 识物 'unlocked'      —— 鼠标**没锁**才触发（锁着时不响应）
  //  - 大地图 'game-locked' —— 游戏在前台**且鼠标锁着**（正在操作角色）才触发；
  //                            局外菜单/背包里鼠标是解锁的，那时按 M 不关我们的事
  //  - 其他 'game' 兜底：宁可少响应，也不要在桌面/浏览器里乱触发
  let lockMode = 'game';
  if (name === 'ocrHotkey') lockMode = 'unlocked';
  else if (name === 'bigMapHotkey') lockMode = 'game-locked';
  // 包一层：字母热键已经确认过游戏在前台+鼠标锁着，告诉 toggleBigMap 别再查一遍（会误判）
  letterHotkeys.set(parts.mapKey, {
    name,
    label: slot.label || name,
    accel: parts.mapKey,
    needShift: parts.needShift,
    lockMode,
    action: () => action({ mouseLockedTrusted: true }),
    lastAt: 0,
  });
  const gateText = lockMode === 'unlocked' ? '，需鼠标未锁定'
    : lockMode === 'game-locked' ? '，需游戏在前台且鼠标锁定' : '，需游戏在前台';
  appLog(`[热键] ${slot.label || name}快捷键 ${parts.mapKey} 改为按键监听（不拦截按键${gateText}）`);
  return true;
}

// ── 鼠标按键热键（用户 2026-12-07）────────────────────────────────────────
// 识物 / 自动截图开关可以绑到鼠标中键或侧键。globalShortcut 不支持鼠标键，
// 而且它要吞键；这里走 uiohook 的 mousedown，只观察不拦截，门控和键盘热键同一套。
// 左键/右键不支持（那是游戏操作，绑上去等于"点一下就触发"）。
const mouseHotkeys = new Map();   // 'Mouse4' -> { name, label, gate, action, lastAt }

function clearMouseHotkey(name) {
  for (const [btn, e] of mouseHotkeys) if (e.name === name) mouseHotkeys.delete(btn);
}

function registerMouseHotkey(name, accel, action) {
  const slot = HOTKEY_SLOTS[name] || {};
  // 门控跟着**动作**走，不跟按键走（用户 2026-12-07）：换绑到别的鼠标键，规则照样生效。
  let gate = 'game';
  if (name === 'ocrHotkey') gate = 'unlocked';
  else if (SYSTEM_HOTKEY_GATE[name] === 'focused') gate = 'focused';
  mouseHotkeys.set(accel, { name, label: slot.label || name, gate, action, lastAt: 0 });
  appLog(`[热键] ${slot.label || name}快捷键 ${accel} 改为鼠标监听（不拦截按键）`);
}

/** mousedown 里调用：命中鼠标热键就按门控判断要不要触发 */
function handleMouseHotkey(e) {
  if (!mouseHotkeys.size) return;
  const accel = mouseAccelFromButton(e && e.button);
  if (!accel) return;
  const entry = mouseHotkeys.get(accel);
  if (!entry) return;
  const now = Date.now();
  if (now - entry.lastAt < 400) return;   // 连点只认第一次
  entry.lastAt = now;

  let settled = false;
  let timer = null;
  const settle = (go, why) => {
    if (settled) return;
    settled = true;
    if (timer) clearTimeout(timer);
    appLog(`[热键] 鼠标 ${accel} ${go ? '触发' : '放行'}（${why}）`);
    if (go) { try { entry.action(); } catch {} }
  };
  // 判断超时/出错一律触发：宁可多响应一次，也不能让热键彻底失灵
  timer = setTimeout(() => settle(true, '判断超时，直接触发'), 600);

  if (entry.gate === 'focused') {
    Promise.resolve(gameForegroundForHotkey()).then((fg) => {
      let ours = false;
      try { ours = !!BrowserWindow.getFocusedWindow(); } catch {}
      if (fg === true) return settle(true, '游戏在前台');
      if (fg === false) return settle(ours, ours ? '本软件在前台' : '切到别的程序了，放行');
      return settle(ours, ours ? '本软件在前台' : '前台未知，直接触发');
    }).catch(() => settle(true, '判断出错，直接触发'));
    return;
  }
  if (entry.gate === 'game') {
    Promise.resolve(gameForegroundForHotkey()).then((fg) => {
      if (fg !== true && fg !== false) return settle(true, '前台状态未知，直接触发');
      return settle(fg === true, fg === true ? '游戏在前台' : '游戏不在前台，放行');
    }).catch(() => settle(true, '判断出错，直接触发'));
    return;
  }
  Promise.resolve(mouseLockedForHotkey()).then((locked) => {
    if (locked !== true && locked !== false) return settle(true, '锁定状态未知，直接触发');
    if (entry.gate === 'locked') return settle(locked === true, locked === true ? '鼠标锁定' : '鼠标未锁定，放行');
    return settle(locked === false, locked === false ? '鼠标未锁定，触发' : '鼠标锁定，不触发');
  }).catch(() => settle(true, '判断出错，直接触发'));
}

/**
 * 字母热键专用：鼠标是否锁定。**不和自动截图共用 helper**（用户 2026-11-25：
 * 「解锁一次后就再也按不出来」—— helper 的超时回复会错位、把后续查询全带偏）。
 * 这里超时就销毁重建，队列立刻回到干净状态；截图那个 helper 完全不受影响。
 */
async function mouseLockedForHotkey() {
  try {
    if (!fgHelper) fgHelper = createKeyPressHelper({ log: (m) => appLog('[前台] ' + m) });
    const v = await fgHelper.mouseLocked();
    if (v === true || v === false) return v;
    try { fgHelper.stop(); } catch {}
    fgHelper = null;   // 超时/异常：下次调用重新起一个干净的
    return null;
  } catch {
    try { if (fgHelper) fgHelper.stop(); } catch {}
    fgHelper = null;
    return null;
  }
}

/** 字母热键专用：游戏是否在前台（同上，超时重建） */
async function gameForegroundForHotkey() {
  try {
    if (!fgHelper) fgHelper = createKeyPressHelper({ log: (m) => appLog('[前台] ' + m) });
    const v = await fgHelper.gameForeground();
    if (v === true || v === false) return v;
    try { fgHelper.stop(); } catch {}
    fgHelper = null;
    return null;
  } catch {
    try { if (fgHelper) fgHelper.stop(); } catch {}
    fgHelper = null;
    return null;
  }
}

/**
 * 游戏前台时由系统热键调的 OCR 入口。保留低级钩子路径原有的“鼠标未锁定才响应”：
 * inventory 里悬停物品时鼠标已解锁；战斗视角锁定时误按 F3 不该弹查价框。
 * 查询失败或卡住时仍触发，与 handleLetterHotkey 的兜底一致。
 */
function triggerOcrFromSystemHotkey() {
  let settled = false;
  let timer = null;
  const settle = (go, why) => {
    if (settled) return;
    settled = true;
    if (timer) clearTimeout(timer);
    appLog(`[system-hotkey] ocrHotkey ${go ? '触发' : '放行'}（${why}）`);
    if (go) { try { triggerOcrPrice(); } catch {} }
  };
  timer = setTimeout(() => settle(true, '锁定判断超时，直接触发'), 600);
  Promise.resolve(mouseLockedForHotkey()).then((locked) => {
    if (settled) return;
    if (locked === true) return settle(false, '鼠标锁定');
    if (locked === false) return settle(true, '鼠标未锁定');
    settle(true, '锁定状态未知，直接触发');
  }).catch(() => settle(true, '判断出错，直接触发'));
}

/** keydown 里调用：命中字母热键就判断"游戏是否锁着鼠标"再触发 */
function handleLetterHotkey(e) {
  if (!letterHotkeys.size) return;
  // Ctrl/Alt/Meta 排除：那些是真·系统快捷键，不该被当成热键误触。
  // Shift 只看这一次按键事件本身（不记录、不观测 Shift 的按下/抬起状态）：
  //   - F1~F12：按不按 Shift 都算同一个键（Shift+F4 当 F4）
  //   - 字母/数字：配置里没带 Shift 就不匹配 Shift+键；配置带了 Shift 就必须按着 Shift
  // 用户 2026-12-23 定稿。
  if (e.ctrlKey || e.altKey || e.metaKey) return;
  const ch = letterKeyChar(e.keycode);
  if (!ch) return;
  const isFn = isFunctionHotkeyKey(ch);
  const wantKey = isFn ? ch : (e.shiftKey ? `Shift+${ch}` : ch);
  const entry = letterHotkeys.get(wantKey) || (isFn ? letterHotkeys.get(`Shift+${ch}`) : null);
  if (!entry) return;
  // 游戏前台时 F3 已由系统热键接管；低级钩子若也看到同一键，不能跑第二轮。
  // （上游 2.6.9 仍只走 uiohook，这条是 Fork 为 Raw Input 补的。）
  if (entry.name === 'ocrHotkey' && systemHotkeyLive.get('ocrHotkey')) return;
  const heldKey = entry.accel || wantKey;
  // **按住不放只算一次**（用户 2026-12-10：「按一下 M，大地图开了又立刻关」）。
  // 键盘按住时系统会每 30~50ms 重发一次 keydown，而 toggleBigMap 是"开着就关"：
  // 原来只靠 400ms 去抖，手按得稍久一点（或键盘重复延迟慢）第二次就被当成"再按一次"。
  // 用"按下集合"精确判：keydown 见过、还没收到 keyup 的一律忽略。
  if (letterKeysHeld.has(heldKey)) return;
  letterKeysHeld.add(heldKey);
  const now = Date.now();
  if (now - entry.lastAt < 400) return;   // 保险：极快的两次独立点按也只认第一次
  entry.lastAt = now;

  // 判断失败/超时**也要触发**（用户 2026-11-25 报「鼠标解锁一次后就再也按不出来」）：
  // helper 的超时回复会错位、把后面的查询全带偏，硬等结果就会永久失灵。
  // 这里给 600ms 兜底 —— 宁可偶尔在解锁状态多弹一次大地图，也不能彻底没反应。
  let settled = false;
  let timer = null;
  const settle = (go, why) => {
    if (settled) return;
    settled = true;
    if (timer) clearTimeout(timer);
    appLog(`[热键] 按键 ${heldKey} ${go ? '触发' : '放行'}（${why}）`);
    if (go) {
      try {
        if (SYSTEM_HOTKEY_NAMES.includes(entry.name)) fireSystemHotkeyOnce(entry.name, entry.action);
        else entry.action();
      } catch {}
    }
  };
  // 不需要判断的热键：直接触发，一次查询都不做
  if (!entry.lockMode) { settle(true, '无需判断'); return; }
  timer = setTimeout(() => settle(true, '判断超时，直接触发'), 600);

  // 'game-locked'：游戏在前台 **且** 鼠标锁着（正在操作角色）才响应（用户 2026-12-07：
  // 「只有焦点为游戏，并且鼠标锁定时才能打开快捷键，否则 m 就是普通的 M」）。
  // 大地图开着的时候是例外：那时游戏必然不在前台、鼠标也解锁了，但按 M 得能关掉。
  if (entry.lockMode === 'game-locked') {
    if (entry.name === 'bigMapHotkey' && bigmapShown()) {
      // 地图**在屏幕上**：按 M 是"关掉"，不用管焦点（大地图有焦点时游戏必然不在前台）
      return settle(true, '大地图正在显示，允许关闭');
    }
    Promise.resolve(gameForegroundForHotkey()).then((fg) => {
      if (settled) return;
      if (fg !== true && fg !== false) return settle(true, '前台状态未知，直接触发');
      if (fg === false) return settle(false, '游戏不在前台，放行');
      return Promise.resolve(mouseLockedForHotkey()).then((locked) => {
        if (settled) return;
        if (locked !== true && locked !== false) return settle(true, '锁定状态未知，直接触发');
        if (locked === true) return settle(true, '游戏在前台且鼠标锁定');
        // 游戏在前台但鼠标解锁 = 局外菜单/背包/打字框：M 就是普通 M
        return settle(false, '鼠标未锁定（局外/菜单），放行打字');
      });
    }).catch(() => settle(true, '判断出错，直接触发'));
    return;
  }

  // 'game'：只在**游戏是前台窗口**时响应（用户 2026-12-07 对大地图/健身宏的要求）
  if (entry.lockMode === 'game') {
    Promise.resolve(gameForegroundForHotkey()).then((fg) => {
      if (settled) return;
      if (fg !== true && fg !== false) return settle(true, '前台状态未知，直接触发');
      if (fg === true) return settle(true, '游戏在前台');
      // 大地图例外：**在屏幕上**时游戏必然不在前台，按 M 得能把它关掉，
      // 否则打开地图就只能去点关闭按钮（或按 Esc）。
      // 注意用 bigmapShown 而不是 bigmapAlive：常驻模式藏起来时窗口还活着，
      // 那不代表"地图开着"，焦点不在游戏时按 M 不该把它亮出来（用户 2026-12-10）。
      if (entry.name === 'bigMapHotkey' && bigmapShown()) return settle(true, '大地图正在显示，允许关闭');
      return settle(false, '游戏不在前台，放行');
    }).catch(() => settle(true, '判断出错，直接触发'));
    return;
  }

  Promise.resolve(mouseLockedForHotkey()).then((locked) => {
    if (settled) return;
    // 查不到（null）：一律触发 —— 宁可多响应一次，也不能让热键彻底失灵
    if (locked !== true && locked !== false) return settle(true, '锁定状态未知，直接触发');
    if (entry.lockMode === 'locked') {
      if (locked === true) return settle(true, '鼠标锁定');
      if (entry.name === 'bigMapHotkey' && bigmapShown()) return settle(true, '大地图正在显示，允许关闭');
      return settle(false, '鼠标未锁定，放行打字');
    }
    if (entry.lockMode === 'unlocked') {
      // 识物：必须**没锁**（用户 2026-11-26：锁着时不响应）
      return locked === false
        ? settle(true, '鼠标未锁定，触发')
        : settle(false, '鼠标锁定，不触发识物');
    }
    return settle(false, '未知锁定模式，不触发');
  }).catch(() => settle(true, '判断出错，直接触发'));
}

const inputHookReasons = new Set();
let inputHookBound = false;
let inputHookOn = false;

/** 绑监听器（只绑一次，不装钩子）。绑了不 start 是零成本的。 */
function bindInputHook() {
  if (inputHookBound || !uiohook) return;
  inputHookBound = true;
  const { uIOhook, UiohookKey } = uiohook;
  // Alt 状态（用户 2026-11-15：锁定状态下按住 Alt 拖雷达、Alt+滚轮调窗口大小）。
  // 只是监听，不拦截，游戏里 Alt 该干嘛还干嘛。
  /** 光标是否压在雷达圆盘上（和下面 wheel 的判定同一套） */
  const cursorOnDisc = () => {
    if (!miniAlive() || !miniWin.isVisible()) return false;
    try {
      const b = miniWin.getBounds();
      const c = screen.getCursorScreenPoint();
      // 方形雷达按矩形判定，圆形按圆盘判定（用户 2026-11-22 加了方形选项）
      if (settings && settings.miniShape === 'square') {
        return c.x >= b.x && c.x <= b.x + b.width && c.y >= b.y && c.y <= b.y + b.height;
      }
      const dx = c.x - (b.x + b.width / 2), dy = c.y - (b.y + b.height / 2);
      const r = b.width / 2 + 4;
      return dx * dx + dy * dy <= r * r;
    } catch { return false; }
  };
  uIOhook.on('wheel', (e) => {
    // 只在"点击穿透（锁定）"状态下才需要钩子兜底：未锁定时窗口本来就接收滚轮，
    // 若再转发一次会造成缩放两倍。
    if (!settings || !settings.miniClickThrough) return;
    if (!miniAlive() || !miniWin.isVisible()) return;
    try {
      const b = miniWin.getBounds();
      // 用 screen.getCursorScreenPoint()（DIP，与 getBounds 同单位）判断光标位置，
      // 而不是 uiohook 的 e.x/e.y（物理像素，可能受 DPI 缩放影响）
      const c = screen.getCursorScreenPoint();
      const square = !!(settings && settings.miniShape === 'square');
      if (square) {
        if (c.x < b.x || c.x > b.x + b.width || c.y < b.y || c.y > b.y + b.height) return;
      } else {
        const cx = b.x + b.width / 2, cy = b.y + b.height / 2;
        const rDisc = b.width / 2 + 4; // 与 startMiniUnlockWatch 里的圆盘判定一致
        const dx = c.x - cx, dy = c.y - cy;
        if (dx * dx + dy * dy > rDisc * rDisc) return; // 光标不在圆盘上：不接管
      }
      // 把滚轮增量转发给渲染层缩放（rotation 正负直接沿用，向上滚=放大）
      const deltaY = (typeof e.rotation === 'number' ? e.rotation : (e.amount || 0));
      // Alt + 滚轮 = 缩放**雷达本身**（用户 2026-11-22），不是缩放里面的地图
      if (e && e.altKey) { resizeMiniBy(deltaY); return; }
      miniWin.webContents.send('mini:wheel', { deltaY });
    } catch (err) { /* 忽略单次转发错误 */ }
  });
  // OCR 查价浮窗：任意鼠标按键按下就隐藏（替代原来的 6 秒定时消失）。
  // 例外：按下发生在浮窗窗口内部时不隐藏 —— 浮窗最右侧的「搜」按钮需要可点击，
  // 否则 mousedown 先触发、浮窗先消失，按钮永远点不到。
  uIOhook.on('mousedown', (e) => {
    // 鼠标热键（中键/侧键，用户 2026-12-07）：识物 / 自动截图开关可能绑在这儿。
    // 放在最前面：它只认 3/4/5 号键，不影响下面右键平移、Alt 左键拖窗。
    handleMouseHotkey(e);
    // 截图键绑在鼠标侧键（Mouse4/Mouse5）时也要计入「按了 5 次没收到截图」的次数
    try {
      const sk = String((settings && settings.autoShot && settings.autoShot.key) || '');
      if ((sk === 'Mouse4' || sk === 'Mouse5') && mouseAccelFromButton(e && e.button) === sk) noteShotKeyPress();
    } catch {}
    // **右键**按住圆盘 = 平移地图内容（用户 2026-11-15：不用 Ctrl，改右键；锁定/穿透都生效）
    // uiohook 的 button：1=左 2=右 3=中
    if (e && e.button === 2 && cursorOnDisc()) { startMiniPan(); return; }
    // **Alt + 左键**按住圆盘 = 拖动**小地图窗口本身在屏幕上的位置**
    //（用户 2026-11-27 明确：锁定态下要能挪窗口，不是平移里面的地图）。
    // 锁定态窗口穿透、渲染层收不到 pointer 事件，只能由这个全局钩子起头。
    // uiohook 的 button：**1=左 2=右 3=中**（不是 0！写成 0 永远不成立）
    if (e && e.button === 1 && e.altKey && cursorOnDisc()) { startMiniDrag(); return; }
    try {
      if (ocrPriceWin && !ocrPriceWin.isDestroyed() && ocrPriceWin.isVisible()) {
        const c = screen.getCursorScreenPoint();
        const b = ocrPriceWin.getBounds();
        // 命中判定用「卡片矩形」而不是整窗 bounds（用户 2026-12-17：透明区穿透后，
        // 点在浮窗矩形内的透明处应当算"点外面"关掉浮窗，不该被当成浮窗内部吞掉）。
        // ocrHitRect 是 CSS px 相对窗口左上，换算到屏幕 DIP；还没回报时退回整窗。
        let inWin;
        if (ocrHitRect) {
          const z = ocrPopupZoom();
          const rx = b.x + ocrHitRect.x * z, ry = b.y + ocrHitRect.y * z;
          inWin = c.x >= rx && c.x <= rx + ocrHitRect.w * z
            && c.y >= ry && c.y <= ry + ocrHitRect.h * z;
        } else {
          inWin = c.x >= b.x && c.x <= b.x + b.width && c.y >= b.y && c.y <= b.y + b.height;
        }
        if (inWin) {
          // 点在浮窗内：左键交给按钮处理，不隐藏；右键 = 关闭浮窗
          //（用户 2026-12-17：浮窗上方写着「右键关闭」）
          if (!e || e.button !== 2) return;
        } else {
          // 点浮窗外面（包括收集列表两行之间的空隙）一律隐藏（用户 2026-12-17 更正：
          // 之前给「从收集页点开的浮窗」加的「主窗口范围内不隐藏」是误读，点空了就该关掉）
        }
      }
    } catch {}
    hideOcrPriceWin();
  });
  // 按任意键都收起浮窗 + 识别框（用户："按下任何键都会消失吧，不局限于 tab，
  // 包括 esc，不包括截图键和 printscreen"）。
  // 例外是功能键 F1~F24 和 PrintScreen：截图键 / 查价键都在这一类里（截图默认
  // PrintScreen，也可配置成别的 F 键），按它们时提前收框会让用户看不到识别范围。
  const KEEP_KEY = new Set();
  if (UiohookKey.PrintScreen != null) KEEP_KEY.add(UiohookKey.PrintScreen);
  for (let i = 1; i <= 24; i += 1) {
    const k = UiohookKey['F' + i];
    if (k != null) KEEP_KEY.add(k);
  }
  // Ctrl 状态：雷达是点击穿透的（miniClickThrough 恒 true），渲染层收不到 pointerdown，
  // 所以「Ctrl + 按住圆盘平移地图」只能在全局钩子里起头（用户 2026-11-15）。
  let ctrlDown = false;
  const isCtrlKey = (code) => code === UiohookKey.Ctrl || code === UiohookKey.CtrlRight || code === 29 || code === 3613;
  uIOhook.on('keydown', (e) => {
    // 「按了 5 次截图键但一张截图都没收到」计数（用户 2026-12-17）：
    // 主窗口有焦点时按的不算（那是在软件里操作，不是游戏里截图）
    if (!(mainWin && !mainWin.isDestroyed() && mainWin.isFocused())) {
      if (isShotKeyDown(e) && shotKeyHeldKeycode !== e.keycode) {
        shotKeyHeldKeycode = e.keycode;
        noteShotKeyPress();
      }
    }
    // 字母热键（M 等）先判：它们不走 globalShortcut，靠这里触发
    handleLetterHotkey(e);
    // 大地图打开期间 Esc/Tab 关闭（地图不拿键盘焦点，globalShortcut 不可用时兜底）
    try {
      if (bigmapShown() && (e.keycode === UiohookKey.Escape || e.keycode === UiohookKey.Tab)) {
        dismissBigMap(e.keycode === UiohookKey.Escape ? 'Esc' : 'Tab');
        return;
      }
    } catch {}
    // 健身宏：按住热键 500ms 触发；F9 在 KEEP_KEY 里，必须先判再 return
    onFitnessKeyDown(e.keycode);
    if (isCtrlKey(e.keycode)) ctrlDown = true;
    if (KEEP_KEY.has(e.keycode)) return;
    hideOcrPriceWin();
  });
  uIOhook.on('keyup', (e) => {
    if (shotKeyHeldKeycode != null && e.keycode === shotKeyHeldKeycode) shotKeyHeldKeycode = null;
    // 松开后才允许下一次触发（配合 handleLetterHotkey 的按住去重）
    try {
      const up = letterKeyChar(e.keycode);
      if (up) {
        letterKeysHeld.delete(up);
        letterKeysHeld.delete(`Shift+${up}`);
      }
    } catch {}
    onFitnessKeyUp(e.keycode);
    if (isCtrlKey(e.keycode)) ctrlDown = false;
  });
  // 松鼠标 = 结束钩子里起头的手势（平移地图 / 拖动窗口），只能钩子里收尾
  uIOhook.on('mouseup', () => {
    if (miniPan) stopMiniPan('release');
    if (miniDrag) stopMiniDrag('release');
  });
}

/**
 * 登记/注销一个"需要钩子"的理由，并按需启停。
 *
 * 用理由集合而不是布尔值：雷达悬停和 OCR 浮窗可能同时需要，谁先撤销都不能把
 * 另一个的需求一起撤掉。
 * @param {string} reason 理由名（radar-hover / ocr）
 * @param {boolean} on
 */
function setInputHook(reason, on) {
  if (!uiohook) return;
  const had = inputHookReasons.has(reason);
  if (on === had) return; // 状态没变：不重复记账
  if (on) inputHookReasons.add(reason); else inputHookReasons.delete(reason);
  // **不再 start/stop**：钩子常驻（启动时装、退出时卸）。
  // 反复启停会让全屏游戏按 F3 时掉焦点（用户 2026-11-16 报的「2.6.0 之后按 F3 鼠标失焦」）。
  // 这个集合现在只回答"当前为什么需要钩子"（inputHookState / 自检用）。
}

/** 装上常驻钩子（启动时调一次；已装则跳过） */
function startInputHook() {
  if (!uiohook || inputHookOn) return;
  bindInputHook();
  try {
    uiohook.uIOhook.start();
    inputHookOn = true;
    miniLog('全局输入钩子已启用（常驻）');
  } catch (e) { miniLog('启用全局输入钩子失败：' + e.message); }
}

/** 当前是否挂着全局钩子（自检/测试用） */
function inputHookState() {
  return { on: inputHookOn, reasons: [...inputHookReasons] };
}

/** 卸掉全局钩子（游戏退出/程序退出时；全文唯一调用 uIOhook.stop() 的地方） */
function stopInputHook(why) {
  if (!uiohook || !inputHookOn) return;
  try {
    uiohook.uIOhook.stop();
    inputHookOn = false;
    miniLog('全局输入钩子已停用' + (why ? '（' + why + '）' : ''));
  } catch (e) { miniLog('停用全局输入钩子失败：' + e.message); }
}

/**
 * 全局输入钩子只在塔科夫运行期间装（用户 2026-12-20：软件先开、塔科夫后开时，
 * 一进对局就闪退；反过来先开塔科夫再开软件就正常）。
 * 推测是启动就挂上的低级键鼠钩子被塔科夫/BattlEye 感知，进图加载时崩溃。
 * 所以：启动时不直接装，轮询游戏进程，运行才装、退出就卸；问不到状态时不切换。
 * 注意别再改成按前台/按功能反复启停 —— 反复装/卸钩子会让全屏游戏按 F3 掉焦点。
 */
let inputHookGameTimer = null;
async function syncInputHookForGame() {
  if (!uiohook) return;
  // 功能开关关着 = 跟原来一样启动就装，这个轮询不干活
  if (!settings.hookOnlyWhenGameRunning) return;
  const running = await gameRunningNow();
  if (running === true) {
    if (!inputHookOn) {
      startInputHook();
      appLog('[输入] 检测到塔科夫运行，安装全局输入钩子');
    }
  } else if (running === false) {
    if (inputHookOn) {
      stopInputHook('塔科夫已退出');
      appLog('[输入] 塔科夫已退出，卸载全局输入钩子');
    }
  }
}

/** 启动游戏运行检测（约 2 秒一次；首次 1.2 秒后，与前台助手预热错开） */
function startInputHookGameWatch() {
  if (!uiohook || inputHookGameTimer || !settings.hookOnlyWhenGameRunning) return;
  setTimeout(() => { syncInputHookForGame().catch(() => {}); }, 1200);
  inputHookGameTimer = setInterval(() => { syncInputHookForGame().catch(() => {}); }, 2000);
}

/** 功能开关「仅在塔科夫启动时使用快捷键」切换时立即生效（用户 2026-12-20） */
function applyHookOnlyWhenGameRunning(on) {
  settings.hookOnlyWhenGameRunning = on === true;
  if (settings.hookOnlyWhenGameRunning) {
    // 勾上：立即判断游戏在不在，不在就卸钩子；之后每 2 秒看一次
    syncInputHookForGame().catch(() => {});
    startInputHookGameWatch();
    appLog('[输入] 功能开关打开：全局输入钩子仅在塔科夫运行时装');
  } else if (inputHookGameTimer) {
    // 取消勾选：恢复原来「启动就装、一直挂着」的行为
    clearInterval(inputHookGameTimer);
    inputHookGameTimer = null;
    if (!inputHookOn) startInputHook();
    appLog('[输入] 功能开关关闭：恢复启动即安装全局输入钩子');
  }
}


function broadcastMiniStatus() {
  try { broadcast({ miniStatus: miniStatus() }); } catch {}
}

/**
 * 把配置里的 miniVisible 真正落到窗口上。
 *
 * 为什么需要这个：设置页那个"启用小地图雷达"复选框此前只是写进了配置 ——
 * 只有启动流程和顶栏按钮会读它。于是"顶栏开了小地图 → 进设置取消勾选 → 保存"
 * 这条路径上，配置确实变成了 false，可窗口还是原样挂在桌面上（用户看到的就是
 * "取消勾选了小地图也没关"）。反过来，窗口不存在时勾上也不会出现。
 */
function applyMiniVisible() {
  // 总开关关着：窗口一律不建（走 else 分支销毁已有的）
  if (settings.miniVisible && settings.miniRadar !== false) {
    if (!miniAlive() || !miniWin.isVisible()) createMiniWindow('config-on');
  } else if (miniAlive()) {
    miniHidden = true;
    miniLog('配置里关闭了小地图，销毁窗口');
    stopMiniPan('config-off');
    // 2026-11-12 方案 B（用户同意）：关掉就销毁，不留在后台白占一个渲染进程。
    // 以前是 hide()：窗口没了但进程还在，一个实例常驻 ~90MB。下次打开会重新建窗
    // （createMiniWindow 本来就是"没有就建"），代价是 200~400ms 的重新加载。
    // 局末自动收起（closeMiniAfterRaid）也走这里 —— 下一局开始时重建，那会儿本来就在读图。
    try { miniWin.destroy(); } catch {}
    miniWin = null;
  }
  broadcastMiniStatus();
}

/**
 * 顶栏「小地图雷达」按钮和全局快捷键共用：开/关雷达。
 * 保留原来的自愈逻辑：配置是开着但窗口不见了，按一次先恢复而不是先关。
 */
function toggleMiniVisible() {
  // 总开关关着：顶栏按钮和 F6 都不该把窗口叫出来（设置页会把这些入口标成不可用）
  if (settings && settings.miniRadar === false) { miniLog('小地图功能已关闭，忽略切换'); return false; }
  autoMiniOpened = false;
  const alive = miniAlive() && miniWin.isVisible();
  if (settings.miniVisible && !alive) {
    miniLog('小地图已开启但窗口不在，重新创建');
    createMiniWindow('toggle-restore');
  } else {
    settings.miniVisible = !settings.miniVisible;
    if (settings.miniVisible) createMiniWindow('toggle-on');
    else if (miniAlive()) {
      miniHidden = true;
      miniLog('用户关闭小地图，销毁窗口');
      try { miniWin.destroy(); } catch {}
      miniWin = null;
    }
  }
  saveSettings();
  broadcastMiniStatus();
  return settings.miniVisible;
}

/** 重新置顶（不抢焦点）。注意：绝不作用于隐藏状态的窗口——
 *  Windows 上对隐藏窗口调用 setAlwaysOnTop/moveTop 会把它重新显示出来，
 *  会导致"点了关闭小地图又自己冒出来"。 */
function miniReassert() {
  if (!miniAlive()) return;
  try {
    if (miniHidden || !miniWin.isVisible()) return;
    // **大地图在看的时候不要抢到它上面**（用户 2026-12-10：「按下大地图之后，小地图消失了
    // 又会自己打开」）。两块窗口都是 'screen-saver' 级：大地图 show()+focus() 会让小地图
    // 收到 blur → 这里 moveTop() 就把它抬到大地图之上，看着像"小地图自己又冒出来"。
    // 大地图收起之后下一次 reassert 自然会把它重新钉回去。
    if (bigmapShown()) return;
    miniWin.setAlwaysOnTop(true, 'screen-saver');
    miniWin.moveTop();
  } catch (e) { miniLog('重新置顶失败：' + e.message); }
}

/** 看门狗：小地图"消失"时自动恢复；同时周期性强制重绘防透明表面变空白 */
let miniWdLast = { visible: true, top: true, x: 0, y: 0 };

function startMiniWatchdog() {
  if (miniWatchdog) clearInterval(miniWatchdog);
  miniWatchdog = setInterval(() => {
    if (!settings || !settings.miniVisible || settings.miniRadar === false) return;
    if (process.argv.includes('--visual-test')) console.log('[mini] watchdog tick', JSON.stringify(miniStatus()));
    try {
      if (!miniAlive()) { miniLog('健康检查：窗口不见了，重新创建'); appLog('[小地图] 窗口不见了，已重新创建'); createMiniWindow('watchdog'); return; }
      if (miniWin.webContents.isCrashed()) { miniLog('健康检查：渲染进程崩溃，重新加载'); appLog('[小地图] 渲染进程崩溃，已重新加载'); miniWin.webContents.reload(); return; }
      // showInactive 而不是 show：show() 会激活窗口，Windows 的输入法状态是**按窗口**记的，
      // 一激活就把输入法切到这个窗口的语言（中文），回到游戏时游戏不会自己切回去 ——
      // 玩家看到的就是"地图自己冒出来的时候输入法变中文了"。看门狗每秒都在跑，更不能抢焦点。
      // **但这条也意味着"窗口被系统吞掉"时它会自己弹回来**（用户 2026-11-27：
      // 「小地图突然消失又自己出现」）—— 记进主日志才能确认是不是走的这条路。
      if (!miniWin.isVisible()) { miniLog('健康检查：窗口被隐藏，重新显示'); appLog('[小地图] 窗口被隐藏，已重新显示'); miniHidden = false; miniWin.showInactive(); return; }
      // 尺寸自愈：拖动/系统 DPI 取整可能让窗口越变越大，这里纠正回正方形
      const wb = miniWin.getBounds();
      // 状态变化留痕（用户 A消失 2026-11-27：小地图会消失好几秒才回来）：
      // 看门狗的三条"救命"路径都没触发过，说明窗口一直 isVisible ——
      // 那问题就不是"窗口没了"，而是"被完全遮挡"。记下 alwaysOnTop 和 bounds 的变化，
      // 下次就能看出是层级被游戏抢走、还是位置被挪走。
      {
        const vis = miniWin.isVisible();
        const top = miniWin.isAlwaysOnTop();
        if (vis !== miniWdLast.visible || top !== miniWdLast.top
            || wb.x !== miniWdLast.x || wb.y !== miniWdLast.y) {
          appLog(`[小地图] 窗口状态变化：可见 ${vis ? '是' : '否'}，置顶 ${top ? '是' : '否'}，位置 ${wb.x},${wb.y}，大小 ${wb.width}×${wb.height}`);
          miniWdLast = { visible: vis, top, x: wb.x, y: wb.y };
        }
      }
      // ---- 幽灵窗口自愈（用户 2026-11-26）----
      // 高 DPI 屏上如果 DPI 算错，settings.miniPos 会被存成离谱坐标（比如 x=5000），
      // 而下面的"位置自愈"会忠实地把窗口纠正回那个错误位置 → 永远在屏幕外，
      // 用户看到的就是"小地图开了但看不见"（幽灵窗口）。
      // 判定标准（用户 2026-11-26 原话）：**窗口中心**必须在某个显示器的可视区内。
      // 中心在屏幕内就不干预（哪怕边缘出去一点）；中心跑出去就说明坐标坏了，重置。
      const cx = wb.x + wb.width / 2;
      const cy = wb.y + wb.height / 2;
      const centerOnScreen = screen.getAllDisplays().some((d) => {
        const a = d.workArea;
        return cx >= a.x && cx <= a.x + a.width && cy >= a.y && cy <= a.y + a.height;
      });
      if (!centerOnScreen) {
        const sz = miniSize();
        let wa = miniWorkArea(null);
        try {
          if (settings.miniDisplayId != null) {
            const d = screen.getAllDisplays().find((x) => String(x.id) === String(settings.miniDisplayId));
            if (d) wa = d.workArea;
          }
        } catch {}
        const p = defaultPos(sz, wa);
        miniLog(`健康检查：窗口跑到屏幕外（${wb.x},${wb.y}），已重置到 ${p.x},${p.y}`);
        settings.miniPos = { x: p.x, y: p.y };
        placeMini(p.x, p.y);
        scheduleSettingsSave();
        return;
      }
      const size = miniSize();
      if (wb.width !== size || wb.height !== size) {
        miniLog(`健康检查：窗口大小 ${wb.width}×${wb.height} 不对，已改回 ${size}`);
        placeMini(wb.x, wb.y);
        broadcastMiniStatus();
      }
      // 位置自愈（用户 2026-11-23："锁定后还是会一点点向左漂移，一局从最右飘到中间"）。
      // 没在拖动却和记住的位置对不上 -> 说明有别的东西在挪窗口，先纠正回去并留证据。
      // 只在**没有拖动/平移**时纠正，免得跟用户的操作抢方向盘。
      if (!miniDrag && !miniPan && settings && settings.miniPos) {
        const want = settings.miniPos;
        const dx = wb.x - want.x;
        const dy = wb.y - want.y;
        if (Math.abs(dx) > 2 || Math.abs(dy) > 2) {
          miniLog(`健康检查：窗口位置漂移（${wb.x},${wb.y} → ${want.x},${want.y}，偏 ${dx},${dy}），已纠正`);
          placeMini(want.x, want.y);
        }
      }
      miniReassert();
      miniWin.webContents.invalidate();
    } catch (e) { miniLog('健康检查出错：' + e.message); }
  }, 2500);
}

// ---------------------------------------------------------------------------
// 启动画面（splash）
// ---------------------------------------------------------------------------
// 便携版每次启动都要把内置数据（~330MB）解压到临时目录，NSIS 那层用
// build/splash.bmp 顶住了；但"进程已经起来、主窗口还没画出第一帧"的那一两秒
// 同样是白窗口，所以在应用内再放一张同款启动图（zip/安装版也受益）。
let splashWin = null;

function createSplashWindow() {
  if (splashWin && !splashWin.isDestroyed()) return splashWin;
  // 尺寸按 CSS 像素给（Electron 自己会按系统缩放放大）：760x475 DIP 在 150% 下是 1140x712 物理像素，
  // 而 renderer/splash.png 是它的 2 倍图（1520x950），所以文字大小所见即所得。
  splashWin = new BrowserWindow({
    width: 760, height: 475,
    frame: false, resizable: false, movable: false, minimizable: false, maximizable: false,
    alwaysOnTop: true, show: false, backgroundColor: '#0b0e13',
    title: APP_TITLE,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false },
  });
  // 加载失败要留痕：顺序一旦被改坏（处理器还没注册就 loadURL），桌面上只会冒一个系统弹窗，
  // 日志里什么都不剩，查起来很费劲。和小地图窗口（miniWin）用同一套做法。
  // 实测：这种"协议还没注册"的失败是下面 loadURL() 的 promise 抛出来的
  // （ERR_FAILED (-2) loading 'app://renderer/splash.html'），did-fail-load **不会**响，
  // 所以两个都得留 —— 只挂 did-fail-load 会漏掉这个 case。
  splashWin.webContents.on('did-fail-load', (_e, code, desc, url) => {
    consoleLog('[启动画面] did-fail-load ' + code + ' ' + desc + ' ' + url);
  });
  splashWin.loadURL('app://renderer/splash.html').catch((e) => {
    consoleLog('[启动画面] loadURL 失败 ' + (e && e.message));
  });
  splashWin.once('ready-to-show', () => {
    if (splashWin && !splashWin.isDestroyed()) splashWin.show();
  });
  splashWin.on('closed', () => { splashWin = null; });
  return splashWin;
}

function closeSplash() {
  if (splashWin && !splashWin.isDestroyed()) splashWin.destroy();
  splashWin = null;
}

let appTray = null;
/** 真正退出：设标志绕过"最小化到托盘"的拦截 */
let reallyQuit = false;

/** 创建/更新系统托盘图标（用户 2026-11-24）。只在"最小化到托盘"开启时用。 */
function ensureAppTray() {
  if (appTray) return appTray;
  try {
    // 图标用内嵌 base64（src/tray-icon.js）：以前读 build/icon.png，打包后那文件
    // 可能压根不在 asar 里（files 白名单 / buildResources 规则），读不到就是透明托盘
    // （用户 2026-11-25 报「缩小到托盘不显示图标」）。
    let icon = nativeImage.createFromDataURL('data:image/png;base64,' + TRAY_ICON_PNG_B64);
    if (!icon.isEmpty()) icon = icon.resize({ width: 16, height: 16 });
    // 极端兜底：连内嵌图都解不出来（理论上不会），用 exe 自身图标，绝不留透明托盘。
    if (icon.isEmpty()) {
      appLog('[托盘] 内嵌图标解析失败，改用 exe 图标兜底');
      app.getFileIcon(process.execPath, { size: 'small' }).then((exeIcon) => {
        if (exeIcon && !exeIcon.isEmpty() && appTray) { try { appTray.setImage(exeIcon); } catch {} }
      }).catch(() => {});
    }
    appTray = new Tray(icon);
    appTray.setToolTip('淼图 AquaMap');
    const menu = Menu.buildFromTemplate([
      { label: '显示主界面', click: () => { if (mainWin && !mainWin.isDestroyed()) { mainWin.show(); mainWin.focus(); } } },
      { type: 'separator' },
      { label: '退出', click: () => { reallyQuit = true; app.quit(); } },
    ]);
    appTray.setContextMenu(menu);
    // 左键点托盘图标 = 显示主界面
    appTray.on('click', () => { if (mainWin && !mainWin.isDestroyed()) { mainWin.show(); mainWin.focus(); } });
    appLog('[托盘] 系统托盘已创建');
  } catch (e) {
    appLog('[托盘] 创建失败：' + ((e && e.message) || e));
    appTray = null;
  }
  return appTray;
}

/** 销毁托盘（退出或关闭该功能时） */
function destroyAppTray() {
  if (!appTray) return;
  try { appTray.destroy(); } catch {}
  appTray = null;
}

/** GPU 崩溃标记是否已经写过（模块级：重建窗口不重置，避免重复写标记刷日志） */
let gpuFlagWritten = false;
/** 沙箱标记是否已经写过（同上） */
let sandboxFlagWritten = false;
/** 恢复阶段跨进程保存；仅模块级变量会在每次重启归零，永久卡在清缓存这一级。 */
const CACHE_CLEARED_FLAG = path.join(USER_DATA_DIR, 'cache-cleared.flag');
let cacheCleared = process.argv.includes('--recovery-cache-cleared');
try { cacheCleared = cacheCleared || fs.existsSync(CACHE_CLEARED_FLAG); } catch {}
/**
 * 本次进程内渲染进程崩了几次。
 * **必须模块级**：原来是 createMainWindow 里的局部变量，窗口一重建就归零，
 * 于是"连崩两次"永远数不到（只有 gpuFlagWritten 那种补丁挡着才没刷爆日志）。
 * 2026-11-30 修。
 */
let rendererCrashes = 0;

/**
 * 清理 Chromium 缓存。
 *
 * 为什么：用户 2026-11-25 五个人黑屏（0x80000003，渲染进程首帧后崩），而本地全新
 * 数据目录跑打包版**完全正常**。差异就在 Aquamap_data 里的旧缓存 —— 升级用户的
 * Cache / GPUCache / Code Cache 是上个版本留下的，损坏后会让渲染进程 CHECK 失败。
 * 只清缓存，不动 Local Storage / settings（用户配置和标注必须留着）。
 */
function clearChromiumCache() {
  // 2026-12-15 用户白屏+无响应：同步 fs.rmSync(recursive) 删 Cache 会冻住主线程。
  // 缓存可能几百 MB、上万文件，慢盘/杀软下同步递归删要几十秒甚至更久 —— 此时窗口
  // 还没显示、IPC 也不响应，用户看到的就是"打开后白屏，然后无响应"，日志也停在
  // 清理缓存这一行之前（appLog 的 200ms 缓冲没机会刷）。
  // 改成：同步只做同卷 rename（瞬间完成），真正删除放到首帧后台慢慢做。
  const stamp = Date.now();
  const dirs = ['Cache', 'GPUCache', 'Code Cache', 'DawnGraphiteCache', 'DawnWebGPUCache', 'ShaderCache', 'GrShaderCache'];
  for (const d of dirs) {
    const src = path.join(USER_DATA_DIR, d);
    try {
      if (!fs.existsSync(src)) continue;
      fs.renameSync(src, path.join(USER_DATA_DIR, `${d}.old-${stamp}`));
    } catch {
      // 改名失败（被占用等）：不在这里同步硬删，留待下次；绝不为了"清干净"把主线程卡死
    }
  }
  // Local State 是 Chromium 的全局状态，里面有 GPU 黑名单 / 已禁用特性 / "上次异常退出"记录。
  // 崩过一次后它会记住，导致换回旧版本也照样崩（用户 2026-11-25：黑屏之后所有版本都用不了）。
  // 只删这个文件，不动 settings.json / annotations.json（用户配置和标注必须留着）。
  try { fs.rmSync(path.join(USER_DATA_DIR, 'Local State'), { force: true }); } catch {}
  // **Preferences 不再删**（2026-11-30 修）：它不是缓存，是 Chromium 的用户态数据
  // （缩放、权限、字体渲染、窗口状态、站点设置）。以前顺手一起删，等于每次崩溃兜底
  // 都把用户的界面状态重置一遍 —— 用户看到的是"崩了一次之后字体变了、缩放也变了"。
  // 后台删除：顺带清掉以前改名留下的 .old-* 残留（本次启动失败/被杀就留着了）
  const timer = setTimeout(() => {
    let names = [];
    try { names = fs.readdirSync(USER_DATA_DIR); } catch {}
    for (const name of names) {
      if (!/\.old-\d+$/.test(name)) continue;
      try { fs.rm(path.join(USER_DATA_DIR, name), { recursive: true, force: true }, () => {}); } catch {}
    }
  }, 3000);
  if (timer && typeof timer.unref === 'function') timer.unref();
}

function createMainWindow() {
  const wa = screen.getPrimaryDisplay().workAreaSize;

  // 录屏辅助：`--record-size=WxH` 时**不最大化**，把窗口客户区钉死在这个物理尺寸。
  //
  // 为什么必须这么做（用户诊断出来的）：
  //   `--force-device-scale-factor=1` 让 **窗口 CSS 视口 = 窗口物理尺寸**。
  //   而下面的 `mainWin.maximize()` 会把窗口撑满**所在那块屏**，于是同一份录制脚本
  //   在不同机器上录出来的界面完全不同：
  //       远程时屏 2868x1320 -> CSS 视口 2868x1214
  //       本机 4K  屏 3840x2160 -> CSS 视口 3840x2054     <- 差了 1000 多像素
  //   录屏脚本再用 Emulation 把 inner 改成 1760x880 也没用 —— 那只是让**页面以为**
  //   自己在 1760x880，窗口实体仍是 4K，两层机制打架，所以"缩放看着不对"。
  //
  //   渲染层解决不了：`window.resizeTo` 被 Electron 忽略；
  //   `Browser.getWindowForTarget` / `Browser.setWindowBounds` 这套浏览器域方法 Electron 也没有。
  //   所以只能在主进程加这一个 flag 门控的分支 —— **不带这个参数时行为完全不变**。
  const recArg = process.argv.find((x) => x.startsWith('--record-size='));
  const recSize = (() => {
    if (!recArg) return null;
    const m = /^(\d+)x(\d+)$/.exec(recArg.split('=')[1] || '');
    return m ? { w: Number(m[1]), h: Number(m[2]) } : null;
  })();

  mainWin = new BrowserWindow({
    width: recSize ? recSize.w : Math.min(1600, Math.max(1100, wa.width - 80)),
    height: recSize ? recSize.h : Math.min(1000, Math.max(700, wa.height - 80)),
    minWidth: 900, minHeight: 560,
    backgroundColor: '#0b0e13',
    title: APP_TITLE,
    show: false, // 等第一帧画好再 show，配合启动图就没有白窗口那一下
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false },
  });
  if (recSize) {
    // setContentSize：构造参数算的是**外框**，Windows 上还差着标题栏高度；
    // 要的是**客户区**（= 渲染层视口）精确等于目标。
    mainWin.setContentSize(recSize.w, recSize.h);
    appLog(`[录制] 窗口内容区固定为 ${recSize.w}×${recSize.h}（不最大化）`);
  } else {
    mainWin.maximize(); // 高 DPI 缩放下最大化，保证足够的 CSS 视口
  }
  // 渲染层留痕（用户 2026-11-25 报「打开后黑屏、什么都没有」，但 app.log 里一条渲染层
  // 日志都没有 —— 因为正常启动压根没挂这些监听，报错了也看不见）。三个都挂：
  //   脚本报错 -> console-message(error)；页面加载失败 -> did-fail-load；进程崩 -> render-process-gone
  mainWin.webContents.on('console-message', (event, level, message, line, sourceId) => {
    const lvl = typeof level === 'object' ? level.level : level; // 兼容新旧签名
    if (lvl === 3 || lvl === 'error') {
      appLog('[界面] 页面报错：' + message + (sourceId ? `（${sourceId}:${line}）` : ''));
    }
  });
  mainWin.webContents.on('did-fail-load', (_e, code, desc, url) => {
    appLog(`[界面] 页面加载失败（${code} ${desc}）：${url}`);
  });
  // ---- 调试：真实模拟沙箱崩溃（用户 2026-11-26 要的，不是只测弹窗）----
  // 用法：在数据目录建 simulate-crash.flag（内容随便，会写计数），启动后 8 秒主动崩渲染进程。
  // 崩满 2 次（第 1 次清缓存重启、第 2 次关沙箱重启）后自动删掉标记，不会无限循环。
  try {
    const simFlag = path.join(USER_DATA_DIR, 'simulate-crash.flag');
    if (fs.existsSync(simFlag)) {
      const n = Number(String(fs.readFileSync(simFlag, 'utf8')).trim()) || 0;
      if (n < 2) {
        fs.writeFileSync(simFlag, String(n + 1));
        appLog(`[调试] 模拟崩溃：第 ${n + 1} 次，8 秒后主动崩掉渲染进程`);
        setTimeout(() => {
          try {
            appLog('[调试] 主动让渲染进程崩溃（模拟沙箱崩溃）');
            mainWin.webContents.forcefullyCrashRenderer();
          } catch (e) { appLog('[调试] 崩溃失败：' + ((e && e.message) || e)); }
        }, 8000);
      } else {
        try { fs.unlinkSync(simFlag); } catch {}
        appLog('[调试] 模拟崩溃已跑满 2 次，标记已删除（下次启动恢复正常）');
      }
    }
  } catch {}
  mainWin.webContents.on('render-process-gone', (_e, details) => {
    // exitCode 打成十六进制：-2147483645 没人看得懂，0x80000003 一眼对上 Windows 状态码
    const code = details && details.exitCode;
    const hex = Number.isFinite(code) ? '0x' + (code >>> 0).toString(16).toUpperCase() : '?';
    appLog(`[界面] 渲染进程结束：原因 ${(details && details.reason) || '未知'}，退出码 ${code}（${hex}）`);
    // **渲染进程根本没起来**（launch-failed）：这不是"崩"，是系统不让创建进程。
    // 实测（用户 2026-11-30）：三次启动全是 `launch-failed exitCode=18`，缓存是干净的、
    // 软件渲染也没用 —— reload 当然更没用，它连进程都没有。这种死法只有关沙箱能救，
    // 所以直接跳到"关沙箱"这一级，别浪费两轮 reload + 一次清缓存（要用户多等 1 分钟）。
    // 台账（2026-12-01）：写"已走到关沙箱"，下一轮靠它判断"关沙箱到底生效没有"。
    if (details && details.reason === 'launch-failed') {
      if (!sandboxDisabled && !sandboxFlagWritten) {
        sandboxFlagWritten = true;
        writeSandboxFlag('launch-failed');
        noteRecoveryState({ stage: 'sandbox', reason: 'launch-failed', bump: true });   // 台账
        // **立刻带参数重启，不延迟**：这条路上主进程随时会撞内部 CHECK（0x80000003）整体退出，
        // 用户报告里实测 0.12 秒就没了 —— 任何 setTimeout 都来不及跑。
        // 而且必须把 --no-sandbox 塞进 argv，appendSwitch 在这个版本上是无效的。
        appLog('[沙箱] 渲染进程启动失败：已记录标记，马上关闭沙箱重启');
        try {
          flushSettingsSync();
          relaunchApp({ sandbox: true });   // 它内部会 quit（exit 会跳过新进程 spawn）
        } catch (e) { appLog('[沙箱] 自动重启失败：' + ((e && e.message) || e)); }
      } else {
        // 沙箱已经关了还起不来 → 系统层面在拦（安全软件 / 组策略 / 桌面堆耗尽）。
        // 再重启只是刷屏：把话说清楚，并让下一轮启动弹横幅（比日志有用一万倍）。
        appLog('[界面] 渲染进程启动失败且沙箱已关闭：大概率是安全软件或系统策略在阻止创建进程，'
          + '请把本程序（含 resources 目录）加入杀软白名单后重启');
        // stage 保持 'sandbox'：表示"关沙箱这一级已经试过且无效"，别再重走一遍。
        noteRecoveryState({ stage: 'sandbox', reason: 'launch-failed', bump: true });
      }
      return;
    }
    // 崩溃后自动重载（用户 2026-11-25 黑屏兜底）：不重载就一直黑着。
    // 最多两次，避免"一崩就重载、重载又崩"的死循环。
    if (rendererCrashes < 2) {
      rendererCrashes += 1;
      setTimeout(() => {
        try { if (mainWin && !mainWin.isDestroyed()) mainWin.webContents.reload(); } catch {}
      }, 1000);
    }
    // 连崩两次：基本是图形栈层（reload 救不回来）。逐级降级 + 自动重启：
    //   1) 清缓存（升级用户的旧缓存损坏是最常见原因）
    //   2) 关沙箱（用户 2026-11-25 实测 --no-sandbox 能解决）
    //   3) 关硬件加速（软件渲染）
    // 每级只走一次，标志挡着，避免"重启→又崩→再重启"的死循环。
    if (rendererCrashes >= 2 && !cacheCleared) {
      cacheCleared = true;
      try { fs.writeFileSync(CACHE_CLEARED_FLAG, new Date().toISOString()); } catch {}
      clearChromiumCache();
      noteRecoveryState({ stage: 'cache', reason: 'render-crash', bump: true });
      appLog('[界面] 渲染进程连续崩溃，已清理 Chromium 缓存，准备自动重启');
      setTimeout(() => {
        try {
          flushSettingsSync();
          relaunchApp();                    // 它内部会 quit
        } catch (e) { appLog('[界面] 自动重启失败：' + ((e && e.message) || e)); }
      }, 1200);
    } else if (rendererCrashes >= 2 && !sandboxDisabled && !sandboxFlagWritten) {
      // 清过缓存还崩：根因基本是沙箱（用户 2026-11-25 实测 --no-sandbox 能解决）。
      // 标记里带上显卡指纹：驱动/显卡一换，下次启动这个标记就自动失效（见 sandboxFlagStillValid）。
      sandboxFlagWritten = true;
      writeSandboxFlag('render-crash');
      noteRecoveryState({ stage: 'sandbox', reason: 'render-crash', bump: true });
      appLog('[沙箱] 清缓存后仍崩溃：已记录标记，马上关闭沙箱重启');
      setTimeout(() => {
        try {
          flushSettingsSync();
          // 带参数重启：只写标记的话，下次启动还得靠"argv 补参数"再重启一次，白多一轮
          relaunchApp({ sandbox: true });   // 它内部会 quit（exit 会跳过新进程 spawn）
        } catch (e) { appLog('[沙箱] 自动重启失败：' + ((e && e.message) || e)); }
      }, 1500);
    } else if (rendererCrashes >= 2 && !gpuSoftwareMode && !gpuFlagWritten) {
      // 关沙箱之后还崩 → 沙箱不是根因，退到软件渲染（写标记，下次启动生效）。
      //
      // **不再要求 gpuProcessCrashed**（2026-11-30 修）：笔记本上 GPU 更常见的死法不是"进程崩"，
      // 而是初始化失败后被 Chromium 静默降级成软件合成 —— 那种情况 child-process-gone 一次都不触发，
      // 于是这条退路永远走不到，用户被钉死在"关沙箱 + 软渲染 + 透明窗口不画"里。
      // 走到这个分支的前提已经是"关了沙箱还崩"，软渲染就是该试的下一级。
      gpuFlagWritten = true;
      try { fs.writeFileSync(GPU_CRASH_FLAG, new Date().toISOString()); } catch {}
      noteRecoveryState({ stage: 'software', reason: 'render-crash', bump: true });
      appLog('[显卡] 关闭沙箱后仍崩溃：已记录标记，自动重启并改用软件渲染');
      setTimeout(() => {
        try {
          flushSettingsSync();   // 先落盘，重启别把刚改的配置丢了
          relaunchApp();                    // 它内部会 quit
        } catch (e) { appLog('[显卡] 自动重启失败：' + ((e && e.message) || e)); }
      }, 1500);
    }
  });
  // 二分测试（用户 2026-11-25 五个人黑屏 0x80000003）：--blank-test 只加载一个空白页。
  // 空白页不崩 = 问题在我们的页面（HTML/CSS/JS），可以继续二分；
  // 空白页也崩 = Electron/系统图形栈的问题，改代码没用。
  if (process.argv.includes('--blank-test')) {
    mainWin.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(
      '<body style="margin:0;background:#0b0e13;color:#7dd3fc;font:16px sans-serif;display:flex;align-items:center;justify-content:center;height:100vh">blank ok</body>'
    ));
  } else {
    safeLoad(mainWin, 'app://renderer/map.html', '主窗口');
  }
  // 页面重载（Ctrl+R / 崩溃恢复）后渲染层状态清空，必须补发一次完整配置 ——
  // 广播平时为了省 20KB 不再带 config（见 broadcast 的说明），不重置标记的话
  // 重载后的界面会一直拿到没有 config 的 state。
  mainWin.webContents.on('did-finish-load', () => {
    configSentTo.delete(mainWin.webContents);
    // 缩放倍率跟着页面加载恢复：重载（地图数据更新）后 Chromium 会把 zoom 重置成 1
    try { mainWin.webContents.setZoomFactor(Number(settings.uiScale) || 1); } catch {}
  });
  mainWin.once('ready-to-show', () => {
    if (!mainWin || mainWin.isDestroyed()) { closeSplash(); return; }
    if (!recSize) { try { mainWin.maximize(); } catch {} }
    mainWin.show();
    closeSplash();
    // 首帧画出来了 = 这次启动是健康的：把"重启尝试"标记清掉（下次该重启还会重启）
    try { fs.rmSync(RELAUNCH_FLAG, { force: true }); } catch {}
    // 首帧出来了，说明这一级恢复**已经奏效**：台账清零，下次故障重新从第一级数。
    // 但"奏效"不等于"没毛病"——如果沙箱是被关掉的（兼容模式），横幅还得弹，
    // 所以清的是"失败计数"，不是"用户的知情权"（见 envFields 的 sandboxTrouble）。
    clearRecoveryState();
    // 首帧真的画出来了 —— 记一笔，下次启动据此判断"上次是死在首帧之前，还是死在之后"。
    // 见 safeMode（连首帧都没出来才会进安全模式）。
    try { fs.writeFileSync(SHOWN_FLAG, new Date().toISOString()); } catch {}
    appLog('[启动] 主窗口首帧已显示');
    // 首帧规模（诊断用）：DOM 节点数反映 UI 复杂度，配合崩溃日志判断"是不是页面太重"。
    // 用户 2026-11-25 的黑屏就发生在首帧合成后 5ms。
    mainWin.webContents.executeJavaScript(`(() => {
      try {
        const nav = performance.getEntriesByType('navigation')[0];
        return {
          nodes: document.querySelectorAll('*').length,
          domReady: nav ? Math.round(nav.domContentLoadedEventEnd) : 0,
          now: Math.round(performance.now()),
        };
      } catch (e) { return null; }
    })()`).then((r) => {
      if (r) appLog(`[界面] 主窗口首帧渲染完成：${r.nodes} 个节点，页面就绪 ${r.domReady}ms，启动 ${r.now}ms`);
    }).catch(() => {});
    // 首屏出来了再开日志监视：LogWatcher 首次同步扫会话目录，慢盘上能卡几十秒。
    // 放在这里，用户至少先看到界面；卡顿发生在后台，不会再是"黑屏"（用户 2026-11-25）。
    setImmediate(() => {
      try { startWatchers(); } catch (e) { appLog('[启动] 启动监听失败：' + ((e && e.message) || e)); }
    });
    // 自动更新检查（用户 2026-12-01）：首屏之后才排，内部再延 8 秒。
    // 放在这里而不是启动最前面，理由和 startWatchers 一样 —— 别和地图/OCR 抢 CPU。
    // 开关关掉时这个函数什么都不做（连定时器都不建）。
    try { scheduleUpdateCheck(); } catch (e) { appLog('[更新] 安排检查更新失败：' + ((e && e.message) || e)); }
  });
  // 兜底：万一 ready-to-show 没来（渲染层异常/驱动问题），也不能让程序"看不见"
  setTimeout(() => {
    if (mainWin && !mainWin.isDestroyed() && !mainWin.isVisible()) { try { mainWin.show(); } catch {} }
    closeSplash();
  }, 15000);
  // 关闭按钮：开了"最小化到托盘"就隐藏不退出（用户 2026-11-24）；
  // 托盘菜单的"退出"会设 reallyQuit=true 绕过这里。
  mainWin.on('close', (e) => {
    if (reallyQuit) return;                       // 真退出，放行
    if (settings && settings.minimizeToTray) {
      e.preventDefault();                         // 拦住默认关闭
      ensureAppTray();
      if (mainWin.isFullScreen()) { try { mainWin.setFullScreen(false); } catch {} }
      mainWin.hide();
      appLog('[托盘] 主窗口已隐藏到托盘');
    }
  });
  // 真正关闭 = 退出程序（托盘隐藏时窗口没关，所以这条只在真退出时走）
  mainWin.on('closed', () => {
    mainWin = null;
    stopMiniPan('main-closed');
    if (miniWin && !miniWin.isDestroyed()) miniWin.destroy();
    miniWin = null;
    if (process.platform !== 'darwin') app.quit();
  });
  // 焦点痕迹：有玩家反馈"截图的时候输入法自己变中文了"。Windows 的输入法状态是**按窗口**
  // 记的，只要我们的窗口被激活过一次就会跟着切，而游戏（Unity）回到前台时不会自己切回去。
  // 这几行日志就是为了下次有人反馈时能直接看"是哪个窗口、什么时候把焦点拿走的"，
  // 而不是靠猜。tag 用 [焦点] 方便过滤（grep [焦点] 日志）。
  mainWin.on('focus', () => appLog('[焦点] 主窗口获得焦点'));
  mainWin.on('blur', () => appLog('[焦点] 主窗口失去焦点'));

  // 布局自检：--debug-layout 时打印关键区域尺寸
  if (process.argv.includes('--debug-layout')) {
    mainWin.webContents.once('did-finish-load', () => {
      setTimeout(async () => {
        try {
          const r = await mainWin.webContents.executeJavaScript(`(() => {
            const rect = (s) => { const e = document.querySelector(s); if (!e) return null; const r = e.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height), visible: r.width > 0 && r.height > 0 }; };
            const p = document.querySelector('#legend-panel');
            return {
              viewport: [window.innerWidth, window.innerHeight], dpr: window.devicePixelRatio,
              topbar: rect('.topbar'), mapRoot: rect('#map-root'), statusbar: rect('.statusbar'),
              legend: rect('#legend-panel'), legendCollapsed: p ? p.classList.contains('collapsed') : null,
              controlsOverflow: (() => { const c = document.querySelector('.controls'); return c ? [c.scrollWidth, c.clientWidth] : null; })(),
              bodyScroll: [document.body.scrollWidth, document.body.clientWidth],
            };
          })()`);
          console.log('[layout]', JSON.stringify(r));
        } catch (e) { console.error('[layout] dump failed', e); }
      }, 3500);
    });
  }
}

// ---------------------------------------------------------------------------
// 小地图拖动：渲染层按下 -> 主进程按光标位置移动窗口
// （渲染层 mousemove 只在指针位于窗口内可靠；主进程轮询光标则移出窗口也不丢）
// ---------------------------------------------------------------------------

function miniWorkArea(point) {
  try {
    const d = point ? screen.getDisplayNearestPoint(point) : screen.getPrimaryDisplay();
    return d.workArea;
  } catch {
    return screen.getPrimaryDisplay().workArea;
  }
}

/** 把悬浮窗钉回"正方形 + 指定位置"。
 *  坑：Windows 上 150% 缩放（DIP→物理像素取整）时，反复 setPosition 会让窗口尺寸
 *  每次"漂"大 1px，拖动几秒就从 300 变成 700+。所以拖动时一律用 setBounds 带上尺寸。 */
function placeMini(x, y) {
  if (!miniAlive()) return;
  const size = miniSize();
  const b = miniWin.getBounds();
  if (b.width === size && b.height === size && b.x === x && b.y === y) return;
  miniWin.setBounds({ x, y, width: size, height: size }, false);
}



// ---------------------------------------------------------------------------
// 雷达"Ctrl + 拖动 = 平移圆盘里的地图"
// 和拖动窗口一样由主进程按真实光标位置轮询，而不是让渲染层收 pointermove：
//  - 透明无边框窗口上 setPointerCapture 不可靠，光标一离开 300px 圆盘事件就断了，
//    表现为"按住 Ctrl 拖，地图只动一点点"；
//  - 主进程轮询则光标移到哪、甚至移出屏幕都不会丢。
// 主进程只负责报光标位置，真正的平移换算在渲染层（和主窗口地图拖动共用一份数学）。
// ---------------------------------------------------------------------------
// Alt 手势（Alt+左键拖动 / Alt+滚轮改大小）已按用户要求移除（2026-11-15）；
// 但 startMiniDrag/stopMiniDrag 是**普通拖动窗口**的实现（未锁定时按住圆盘拖），必须留着。
/**
 * 把"雷达窗口大小"落到窗口上（设置页那个滑块 -> 即时生效）。
 * 以圆盘中心为基准缩放：变大/变小时，你正盯着的那块地图留在原地，
 * 而不是窗口左上角钉住、圆盘往右下长出去。
 *
 * 注意雷达窗口是 `resizable:false`（无边框窗口默认能从边缘拖大小，会跟看门狗打架）。
 * 有些平台上"不可缩放"的窗口会忽略 setBounds 里的尺寸，所以这里临时放开一次，
 * 设完立刻收回去 —— 同步代码块里没有用户交互，不存在被手动拖大的窗口期。
 */
/**
 * Alt + 滚轮：缩放**雷达本身**（用户 2026-11-22）。
 * 以圆心为基准（applyMiniSize 内部就是 resizeAroundCenter），每格 20px，夹在 180~560。
 * @returns {number} 新的边长
 */
/**
 * 应用「雷达大小」快捷键（用户 2026-11-24）。
 * 开关关闭时：把这个槽位占过的所有组合都注销，**不注册新的**，
 * 这样 = / - 完全还给系统/游戏，不再被软件截获。
 */
function applyMiniSizeHotkeys() {
  // 默认关（2026-11-25）：只有**明确 true** 才注册 = / -；没设置过（undefined）也当关闭，
  // 否则老配置里缺这个字段时会把 = / - 又抢回去。
  if (!settings || settings.miniSizeHotkeys !== true) {
    const slot = HOTKEY_SLOTS.miniSizeUpHotkey;
    const down = HOTKEY_SLOTS.miniSizeDownHotkey;
    for (const sl of [slot, down]) {
      if (!sl) continue;
      for (const acc of [sl.now, ...(sl.extra || [])]) {
        if (acc) { try { globalShortcut.unregister(acc); } catch {} }
      }
      sl.now = null;
      sl.extra = [];
    }
    appLog('[热键] 雷达大小快捷键已关闭（= 和 - 已释放）');
    return;
  }
  applyHotkey('miniSizeUpHotkey', settings && settings.miniSizeUpHotkey, '=', () => { resizeMiniBy(-1); });
  applyHotkey('miniSizeDownHotkey', settings && settings.miniSizeDownHotkey, '-', () => { resizeMiniBy(1); });
}

function resizeMiniBy(deltaY) {
  if (!settings) return miniSize();
  const cur = miniSize();
  const step = Number(deltaY) < 0 ? 20 : -20;   // 向上滚 = 变大（和地图缩放同一个方向感）
  const next = clampMiniSize(cur + step);
  if (next === cur) return cur;
  settings.miniSize = next;
  applyMiniSize();
  saveSettings();   // 顺手记住：下次启动还是这个大小
  return next;
}

/**
 * 圆形雷达 + 不透明窗口时，把**窗口本身**裁成圆（按行扫掠，2px 一条）。
 *
 * 为什么非裁不可：`transparent: false` 的窗口是个矩形，CSS 的 `border-radius` /
 * `clip-path` 只裁内容、裁不掉窗口，四角会露出底色 —— 就是用户说的
 * 「圆形雷达外面套着一个圆角矩形边框」。上一版为了绕开它，直接把用户的形状改成方形，
 * 结果用户连圆形都选不了（2026-11-30 报）。setShape 改的是窗口区域，圆外像素压根不存在。
 *
 * 方形 / 透明窗口什么都不做：方形本来就是矩形；透明窗口只有圆盘有像素。
 * 两个角落按钮会被裁掉，靠渲染层的 `body.opaque` 把它们挪进圆内（见 minimap.html）。
 */
function applyMiniWindowShape(win) {
  const w = win || miniWin;
  if (!w || w.isDestroyed()) return;
  const square = !!(settings && settings.miniShape === 'square');
  const needClip = !square && shouldUseOpaqueWindows();
  try {
    if (!needClip) { w.setShape([]); return; }
    const b = w.getBounds();
    // 按**物理像素**一行一条算，再换算回 DIP —— setShape 收的是 DIP，Windows 的
    // SetWindowRgn 是物理像素，所以只有按物理行切才能做到 1px 台阶（2 DIP 一条在
    // 150% 缩放下是 3px 台阶，肉眼一眼就是锯齿）。
    let sf = 1;
    try { sf = screen.getDisplayMatching(b).scaleFactor || 1; } catch {}
    const rPhys = (Math.min(b.width, b.height) / 2) * sf;
    const cxPhys = (b.width / 2) * sf, cyPhys = (b.height / 2) * sf;
    const hPhys = Math.round(b.height * sf);
    // 行高至少 1 DIP：DIP 取整后相邻行才不会留缝（宁可重叠，不可漏白）
    const rowDip = Math.max(1, Math.ceil(1 / sf));
    const rects = [];
    for (let py = 0; py < hPhys; py += 1) {
      const dy = Math.min(Math.abs(py + 0.5 - cyPhys), rPhys);
      const half = Math.sqrt(Math.max(0, rPhys * rPhys - dy * dy));
      const xDip = (cxPhys - half) / sf;
      const wDip = (half * 2) / sf;
      const y = Math.min(Math.round(py / sf), b.height - 1);
      rects.push({
        x: Math.max(0, Math.round(xDip)),
        y,
        width: Math.max(1, Math.round(wDip)),
        height: rowDip,
      });
    }
    w.setShape(rects);
  } catch (e) {
    // 裁不出来就保持矩形（圆外会露底色），至少雷达还能看见
    appLog('[小地图] 圆形裁剪失败，保持矩形窗口：' + ((e && e.message) || e));
  }
}

function applyMiniSize() {
  if (!miniAlive()) return false;
  const size = miniSize();
  const b = miniWin.getBounds();
  if (b.width === size && b.height === size) return false;
  const area = miniWorkArea({ x: b.x + b.width / 2, y: b.y + b.height / 2 });
  const pos = resizeAroundCenter(b, size, area);
  let wasResizable = true;
  try {
    wasResizable = typeof miniWin.isResizable === 'function' ? miniWin.isResizable() : true;
    if (!wasResizable) miniWin.setResizable(true);
  } catch {}
  miniWin.setBounds({ x: pos.x, y: pos.y, width: size, height: size }, false);
  // 尺寸变了，圆形裁剪要按新像素重算（setShape 是按行拼的，跟尺寸强绑定）
  applyMiniWindowShape(miniWin);
  try { if (!wasResizable) miniWin.setResizable(false); } catch {}
  // 位置也跟着改（缩放是"以中心为准"地挪窗口），否则下次启动会用旧的左上角坐标
  settings.miniPos = { x: pos.x, y: pos.y };
  saveSettings();
  try { miniWin.webContents.invalidate(); } catch {}
  miniLog(`窗口大小 ${b.width}×${b.height} → ${size}，位置 ${pos.x},${pos.y}`);
  broadcastMiniStatus();
  return true;
}

// Alt 手势已删，但 startMiniDrag/stopMiniDrag 仍是**普通拖动窗口**的实现（穿透窗口靠它），
// 这个变量必须留着 —— 之前恢复函数时漏了声明，关闭窗口时 stopMiniDrag 直接抛
// ReferenceError: miniDrag is not defined（用户 2026-11-15 报的两个报错）。
let miniDrag = null;

function stopMiniDrag(reason = 'release') {
  if (!miniDrag) return;
  clearInterval(miniDrag.timer);
  miniDrag = null;
  if (miniAlive()) {
    try {
      const b = miniWin.getBounds();
      settings.miniPos = { x: b.x, y: b.y };
      saveSettings();
      // 松手时把尺寸也钉回来（防御：历史版本累积放大过的窗口会立刻恢复正常）
      const size = miniSize();
      if (b.width !== size || b.height !== size) {
        miniLog(`拖动结束：大小 ${b.width}×${b.height} → ${size}`);
        placeMini(b.x, b.y);
      }
      miniWin.webContents.invalidate();
      broadcastMiniStatus();
      miniLog(`拖动结束（${miniWhyCn(reason)}）：位置 ${b.x},${b.y}`);
    } catch (e) { miniLog('拖动结束处理失败：' + e.message); }
  } else {
    miniLog(`拖动结束（${miniWhyCn(reason)}）：窗口已不存在`);
  }
}

function startMiniDrag() {
  if (!miniAlive() || miniWin.isDestroyed()) return false;
  if (miniDrag) stopMiniDrag('restart');
  const b = miniWin.getBounds();
  const cursor = screen.getCursorScreenPoint();
  const offset = { x: cursor.x - b.x, y: cursor.y - b.y };
  const started = Date.now();
  miniLog(`开始拖动：光标 ${cursor.x},${cursor.y}，偏移 ${offset.x},${offset.y}，窗口 ${b.x},${b.y} ${b.width}×${b.height}`);
  miniDrag = {
    offset,
    started,
    timer: setInterval(() => {
      if (!miniAlive()) return stopMiniDrag('window-gone');
      if (Date.now() - started > 15000) return stopMiniDrag('timeout');
      if (!miniWin.isVisible()) return stopMiniDrag('hidden');
      try {
        const c = screen.getCursorScreenPoint();
        const next = dragTarget(c, offset, miniSize(), miniWorkArea(c));
        placeMini(next.x, next.y);
      } catch (e) { stopMiniDrag('error: ' + e.message); }
    }, 12),
  };
  return true;
}

let miniPan = null; // { timer, started, last:{x,y} }

function stopMiniPan(reason = 'release') {
  if (!miniPan) return;
  clearInterval(miniPan.timer);
  miniPan = null;
  miniLog(`平移结束（${miniWhyCn(reason)}）`);
  if (miniAlive()) {
    try { miniWin.webContents.invalidate(); } catch {}
    try { miniWin.webContents.send('mini:pan-end', {}); } catch {}   // 让渲染层清掉平移状态
  }
}

function startMiniPan() {
  if (!miniAlive() || miniWin.isDestroyed()) return null;
  if (miniPan) stopMiniPan('restart');
  const cursor = screen.getCursorScreenPoint();
  const started = Date.now();
  miniLog(`开始平移：光标 ${cursor.x},${cursor.y}`);
  miniPan = {
    started,
    last: { x: cursor.x, y: cursor.y },
    timer: setInterval(() => {
      if (!miniAlive()) return stopMiniPan('window-gone');
      if (Date.now() - started > 15000) return stopMiniPan('timeout');
      try {
        const c = screen.getCursorScreenPoint();
        if (c.x === miniPan.last.x && c.y === miniPan.last.y) return;
        miniPan.last = { x: c.x, y: c.y };
        miniWin.webContents.send('mini:pan', { x: c.x, y: c.y });
      } catch (e) { stopMiniPan('error: ' + e.message); }
    }, 12),
  };
  // 钩子（Ctrl+拖动）起头时渲染层并不知道，得把基准点推过去 —— 否则它三个前置条件
  // （mapPanning/panStart/panBase）都是空的，mini:pan 消息全被丢掉（用户 2026-11-15）。
  if (miniAlive()) { try { miniWin.webContents.send('mini:pan-begin', { x: cursor.x, y: cursor.y }); } catch {} }
  return cursor; // 渲染层拿它当基准点
}

// ---------------------------------------------------------------------------
// 真实按键状态助手（Windows）
// 坑：雷达窗口 focusable:false（键盘焦点在游戏那边），实测渲染层 pointerdown 里的
// e.ctrlKey 可能是 false —— 于是"按住 Ctrl 拖动"会被当成"拖动窗口"。
// 解决办法：直接问系统。启动时拉一个常驻 PowerShell，问一次 Ctrl 是否按着（毫秒级往返），
// 拿不到就返回 null，调用方退回 ctrlKey 判定。
// ---------------------------------------------------------------------------
let keyHelper = null; // { proc, queue: [], buf: '', dead: bool }

const KEY_HELPER_PS = [
  'Add-Type -AssemblyName System.Windows.Forms',
  '$o = [Console]::Out',
  '$i = [Console]::In',
  'while ($true) {',
  '  $line = $i.ReadLine()',
  '  if ($line -eq $null) { break }',
  '  if ([System.Windows.Forms.Control]::ModifierKeys -band [System.Windows.Forms.Keys]::Control) { $o.WriteLine("1") } else { $o.WriteLine("0") }',
  '  $o.Flush()',
  '}',
].join('\n');

function startKeyHelper() {
  if (keyHelper) return;
  try {
    const proc = require('child_process').spawn('powershell', [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', KEY_HELPER_PS,
    ], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    keyHelper = { proc, queue: [], buf: '', dead: false };
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk) => {
      keyHelper.buf += chunk;
      let i;
      while ((i = keyHelper.buf.indexOf('\n')) >= 0) {
        const line = keyHelper.buf.slice(0, i).trim();
        keyHelper.buf = keyHelper.buf.slice(i + 1);
        const resolve = keyHelper.queue.shift();
        if (resolve) resolve(line === '1' ? true : line === '0' ? false : null);
      }
    });
    const fail = () => {
      if (!keyHelper) return;
      keyHelper.dead = true;
      while (keyHelper.queue.length) keyHelper.queue.shift()(null);
    };
    proc.on('error', fail);
    proc.on('exit', fail);
  } catch { keyHelper = null; }
}

/** Ctrl 现在按着吗？拿不到返回 null */
function ctrlKeyDown() {
  if (!keyHelper || keyHelper.dead || !keyHelper.proc.stdin.writable) return Promise.resolve(null);
  return new Promise((resolve) => {
    keyHelper.queue.push(resolve);
    try { keyHelper.proc.stdin.write('?\n'); } catch { resolve(null); }
    setTimeout(() => {
      const i = keyHelper && keyHelper.queue.indexOf(resolve);
      if (i >= 0) { keyHelper.queue.splice(i, 1); resolve(null); } // 超时兜底
    }, 800);
  });
}

function stopKeyHelper() {
  if (!keyHelper) return;
  try { keyHelper.proc.stdin.end(); } catch {}
  try { keyHelper.proc.kill(); } catch {}
  keyHelper = null;
}

// ---------------------------------------------------------------------------
// 大地图（用户 2026-11-23）：按 M 打开一张几乎全屏的地图，操作逻辑和主界面完全一致
// —— 因为**加载的就是同一个 map.html**，只是用 ?bigmap=1 把外围界面藏起来。
// 这样平移/缩放/标记/任务点/玩家位置全都是现成的，不用再维护第二套。
// ---------------------------------------------------------------------------
let bigmapWin = null;

function bigmapAlive() {
  return !!(bigmapWin && !bigmapWin.isDestroyed());
}

/**
 * 大地图此刻**真的在屏幕上**吗（用户 2026-12-10）。
 *
 * 常驻模式下「收起」只是 hide()，窗口对象还活着；以前热键只判 `bigmapAlive()`，
 * 于是藏起来的地图也算「开着，按 M 是关闭」→ 焦点在浏览器/桌面时按 M 反而把地图又亮出来。
 */
function bigmapShown() {
  try { return !!(bigmapWin && !bigmapWin.isDestroyed() && bigmapWin.isVisible()); } catch { return false; }
}

/**
 * 快捷键要打开大地图时，允许吗（用户 2026-12-10：「焦点不在游戏，按 M 还是会打开大地图」）。
 *
 * 走字母热键时 `mouseLockedTrusted` 已经证明"游戏在前台且鼠标锁着"，不用再查。
 * 其余情况（globalShortcut 兜底、判断超时）在这里补一次前台检查 —— 常驻模式「窗口藏着再按 M
 * 应该重新显示」那条路以前直接跳过了检查，这才是"在浏览器里按 M 也弹地图"的来源。
 */
async function bigmapOpenAllowed(fromHotkey, opts = {}) {
  if (!fromHotkey || opts.mouseLockedTrusted) return true;
  const fg = await gameForegroundNow();
  if (fg === true) return true;
  if (fg === false) {
    appLog('[大地图] 游戏不在前台，忽略这次按键');
    return false;
  }
  // 拿不到前台信息（助手没起来）：退回"在局内 + 我们自己的窗口没焦点"
  let ours = null;
  try { ours = BrowserWindow.getFocusedWindow(); } catch {}
  if (ours || !inRaidNow()) {
    appLog('[大地图] 拿不到前台信息，按保守策略忽略');
    return false;
  }
  return true;
}

let bigmapFocusTimer = null;
/**
 * 关掉「失焦/回游戏就自动关」——**只给基准用**（`--bigmap-bench` 的常驻对照）。
 *
 * 常驻模式要 `hide()` 而不是 `close()`，但现在一 hide 就触发 blur → 120ms 后自己 close，
 * 窗口直接没了。量"常驻能省多少"必须先把这个自动关闭按住，否则测的是空气。
 * 生产路径永远是 false。
 */
let bigmapNoAutoClose = false;

/**
 * 这次大地图是**快捷键**打开的吗（用户 2026-12-07）。
 *
 * 只有这种才在关掉时把焦点还给游戏 —— 顶栏按钮打开的话，关掉后焦点该回主窗口，
 * 硬塞给游戏反而把用户从软件里踢出去。
 */
let bigmapOpenedByHotkey = false;

/**
 * 这次大地图是什么时候露脸的、露脸之后拿到过焦点没有（用户 2026-12-10）。
 *
 * 「按下大地图、什么都不做，它自己关了」：常驻模式下 `show()` 一个早就存在的窗口，
 * Windows 的前台锁会拒绝我们抢焦点（上一个输入事件进了游戏进程），于是
 * `GetForegroundWindow()` 仍旧返回游戏 → 600ms 后的焦点轮询判成"用户回游戏了" → 关掉。
 * 日志里每次开图 0.6~0.7 秒后必现 `[大地图] 焦点回到游戏 → 隐藏（常驻）`。
 *
 * 所以两条规则：
 *  · `bigmapShownAt`：露脸后 2 秒内的焦点抖动一律不算"用户走了"（游戏/输入法抢前台很常见）；
 *  · `bigmapHadFocus`：这次显示期间**从来没拿到过焦点**，就绝不用"游戏在前台"去关它 ——
 *    那种情况是我们没抢到前台，不是用户切走了。
 */
let bigmapShownAt = 0;
let bigmapHadFocus = false;

/**
 * 最近一次"大地图开/关"的时刻（2026-12-13）。
 *
 * 只为一件事：`[key] Shift down/up` 这两行诊断日志原来**每次按键都写**，三天刷了
 * 15677 行（占 app.log 四分之一），把真正有用的信号全埋了。Shift 卡死只可能发生在
 * 开图/关图前后那几秒，所以现在只在「大地图正开着」或「刚开/关 3 秒内」记。
 * 窗口外的按键一律不记 —— 那不是诊断，那是噪音。
 */
let lastMapToggleAt = 0;
const MAP_KEY_LOG_WINDOW_MS = 3000;
function mapKeyLogWindow() {
  if (typeof bigmapShown === 'function' && bigmapShown()) return true;
  return Date.now() - lastMapToggleAt < MAP_KEY_LOG_WINDOW_MS;
}

/** 露脸时打卡：两条 show 路径都要在 show() 之前调一次 */
function armBigmapShowClock() {
  bigmapShownAt = Date.now();
  bigmapHadFocus = false;
  lastMapToggleAt = Date.now();   // 开图：开 [key] 诊断窗口（见 mapKeyLogWindow）
}

/**
 * 大地图**永不自动聚焦**（2026-12-23 根治「多次开大地图 Shift 卡死」）。
 *
 * 旧方案的问题：无论 show()+focus()，还是 showInactive 后再去 focus()，只要程序化地
 * 把前台从游戏切到地图，按键的抬起事件就会落到地图窗口上（玩家按着 Shift 跑动时
 * 开图，Shift 的 keyup 就丢在游戏外面）；之后所有"补发 keyup / 回前台 resync /
 * 强制松开"都只是事后补救，时机稍纵即逝，多次开图照样复发。
 *
 * 现在从源头移除：大地图只用 showInactive() 显示，进程里不再有任何 bigmapWin.focus()/
 * show()/moveTop() 的自动聚焦调用；焦点始终留在游戏里，按键的按下、抬起全在游戏内完成。
 * 玩家要操作地图（搜索框打字、Esc 关闭）时，用鼠标点一下地图窗口，由系统正常激活；
 * 不点就只是一张置顶的悬浮图，关图靠再按一次快捷键 / 关闭按钮。
 */

/**
 * 焦点回到游戏就自动关掉大地图（用户 2026-11-23）。
 *
 * 为什么用轮询：Windows 没有"前台窗口变了"的 JS 事件，只能隔一会儿问一次。
 * 600ms 一次：切回游戏后最多半秒就收起来，用户几乎感觉不到延迟；
 * 问的是同一个常驻助手（不是每次 spawn 进程），开销可以忽略。
 */
function startBigmapFocusWatch() {
  stopBigmapFocusWatch();
  bigmapFocusTimer = setInterval(async () => {
    if (!bigmapAlive()) { stopBigmapFocusWatch(); return; }
    if (bigmapNoAutoClose) return;   // 基准用：常驻对照期间不自动关
    // 露脸 1.5 秒内不做判断：游戏/输入法/任务栏都可能在这一瞬把前台抢回去
    if (Date.now() - bigmapShownAt < 1500) return;
    // 这次显示期间压根没拿到过焦点 —— 是前台锁没让我们抢到，不是用户切走了
    // （用户 2026-12-10：「按下大地图，然后不操作，就会自己关闭」）
    if (!bigmapHadFocus) return;
    const fg = await gameForegroundNow();
    if (fg === true) {
      dismissBigMap('焦点回到游戏');
    }
  }, 600);
}

function stopBigmapFocusWatch() {
  if (bigmapFocusTimer) { clearInterval(bigmapFocusTimer); bigmapFocusTimer = null; }
}

/**
 * 收起大地图 —— **常驻模式只 hide，否则直接 close**。
 *
 * 用户 2026-12-01："针对 F7，可以一直隐藏，而不是按下再渲染窗口，对吧？"
 * 实测（`npm start -- --bigmap-bench`，2560x1440）：
 *   每次重建 → 按下到"地图真正可用"（686 个标记画完）**371ms**
 *              （其中窗口能显示 155ms、页面加载完 176ms，剩下是 6MB maps-dump + SVG 重建）
 *   常驻 hide/show → **12ms**（平均 10~14ms）
 * 代价：常驻一个渲染进程，约 **+200MB**。
 *
 * 所以这个开关默认关（老行为：关窗即释放），勾上的人拿内存换手感。
 *
 * 常驻时还得把 `backgroundThrottling` 打开：建窗时为了"一打开就能立刻画"关掉了节流，
 * 藏着的时候还全速跑定时器/动画就是纯烧 CPU。
 */
/**
 * 常驻窗口的空闲释放（用户 2026-12-01）。
 *
 * 规则（用户原话）："这个隐藏的机制，只在第一次打开大地图之后才启用，
 * 并且如果过了 5 分钟没开，那就关掉窗口下一次重新打开。"
 *
 * 拆成两条：
 *   1. **不预建**。启动时绝不提前造这个窗口 —— 只有用户真的按过一次 F7、
 *      并且把它收起过之后，才会有"藏着的窗口"这回事。
 *      （`createBigMapWindow()` 只在 toggleBigMap 和基准工具里被调，没有启动路径。）
 *   2. **藏起来 5 分钟没再打开，就真关掉**，把那 ~200MB 还给系统；
 *      下次按 F7 走正常的重建流程（373ms）。等于"常驻只在连续使用期间生效"。
 *
 * 计时从"收起"那一刻开始，打开就清零；万一触发时窗口是可见的（理论上不该发生），
 * 就重新计时，绝不把用户正在看的地图关掉。
 */
const BIGMAP_IDLE_CLOSE_MS = (() => {
  // TAKOV_BIGMAP_IDLE_MS 只给基准/自检用（`--bigmap-bench` 把 5 分钟缩成 1.5 秒来验），
  // 生产环境不会带这个变量。和 TAKOV_USER_DATA 一个路数。
  const v = Number(process.env.TAKOV_BIGMAP_IDLE_MS);
  return Number.isFinite(v) && v > 0 ? v : 5 * 60 * 1000;
})();
let bigmapIdleTimer = null;

/** 超时时长的可读写法（基准会把它缩到秒级，日志不能跟着说"0 分钟"） */
function bigmapIdleHuman() {
  return BIGMAP_IDLE_CLOSE_MS >= 60000
    ? `${Math.round(BIGMAP_IDLE_CLOSE_MS / 60000)} 分钟`
    : `${Math.round(BIGMAP_IDLE_CLOSE_MS / 1000)} 秒`;
}

function stopBigmapIdleTimer() {
  if (bigmapIdleTimer) { clearTimeout(bigmapIdleTimer); bigmapIdleTimer = null; }
}

function startBigmapIdleTimer() {
  stopBigmapIdleTimer();
  bigmapIdleTimer = setTimeout(() => {
    bigmapIdleTimer = null;
    if (!bigmapAlive()) return;
    let visible = true;
    try { visible = bigmapWin.isVisible(); } catch {}
    if (visible) { startBigmapIdleTimer(); return; }   // 正在看，别关，重新计时
    appLog(`[大地图] 常驻超时（${bigmapIdleHuman()}没打开）→ 释放窗口，下次按 F7 重新建`);
    disarmBigmapCloseKeys();
    restoreMouseAfterBigMap('常驻超时');
    try { bigmapWin.close(); } catch {}
    bigmapWin = null;
    stopBigmapFocusWatch();
    broadcast({ bigmapOpen: false });
    repaintMiniAfterBigmap('idle-release');
  }, BIGMAP_IDLE_CLOSE_MS);
}

/**
 * 把前台交给游戏，然后再 resolve（用户 2026-12-10：常驻模式下收起大地图后 Shift 失效）。
 *
 * 复盘：`hide()` 一个**有焦点的**窗口时，有的机器上 Windows 不会把激活权交给游戏，
 * 而是把"我们自己的隐藏窗口"留在前台 —— 游戏从此拿不到键盘（Shift 的按下/松开全丢），
 * 表现就是"按住 Shift 跑不起来，必须把软件关掉才恢复"。用户也确认了：关掉「大地图常驻内存」
 * 就没事，因为非常驻是直接 close()，窗口没了自然不存在这个问题。
 * 所以收起前先把游戏抢回前台（`focusGameNow` 内部 AttachThreadInput + 三重兜底），
 * 抢到了再 hide；抢不到也照样收起，由 `focusGameLater` 再补一次。
 */
function handBackFocusToGame(reason) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (r) => {
      if (settled) return;
      settled = true;
      if (r) appLog(`[大地图] ${reason}：先归还焦点（${r}）`);
      resolve(r || 'timeout');
    };
    // 助手可能还没起（第一次用要起 PowerShell），400ms 拿不到就先收起，别让地图卡着不走
    const timer = setTimeout(() => finish('timeout'), 400);
    focusGameNow().then((r) => { clearTimeout(timer); finish(r); })
      .catch(() => { clearTimeout(timer); finish('err'); });
  });
}

function dismissBigMap(reason, opts = {}) {
  if (!bigmapAlive()) return;
  lastMapToggleAt = Date.now();   // 关图：开 [key] 诊断窗口（见 mapKeyLogWindow）
  let visible = true;
  try { visible = bigmapWin.isVisible(); } catch {}
  // 焦点归还游戏（用户 2026-12-07）：只对"用户主动关"的路径生效
  // （快捷键再按一次 / Esc / 浮层关闭按钮）。失焦、空闲回收这些不抢回来 ——
  // 那时用户已经去别的地方了，硬抢前台反而打断人。
  // 地图从不抢前台/键盘焦点，所以正常情况下无需“还焦点”；只有曾经拿到过焦点
  // （老路径或用户手动激活过）时才按原来的逻辑交还。
  // 2026-12-23：大地图窗口现在永远不可聚焦（bigmapHadFocus 永远为 false），
  // 不能再拿它当"要不要归还前台"的条件 —— 否则快捷键开图后收起时完全不归还前台，
  // 常驻隐藏窗口留在前台，游戏收不到键盘/鼠标（表现为第二次打开后什么都按不了）。
  // 只要这次是用户主动收起（快捷键再按一次 / Esc / 顶栏关闭按钮，opts.restoreFocus=true），
  // 就归还前台给游戏；失焦/空闲超时等路径不抢。
  const restoreFocus = (opts.restoreFocus === true);
  const resident = !!(settings && settings.bigmapResident);
  // 已经藏着了就别再走一遍：hide() 本身会触发 blur，blur 又会回到这里，
  // 不拦的话每次收起都会打两行日志、发两次 bigmapOpen:false。
  if (resident && !visible) return;

  const hideOrClose = () => {
    if (!bigmapAlive()) return;
    disarmBigmapCloseKeys();
    restoreMouseAfterBigMap(reason);
    if (resident) {
      appLog(`[大地图] ${reason}：隐藏窗口（常驻）`);
      // 藏起来之前把"前台/置顶/可激活"三样都让出去：常驻窗口留在内存里，
      // 但不该再以任何方式占着前台或抢激活（Shift 失效就是前台没交干净）。
      // 重新显示时只用 showInactive() 显示（见 toggleBigMap 的常驻分支），不会自动抢焦点；
      // 玩家用鼠标点地图时由系统正常激活。
      // 不要在这里取消置顶：隐藏后再显示会丢掉置顶层级，
      // 第二次打开时地图看得见但鼠标事件落到游戏上（拖不动地图）。隐藏期间保持置顶即可。
      try { bigmapWin.setFocusable(false); } catch {}
      try { bigmapWin.hide(); } catch {}
      try { bigmapWin.webContents.setBackgroundThrottling(true); } catch {}
      stopBigmapFocusWatch();
      startBigmapIdleTimer();   // 藏起来就开始计时，5 分钟没人看就释放
      broadcast({ bigmapOpen: false });
      repaintMiniAfterBigmap('resident-hide');
      return;
    }
    appLog(`[大地图] ${reason}：关闭窗口`);
    // 非常驻：窗口直接销毁。hide() 那一步以前是为了让 Windows 顺手把激活权交给游戏；
    // 现在 restoreFocus 的路径已经先把前台抢回来了（见下面 handBackFocusToGame），
    // 没抢回前台的那些路径本来也不该动焦点。
    try { bigmapWin.close(); } catch {}
    bigmapWin = null;
    stopBigmapFocusWatch();
    stopBigmapIdleTimer();
    broadcast({ bigmapOpen: false });
    repaintMiniAfterBigmap('closed');
  };

  if (!restoreFocus) { hideOrClose(); return; }
  // 主动收起：先把前台还给游戏，再隐藏/关闭（用户 2026-12-10 的 Shift 失效）
  handBackFocusToGame(reason).then((r) => {
    hideOrClose();
    if (r !== 'ok') focusGameLater(reason);   // 没抢到：藏完再补一次
    ensureGameForegroundAfterMap(reason, true);   // 用户主动收起：不管局内局外，藏完盯 1.6 秒确保前台回到游戏
  });
}

function createBigMapWindow() {
  if (bigmapAlive()) return bigmapWin;
  const tCreate = Date.now();
  stopBigmapIdleTimer();   // 新窗口不该带着上一轮的空闲计时
  // **整屏**（用户 2026-11-23）：用 display.bounds 而不是 workArea，
  // 这样连任务栏那条也铺满，和屏幕一样大。
  // **用鼠标所在屏**（用户 2026-11-26）：多显示器时主屏可能不是玩家正在看的那个，
  // 开到主屏上等于"打不开"。
  let wa = { x: 0, y: 0, width: 1920, height: 1080 };
  try { wa = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).bounds; } catch {}
  const w = wa.width;
  const h = wa.height;
  bigmapWin = new BrowserWindow({
    width: w, height: h,
    x: wa.x,
    y: wa.y,
    frame: false,
    // **无边框 + 盖住任务栏**（用户 2026-12-07）：
    //  · thickFrame:false —— Windows 上 frame:false 仍会带 WS_THICKFRAME，
    //    表现是窗口周围有一圈可拖拽的边框 + 投影 + Win11 的圆角，看着就不像"整屏地图"。
    //    关掉它才是真正的无边框（代价：不能用鼠标拖边改大小，整屏地图本来也不需要）。
    //  · resizable 必须跟着 false（thickFrame 关掉后拖边就没了意义，留着会互相打架）
    thickFrame: false,
    resizable: false,
    movable: false,
    fullscreenable: false,
    // 2026-12-23 根治（用户）：大地图窗口禁止获取键盘焦点。
    // 点地图用鼠标照样能交互，但键盘焦点永远留在游戏，游戏的按键按下/抬起不会丢。
    focusable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    hasShadow: false,
    backgroundColor: '#0b0e13',
    show: false,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, backgroundThrottling: false },
  });
  // 双保险：即使某些平台/版本建窗时没应用 focusable，也强制不可聚焦。
  try { bigmapWin.setFocusable(false); } catch {}
  // **盖住任务栏**（用户 2026-12-07）：alwaysOnTop:true 的默认层级是 'floating'，
  // 和 Windows 任务栏同级 —— 同级时任务栏压在上面，屏幕底部会留一条。
  // 'screen-saver' 是 Electron 能给的最高层级，比任务栏高。
  try { bigmapWin.setAlwaysOnTop(true, 'screen-saver'); } catch {}
  safeLoad(bigmapWin, 'app://renderer/map.html?bigmap=1', '大地图');
  // **一失焦就消失**（用户 2026-11-23）：这个窗口只在"我在看地图"时存在。
  // 切到游戏、切到浏览器、点桌面 —— 只要焦点不在它身上就收起来。
  //
  // 两个保护：
  //  · 开窗后 500ms 内不响应 blur（全屏游戏抢焦点时可能刚 show 就收到一次 blur，
  //    那样会"按 F7 闪一下就没了"）；
  //  · 延迟 120ms 再判断一次 isFocused()，避免点面板/切输入法这种瞬时失焦把它关掉。
  const openedAt = Date.now();
  // 这次显示期间拿到过焦点吗 —— 焦点轮询据此判断"是不是用户切走了"（见 bigmapHadFocus）
  bigmapWin.on('focus', () => { bigmapHadFocus = true; });
  bigmapWin.on('blur', () => {
    setTimeout(() => {
      if (!bigmapAlive()) return;
      if (bigmapNoAutoClose) return;   // 基准用：常驻对照期间不自动关
      if (Date.now() - openedAt < 500) return;
      // 露脸 2 秒内不响应失焦（用户 2026-12-10：开图后游戏抢一次前台就被关掉）
      if (Date.now() - bigmapShownAt < 2000) return;
      try { if (bigmapWin.isFocused()) return; } catch { return; }
      dismissBigMap('失焦');
    }, 120);
  });
  startBigmapFocusWatch();   // 焦点回到游戏也兜一层（用户 2026-11-23）
  // 分段计时（用户 2026-12-01 问"F7 能不能一直藏着别每次重建"）：
  // 这两个数字就是"重建 vs 常驻"省下来的那部分，没有它们讨论优化纯靠感觉。
  //   ready-to-show = 窗口能显示的时刻（用户"看到东西"的下限）
  //   did-finish-load = 页面脚本跑完（地图数据还要再等一拍，见 renderer 里的 map switch）
  bigmapWin.once('ready-to-show', () => {
    try {
      // 显示前再把 bounds 钉一次：建窗时给过整屏，但 show 之前系统可能按 DPI / 任务栏
      // 重算一遍，底部就漏出一条任务栏（用户 2026-12-07）。
      const wa2 = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).bounds;
      bigmapWin.setBounds({ x: wa2.x, y: wa2.y, width: wa2.width, height: wa2.height });
      bigmapWin.setAlwaysOnTop(true, 'screen-saver');   // 层级可能被重置，重新钉
      // 2026-12-23：只用 showInactive 显示（不把键盘焦点交给地图），
      // 显示后再把地图设为前台窗口（Win32 SetForegroundWindow，键盘焦点仍不在地图），
      // 让游戏松开鼠标锁定。
      if (!bigmapShown()) {
        armBigmapShowClock();
        try { bigmapWin.setFocusable(false); } catch {}
        bigmapWin.showInactive();
        try { bigmapWin.setAlwaysOnTop(true, 'screen-saver'); bigmapWin.moveTop(); } catch {}
        armBigmapCloseKeys();
        unlockMouseForBigMap('显示');
      }
    } catch {}
    appLog(`[大地图] 窗口已就绪（耗时 ${Date.now() - tCreate}ms）`);
  });
  bigmapWin.webContents.once('did-finish-load', () => {
    appLog(`[大地图] 页面加载完成（耗时 ${Date.now() - tCreate}ms）`);
  });
  bigmapWin.on('closed', () => { disarmBigmapCloseKeys(); restoreMouseAfterBigMap('窗口关闭'); bigmapWin = null; stopBigmapFocusWatch(); stopBigmapIdleTimer(); broadcast({ bigmapOpen: false }); repaintMiniAfterBigmap('window-closed'); });
  appLog('[大地图] 创建窗口：' + w + '×' + h);
  return bigmapWin;
}

/** 按一下开、再按一下关（M 键 / 设置里的按钮都走这里） */
/**
 * 游戏现在是不是在前台 —— 直接复用自动截图那套（src/auto-shot.js 的常驻 PowerShell 助手）。
 *
 * 它内部是 Add-Type 调 user32 的 GetForegroundWindow + GetWindowThreadProcessId，
 * 比对进程名是不是 EscapeFromTarkov。进程只起一次，之后一行命令一个来回（几毫秒）。
 *
 * 自动截图开着就蹭它的助手，不额外起进程；没开才自己起一个（同样只起一次）。
 * 拿不到结果（助手没起来/超时）返回 null，调用方自己决定怎么兜。
 */
let fgHelper = null;
async function gameForegroundNow() {
  // 助手崩过一次就永久报废了（dead=true 之后所有调用直接返回 err）——
  // 用户 2026-11-29 的日志：`自动截图助手不可用（exit 1073807364）` 之后
  // F7 热键再也不注册、自动截图也停摆，直到重启软件。
  // 这里每次先看它还活着没，死了就重建（PowerShell 被系统杀掉时很常见）。
  if (autoShotHelper && !autoShotHelper.alive()) {
    try { autoShotHelper.stop(); } catch {}
    autoShotHelper = null;
    appLog('[前台] 检测到助手已失效，准备重建');
  }
  if (autoShotHelper && typeof autoShotHelper.gameForeground === 'function') {
    try {
      const v = await autoShotHelper.gameForeground();
      if (v === true || v === false) return v;
    } catch {}
  }
  if (fgHelper && !fgHelper.alive()) {
    try { fgHelper.stop(); } catch {}
    fgHelper = null;
    appLog('[前台] 前台助手已失效，准备重建');
  }
  try {
    if (!fgHelper) fgHelper = createKeyPressHelper({ log: (msg) => appLog('[前台] ' + msg) });
    const v = await fgHelper.gameForeground();
    return (v === true || v === false) ? v : null;
  } catch {
    return null;
  }
}

/** 塔科夫进程在运行吗：true / false / null（问不到）。延迟装全局输入钩子用。 */
async function gameRunningNow() {
  if (autoShotHelper && !autoShotHelper.alive()) { try { autoShotHelper.stop(); } catch {} autoShotHelper = null; }
  if (fgHelper && !fgHelper.alive()) { try { fgHelper.stop(); } catch {} fgHelper = null; }
  let helper = autoShotHelper || fgHelper;
  if (!helper || typeof helper.gameRunning !== 'function') {
    try { if (!fgHelper) fgHelper = createKeyPressHelper({ log: (m) => appLog('[前台] ' + m) }); helper = fgHelper; } catch { helper = null; }
  }
  if (!helper || typeof helper.gameRunning !== 'function') return null;
  try {
    const v = await helper.gameRunning();
    return (v === true || v === false) ? v : null;
  } catch { return null; }
}

/**
 * 鼠标是否被锁进窗口（游戏锁鼠标）——只读查询，不改系统状态。
 * 复用 gameForeground 那个助手（别为一个只读查询多起进程）；拿不到返回 null。
 */
async function mouseLockedNow() {
  // 和 gameForegroundNow 一样：助手死了就重建，别一直返回 null
  if (autoShotHelper && !autoShotHelper.alive()) { try { autoShotHelper.stop(); } catch {} autoShotHelper = null; }
  if (fgHelper && !fgHelper.alive()) { try { fgHelper.stop(); } catch {} fgHelper = null; }
  const helper = autoShotHelper || fgHelper;
  const h = helper && typeof helper.mouseLocked === 'function' ? helper
    : (() => { try { if (!fgHelper) fgHelper = createKeyPressHelper({ log: (m) => appLog('[前台] ' + m) }); return fgHelper; } catch { return null; } })();
  if (!h || typeof h.mouseLocked !== 'function') return null;
  try {
    const v = await h.mouseLocked();
    return (v === true || v === false) ? v : null;
  } catch { return null; }
}

/**
 * 把游戏窗口抢回前台（用户 2026-12-07）。
 *
 * 大地图是 alwaysOnTop 且打开时会 focus()，关掉之后 Windows **不一定**把激活权交回
 * 全屏游戏 —— 玩家得先拿鼠标点一下游戏窗口才能继续操作角色，手感很别扭。
 * 所以"快捷键打开的大地图被关掉"时显式把焦点还回去。
 */
async function focusGameNow() {
  if (autoShotHelper && !autoShotHelper.alive()) { try { autoShotHelper.stop(); } catch {} autoShotHelper = null; }
  if (fgHelper && !fgHelper.alive()) { try { fgHelper.stop(); } catch {} fgHelper = null; }
  let helper = autoShotHelper || fgHelper;
  if (!helper || typeof helper.focusGame !== 'function') {
    try { if (!fgHelper) fgHelper = createKeyPressHelper({ log: (m) => appLog('[前台] ' + m) }); helper = fgHelper; } catch { helper = null; }
  }
  if (!helper || typeof helper.focusGame !== 'function') return 'err';
  try { return await helper.focusGame(); } catch { return 'err'; }
}

/** 大地图是否处于“我们释放了鼠标锁”的状态（收起时要恢复） */
let bigmapMouseReleased = false;

/** 大地图关闭键（Esc/Tab）在显示期间临时走 globalShortcut：地图窗口不拿键盘焦点，
 *  但系统热键不依赖焦点，能先于游戏把这两个键吞掉并关地图。 */
const BIGMAP_CLOSE_ACCELS = ['Escape', 'Tab'];
let bigmapCloseKeysArmed = false;
function armBigmapCloseKeys() {
  if (bigmapCloseKeysArmed || !bigmapAlive()) return;
  bigmapCloseKeysArmed = true;
  for (const acc of BIGMAP_CLOSE_ACCELS) {
    try {
      const label = acc === 'Escape' ? 'Esc' : acc;
      const ok = globalShortcut.register(acc, () => {
        if (bigmapShown()) dismissBigMap(label);
      });
      if (!ok) appLog(`[大地图] 关闭键 ${acc} 注册失败（回退到键盘钩子）`);
    } catch (e) {
      appLog(`[大地图] 关闭键 ${acc} 注册异常：${(e && e.message) || e}`);
    }
  }
}
function disarmBigmapCloseKeys() {
  if (!bigmapCloseKeysArmed) return;
  bigmapCloseKeysArmed = false;
  for (const acc of BIGMAP_CLOSE_ACCELS) {
    try { globalShortcut.unregister(acc); } catch {}
  }
}

/**
 * 大地图打开时：不抢前台、不动键盘焦点（键盘始终留在游戏里，按键抬起不丢），
 * 只让常驻 PowerShell 助手把游戏锁住的鼠标释放出来（ClipCursor(NULL) + ShowCursor）。
 * @returns {Promise<'ok'|'err'>}
 */
async function unlockMouseForBigMap(reason) {
  if (autoShotHelper && !autoShotHelper.alive()) { try { autoShotHelper.stop(); } catch {} autoShotHelper = null; }
  if (fgHelper && !fgHelper.alive()) { try { fgHelper.stop(); } catch {} fgHelper = null; }
  let helper = autoShotHelper || fgHelper;
  if (!helper || typeof helper.unlockMouse !== 'function') {
    try { if (!fgHelper) fgHelper = createKeyPressHelper({ log: (m) => appLog('[前台] ' + m) }); helper = fgHelper; } catch { helper = null; }
  }
  if (!helper || typeof helper.unlockMouse !== 'function') return 'err';
  let r = 'err';
  try { r = await helper.unlockMouse(); } catch { r = 'err'; }
  if (r === 'ok') {
    if (bigmapShown()) bigmapMouseReleased = true;
    appLog(`[大地图] ${reason}：释放鼠标锁定 → ok`);
  } else {
    appLog(`[大地图] ${reason}：释放鼠标锁定失败（${r}）`);
  }
  return r;
}

/** 大地图收起时：把鼠标裁剪矩形/光标显示状态恢复成打开前的样子。 */
async function restoreMouseAfterBigMap(reason) {
  if (!bigmapMouseReleased) return 'noop';
  bigmapMouseReleased = false;
  if (autoShotHelper && !autoShotHelper.alive()) { try { autoShotHelper.stop(); } catch {} autoShotHelper = null; }
  if (fgHelper && !fgHelper.alive()) { try { fgHelper.stop(); } catch {} fgHelper = null; }
  const helper = (autoShotHelper && typeof autoShotHelper.restoreMouse === 'function') ? autoShotHelper
    : (fgHelper && typeof fgHelper.restoreMouse === 'function') ? fgHelper : null;
  if (!helper) return 'err';
  let r = 'err';
  try { r = await helper.restoreMouse(); } catch { r = 'err'; }
  appLog(`[大地图] ${reason}：恢复鼠标锁定 → ${r}`);
  return r;
}

/** 异步还焦点：不阻塞收起流程，也不让 UI 等一次 PowerShell 往返 */
function focusGameLater(reason) {
  // 让出一拍再抢：窗口刚隐藏，Windows 还在处理激活切换，
  // 立刻 SetForegroundWindow 会被前台锁挡住（表现就是"还是没回去"）。
  setTimeout(() => {
    focusGameNow().then((r) => {
      if (r === 'ok') {
        appLog(`[大地图] ${reason}：焦点已还给游戏`);
      } else if (r === 'no') appLog(`[大地图] ${reason}：游戏没在运行，不归还焦点`);
      else appLog(`[大地图] ${reason}：归还焦点给游戏失败（${r}）`);
    }).catch(() => {});
  }, 150);
}

/**
 * 收起地图后把前台"盯"回游戏（用户 2026-12-10 晚复报：还是一开图就锁 Shift）。
 *
 * 第一版只做了"hide 前抢一次 + hide 后补一次"，用户这一轮日志证明不够：
 *   `再按一次 → 先还焦点（fail）` → `隐藏（常驻）` → `焦点已还给游戏`
 *   3 秒后又出现 `[焦点] main 获得焦点`
 * 前台在我们自己的窗口和游戏之间来回倒；而前台不在游戏时，游戏**整块键盘都收不到**
 * （Shift 只是玩家最先察觉的那个键）。GetForegroundWindow 查一次只是"过去时"，所以要盯着：
 * 每 200ms 看一次，前台不是游戏就再抢；如果是我们自己的窗口抢到了，先 blur 再抢。
 * 连抢 1.6 秒还抢不回来，就把常驻窗口**销毁**（退化成非常驻）—— 用户实测非常驻没有这毛病，
 * 宁可下次按快捷键重新建窗，也不留一个隐形窗口占着前台。
 *
 * 只在局内做（局外切窗口是玩家自己的操作，别去抢）。
 */
function ensureGameForegroundAfterMap(reason, force = false) {
  if (!force && !inRaidNow()) return;
  const startedAt = Date.now();
  let tries = 0;
  const tick = async () => {
    tries += 1;
    let fg = null;
    try { fg = await gameForegroundNow(); } catch { fg = null; }
    if (fg === true) {
      appLog(`[大地图] ${reason}：已确认游戏在前台（第 ${tries} 次，耗时 ${Date.now() - startedAt}ms）`);
      return;
    }
    // 我们自己的窗口拿了前台：先松开，再抢（否则前台锁会把抢的请求挡回去）
    let ours = null;
    try { ours = BrowserWindow.getFocusedWindow(); } catch {}
    if (ours) { try { ours.blur(); } catch {} }
    try { await focusGameNow(); } catch {}
    if (tries >= 8) {
      // 2026-12-10 撤回旧版"交不回前台就销毁常驻窗口"：用户报"常驻设置被搞坏了"——
      // 开着常驻却不断被退化成非常驻、窗口重建，M 一按就新建（日志 window created）。
      // 常驻是用户显式设置，不能因为一次前台抖动就擅自关掉。抢不回来就停手，
      // 别再反复 focus/blur 折腾（那本身就会把 Shift 状态搅乱）。
      appLog(`[大地图] ${reason}：无法把前台交回游戏，停止重试（保留常驻窗口，不再销毁）`);
      return;
    }
    setTimeout(tick, 200);
  };
  setTimeout(tick, 120);
}

// **需要走系统热键（globalShortcut）的功能**（用户 2026-11-26）：
// 塔科夫用 Raw Input，uiohook 这种低级键盘钩子**在游戏里收不到按键** ——
// 实测：只有本软件窗口是焦点时才响应。所以这几个键走系统热键，能全局吞键；
// 代价是吞键，因此必须"按需占用、切出去还回去"。
//
// **2026-12-07 每个键的门控不一样（用户明确要求，别一刀切）**：
//   大地图 M     'game-locked' —— **游戏是前台 + 鼠标锁着（正在操作角色）**才占用。
//                                局外菜单/背包里鼠标是解锁的，这时 M 必须还是普通 M；
//                                切到浏览器更不用说，立刻还回去（用户 2026-12-07 复报：
//                                「设为 M 的时候还是完全绑架了 M」）。
//   自动截图 F4  'game'    —— 只在**游戏是前台窗口**时占用，切出去立刻还回去
//   小地图 F6    'focused' —— 游戏是前台、或本软件是焦点时占用
// 识物 F3：上游只走 uiohook（需鼠标未锁定）；Fork 在游戏前台时额外借系统热键
// 绕过 Raw Input，动作内部仍保留“鼠标未锁定才触发”的门控。
// 健身宏 F9 也不在这里：同样"只在游戏前台"，走 uiohook（不吞键）。
const SYSTEM_HOTKEY_GATE = {
  bigMapHotkey: 'game-locked',
  autoShotHotkey: 'game',
  miniHotkey: 'focused',
  ocrHotkey: 'game',
};
const SYSTEM_HOTKEY_NAMES = Object.keys(SYSTEM_HOTKEY_GATE);
const SYSTEM_HOTKEY_ACTIONS = {
  bigMapHotkey: () => toggleBigMap(true),
  autoShotHotkey: () => toggleAutoShot(),
  miniHotkey: () => toggleMiniVisible(),
  ocrHotkey: () => triggerOcrFromSystemHotkey(),
};
const systemHotkeyLive = new Map();   // name -> 当前是否已注册
const systemHotkeyLastFire = new Map();   // name -> 最近一次触发时间（两路都收到同一按键时只执行一次）
/**
 * 系统热键动作统一入口：globalShortcut 和 uiohook 可能同时看到同一次按键，
 * 250ms 内只执行第一次。这样不需要读取 Shift 状态来区分两条路。
 */
function fireSystemHotkeyOnce(name, action) {
  const now = Date.now();
  if (now - (systemHotkeyLastFire.get(name) || 0) < 250) return false;
  systemHotkeyLastFire.set(name, now);
  action();
  return true;
}
let systemHotkeyTimer = null;
let systemHotkeyBusy = false;
const systemHotkeyFailLogged = new Set();   // 注册失败只报一次，别每秒刷屏

/**
 * 按门控同步系统热键的占用状态（每 800ms 一轮）。
 *
 * 三条门控依据：
 *   'game-locked' —— **游戏在前台 且 鼠标被锁住**（正在操作角色）。大地图 M 用这条：
 *                    局外菜单里鼠标是解锁的，M 必须还能正常打字（用户 2026-12-07）。
 *   'locked'      —— 只看鼠标锁定（目前没有键用它，留着给以后）
 *   'focused'     —— 游戏是前台窗口，或本软件自己在前台
 *
 * @param {boolean} [force] 预留：换键后立刻同步（目前只影响日志，不节流）
 */
async function syncSystemHotkeysForLock(force) {   // eslint-disable-line no-unused-vars
  if (systemHotkeyBusy) return;
  systemHotkeyBusy = true;
  try {
    const active = (name) => HOTKEY_SLOTS[name] && HOTKEY_SLOTS[name].now;
    // 已经交给 uiohook 监听的键通常不需要 globalShortcut，也就不用每轮去查前台/鼠标锁。
    // OCR 是 Fork 的例外：塔科夫用 Raw Input，uiohook 在游戏里收不到 F3。默认单键
    // 仍由 uiohook 负责平时/窗口内触发，但游戏前台时额外借 globalShortcut 补收；
    // 用户自配 Ctrl+Alt+Q 等组合键已由 applyHotkey 永久注册（mode=global），不能在这里
    // 当成动态键注销。
    const needsGlobal = (name) => {
      const acc = active(name);
      if (!acc) return false;
      if (name === 'ocrHotkey') return HOTKEY_SLOTS.ocrHotkey.mode === 'hook';
      return !!(acc && !(uiohook && letterAccelParts(acc)));
    };
    const needLock = SYSTEM_HOTKEY_NAMES.some((n) => {
      const g = SYSTEM_HOTKEY_GATE[n];
      return (g === 'locked' || g === 'game-locked') && needsGlobal(n);
    });
    const needFocus = SYSTEM_HOTKEY_NAMES.some((n) => SYSTEM_HOTKEY_GATE[n] === 'focused' && needsGlobal(n));
    const needGame = SYSTEM_HOTKEY_NAMES.some((n) => {
      const g = SYSTEM_HOTKEY_GATE[n];
      return (g === 'game' || g === 'game-locked') && needsGlobal(n);
    });

    let locked = null;
    let fg = null;
    let ours = false;
    if (needFocus || needGame) {
      try { fg = await gameForegroundNow(); } catch { fg = null; }
    }
    // 鼠标锁定只在"游戏确实在前台"时才值得查：game-locked 在游戏不在前台时
    // 根本不会占用，先查锁定纯属多花一次助手往返（800ms 一轮，能省就省）。
    if (needLock && fg !== false) { try { locked = await mouseLockedNow(); } catch { locked = null; } }
    if (needFocus) {
      try { ours = !!BrowserWindow.getFocusedWindow(); } catch { ours = false; }
    }

    for (const name of SYSTEM_HOTKEY_NAMES) {
      const slot = HOTKEY_SLOTS[name];
      const accel = slot && slot.now;
      if (!accel) continue;
      // Fork：默认 F3 的 mode=hook，要进入下面的 game 门控，在塔科夫前台时由
      // globalShortcut 补收 Raw Input 收不到的按键；离开游戏立刻释放。
      // 组合键 / uiohook 不可用时的兜底已经由 applyHotkey 永久注册（mode=global），
      // 鼠标侧键也没有 system 路径；它们都不能再被台账当成动态键注销。
      if (name === 'ocrHotkey' && slot.mode !== 'hook') continue;
      const forkOcrSystem = name === 'ocrHotkey';
      // 2026-12-23 定稿：字母/数字/F 键（含 Shift+普通键）一律走 uiohook 监听，
      // 不再用 globalShortcut 注册；这里跳过，避免系统层吞键。
      if (!forkOcrSystem && uiohook && letterAccelParts(accel)) {
        if (systemHotkeyLive.get(name)) {
          try { globalShortcut.unregister(accel); } catch {}
          systemHotkeyLive.delete(name);
        }
        continue;
      }
      const gate = SYSTEM_HOTKEY_GATE[name];

      let want;
      if (gate === 'locked') {
        // 拿不到锁定状态（助手没起来 / 超时）就保持现状 —— 别因为查不到就把热键关了，
        // 那会让用户觉得"按了没反应"，比偶尔多占用一次键严重得多。
        if (locked !== true && locked !== false) continue;
        want = locked === true;
      } else if (gate === 'game-locked') {
        // 游戏不在前台：**直接放行**，这一步不依赖鼠标状态（用户 2026-12-07）
        if (fg === false) want = false;
        // 前台查不到：保持现状，别乱抢键
        else if (fg !== true) continue;
        // 游戏在前台，但鼠标没锁（局外菜单 / 背包 / 打字框）：还回去
        else if (locked === false) want = false;
        else if (locked === true) want = true;
        else continue;   // 锁定状态查不到：保持现状
      } else if (gate === 'game') {
        // 只看"游戏是不是前台窗口"（用户 2026-12-07）：切到浏览器/聊天框立刻还键。
        if (fg !== true && fg !== false) continue;
        want = fg === true;
      } else {
        // 'focused'：前台查不到时至少还能靠"本软件是否有焦点"判断；
        // 两个都查不到就保持现状。
        if (fg !== true && fg !== false && !ours) continue;
        want = fg === true || ours;
      }
      if ((systemHotkeyLive.get(name) || false) === want) continue;

      // 2026-12-23 定稿：系统热键按用户配置的组合原样注册（不再拼接 Shift+变体，也不再剥 Shift）。
      // F1~F12 的 Shift 已在 applyHotkey 归一化时剥掉；字母/数字的 Shift 语义由
      // handleLetterHotkey 按本次按键事件判断。触发后不再补发任何修饰键释放。
      const combos = [accel];
      try {
        if (want) {
          const action = SYSTEM_HOTKEY_ACTIONS[name];
          let ok = false;
          for (const acc of combos) {
            let one = false;
            try { one = globalShortcut.register(acc, () => fireSystemHotkeyOnce(name, action)); } catch {}
            if (one) ok = true;
          }
          if (!ok) {
            // 只在第一次失败时报，之后保持沉默（每秒一条"被占用"会把日志刷烂；
            // 之前那条其实是被我们自己占的，纯误报）
            if (!systemHotkeyFailLogged.has(name)) {
              appLog(`[热键] ${name} ${accel} 占用失败：可能被其他程序占用（状态变化后会自动重试）`);
              systemHotkeyFailLogged.add(name);
            }
            continue;
          }
          systemHotkeyFailLogged.delete(name);
        } else {
          for (const acc of combos) { try { globalShortcut.unregister(acc); } catch {} }
        }
        systemHotkeyLive.set(name, want);
        const why = gate === 'game-locked' ? '游戏在前台且正在操作角色'
          : gate === 'locked' ? '操作角色'
            : gate === 'game' ? '游戏在前台' : '游戏/本软件在前台';
              } catch (e) {
        appLog(`[热键] ${name} ${accel} 注册或注销失败：${(e && e.message) || e}`);
      }
    }
  } finally {
    systemHotkeyBusy = false;
  }
}

async function toggleBigMap(fromHotkey, opts = {}) {
  // 「启用大地图」总开关（用户 2026-12-21，默认开）：关掉后快捷键和顶栏按钮都不开图；
  // 已经开着的话按一次就收掉，免得设置关了还留一个全屏窗口。
  if (settings && settings.bigmapEnabled === false) {
    if (bigmapAlive()) dismissBigMap('总开关已关闭');
    appLog('[大地图] 已关闭，忽略开图');
    return false;
  }
  // 开图聚焦策略（2026-12-23 根治）：程序**永不**把前台从游戏切到地图。
  // 只用 showInactive 显示、也不事后补发任何修饰键 keyup；焦点一直留在游戏，
  // 玩家按键的 down/up 都在游戏内完成（Shift 卡死的源头被移除）。
  // **已经开着 -> 先关，不管焦点在哪**（用户 2026-11-23）。
  // 顺序很重要：大地图有焦点时游戏必然不是前台，如果先做前台判断，
  // 这里会直接 return，变成"在窗口里按 F7 关不掉"。
  if (bigmapAlive()) {
    // 窗口存在但**看不见**（隐藏 / 被挤到屏幕外 / 被系统吞掉层级）时，
    // 用户按快捷键的本意是"给我打开"，不是"关掉这个我看不见的东西"
    // （用户 2026-11-26：日志显示 M 触发了，但屏幕上看不到地图 —— 其实是窗口早就在那儿了）。
    let visible = false, onScreen = false;
    try {
      visible = bigmapWin.isVisible();
      const b = bigmapWin.getBounds();
      const cx = b.x + b.width / 2, cy = b.y + b.height / 2;
      onScreen = screen.getAllDisplays().some((d) => {
        const a = d.workArea;
        return cx >= a.x && cx <= a.x + a.width && cy >= a.y && cy <= a.y + a.height;
      });
    } catch {}
    if (!visible || !onScreen) {
      appLog(`[大地图] 窗口不可见或跑到屏幕外（可见：${visible ? '是' : '否'}，在屏幕内：${onScreen ? '是' : '否'}），重新显示`);
      // 常驻模式「藏起来再按 M 重新显示」以前跳过了前台检查 —— 焦点在浏览器/桌面按 M
      // 也会把地图亮出来（用户 2026-12-10）。这里补上，和"新建窗口"走同一个判断。
      if (!(await bigmapOpenAllowed(fromHotkey, opts))) return false;
      try {
        const wa = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).bounds;
        bigmapWin.setBounds({ x: wa.x, y: wa.y, width: wa.width, height: wa.height });
        armBigmapShowClock();
        // 2026-12-23 根治：只用 showInactive 显示，永不自动聚焦。
        // 大地图窗口永远不可聚焦（焦点只留在游戏/主窗口）。
        try { bigmapWin.setFocusable(false); } catch {}
        bigmapWin.showInactive();
        // 置顶必须在 showInactive 之后钉（2026-12-23：第二次打开拖不动地图）。
        // 隐藏时先 setAlwaysOnTop(false) 会把窗口的置顶状态弄丢：再显示时窗口看得见，
        // 但鼠标事件落到下面的游戏窗口上（拖动/点击都没反应）。显示后补置顶 + moveTop。
        try { bigmapWin.setAlwaysOnTop(true, 'screen-saver'); bigmapWin.moveTop(); } catch {}
        armBigmapCloseKeys();
        unlockMouseForBigMap('重新显示');
        // 常驻模式藏起来时开了节流，露出来就得关回去（否则动画/滚动会掉帧）
        try { bigmapWin.webContents.setBackgroundThrottling(false); } catch {}
        // **监视必须重启**：dismissBigMap 收起时会 stopBigmapFocusWatch，
        // 不在这里重新开，常驻模式第二次打开之后就再也"回游戏自动收起"了。
        startBigmapFocusWatch();
        stopBigmapIdleTimer();   // 又打开了：空闲计时清零
        bigmapOpenedByHotkey = !!fromHotkey;   // 关掉时据此决定要不要把焦点还给游戏
        broadcast({ bigmapOpen: true });
        return true;
      } catch (e) { appLog('[大地图] 重新显示失败：' + ((e && e.message) || e)); }
    }
    const openedByHotkey = bigmapOpenedByHotkey;
    bigmapOpenedByHotkey = false;
    dismissBigMap('再按一次', { restoreFocus: openedByHotkey });
    return false;
  }

  // 只有"要打开"的时候才要求游戏是前台（用户 2026-11-23）。
  // 用的是自动截图同款助手（user32 GetForegroundWindow + 进程名比对），不是猜的。
  //
  // **字母热键例外**（用户 2026-11-26：日志显示 M 触发了、地图却没开）：
  // 走字母热键那条路时，handleLetterHotkey 已经确认过"鼠标锁进游戏"了 ——
  // 鼠标被游戏锁住就说明游戏在前台且正在操作人物，这里再查一次前台纯属重复，
  // 而 gameForegroundNow() 靠进程名比对（反作弊/子进程/大小写都可能让它误判），
  // 误判一次地图就打不开。所以字母热键传 mouseLockedTrusted，直接跳过这道判断。
  if (!(await bigmapOpenAllowed(fromHotkey, opts))) return false;

  // 2026-12-01 移除「仅在操作人物时打开大地图」开关（用户：「这个设置去掉，不生效」）。
  // 无边框/窗口模式下游戏一直 clip 光标，"鼠标锁住"几乎恒为真，这个门控既拦不住误触，
  // 又会在 helper 超时错位时把 F7 一起拦掉。现在快捷键任何时候都能开地图；
  // 顶栏按钮本来就不受此限。mouseLockedForHotkey 仍留给识物的"没锁才响应"用。

  // 新建窗口那条路：createBigMapWindow() 里已经把 show / 焦点 / 监视 / 空闲计时都办好
  createBigMapWindow();
  bigmapOpenedByHotkey = !!fromHotkey;   // 关掉时据此决定要不要把焦点还给游戏
  broadcast({ bigmapOpen: true });
  return true;
}

function createMiniWindow(reason = 'startup') {
  // 总开关关着就别建窗（启动 / 顶栏 / 自动开图 / 设置页都可能走到这里）
  if (settings && settings.miniRadar === false) { miniLog('小地图功能已关闭，不创建窗口'); return null; }
  if (miniWin && !miniWin.isDestroyed()) {
    miniHidden = false;
    // showInactive：雷达是"贴边挂着看"的窗口，任何时候都不该把游戏/其他程序的焦点抢走
    // （抢焦点 = 输入法跟着切到这个窗口的语言，见看门狗那处注释）
    if (!miniWin.isVisible()) miniWin.showInactive();
    miniWin.setAlwaysOnTop(true, 'screen-saver');
    miniWin.moveTop();
    try { miniWin.webContents.invalidate(); } catch {}
    applyMiniClickThrough();
    miniLog(`复用已有窗口（${miniWhyCn(reason)}，当前${miniWin.isVisible() ? '可见' : '隐藏'}）`);
    broadcastMiniStatus();
    return miniWin;
  }
  const size = miniSize();
  // 走到这里说明调用方的意图是"让小地图出现在屏幕上"：先把"用户主动隐藏"的意图清掉，
  // 否则下面 revealMini() 会因为 miniHidden=true 而拒绝显示（顶栏开关点了没反应）。
  miniHidden = false;
  const saved = settings.miniPos && Number.isFinite(settings.miniPos.x) && Number.isFinite(settings.miniPos.y)
    ? settings.miniPos : null;
  // 指定了显示器（多显示器用户）就固定放那个屏：优先用它自己的工作区算默认位置
  let targetDisplay = null;
  try {
    if (settings.miniDisplayId != null) {
      targetDisplay = screen.getAllDisplays().find((d) => String(d.id) === String(settings.miniDisplayId)) || null;
    }
  } catch {}
  const pos = targetDisplay
    ? defaultPos(size, targetDisplay.workArea)
    : (saved ? clampToWorkArea(saved.x, saved.y, size, miniWorkArea(saved)) : defaultPos(size, miniWorkArea(null)));
  // 透明窗口在**软件渲染**下合成不可靠：轻则层级被吞，重则表面变空白 ——
  // 表现为"小地图突然消失、又自己出现"（用户 A消失 2026-11-27，日志里看门狗三条
  // 路径一条都没触发，说明窗口一直 isVisible，只是画不出来）。
  // 降级条件统一走 shouldUseOpaqueWindows()：软件合成 **或** 沙箱已关（2026-11-30 修）。
  // 原来只判软件合成，于是"只关沙箱、GPU 还正常"的兼容模式用户永远拿到透明窗口 ——
  // 而关沙箱后透明窗口在部分机器上根本不渲染（见文件上方那段注释）。
  const miniOpaque = shouldUseOpaqueWindows(true);
  miniOpaqueMode = miniOpaque;
  miniWin = new BrowserWindow({
    width: size, height: size,
    x: pos.x, y: pos.y,
    frame: false, transparent: !miniOpaque, resizable: false, movable: true,
    // **关掉 Windows 11 的窗口圆角**（用户 2026-11-30：第一次打开小地图，圆形雷达外面
    // 套着一个圆角矩形边框）。transparent 窗口在 Win11 上默认仍会被 DWM 加 8px 圆角，
    // 圆角外的像素变成"深色方块"，看着就是一个突兀的圆角框。
    roundedCorners: false,
    skipTaskbar: true, alwaysOnTop: true, hasShadow: false,
    // 不可获得键盘焦点：Tab/空格/回车绝不会落到小地图的四个按钮上
    // （原来在小地图上按 Tab 会在按钮间循环，空格一按就把开关切了）
    focusable: false,
    backgroundColor: miniOpaque ? '#0b0e13' : '#00000000',
    // 和 OCR 两个浮窗同一条规矩（见 CHANGELOG 2.4.x「第一次按 OCR 快捷键会把任务栏顶出来」）：
    // 懒创建的窗口一律 show:false，显示只走 showInactive()。默认的 show:true 会在
    // 建窗那一瞬间把窗口亮出来并抢一次焦点 —— 玩家看到的就是"进局时游戏突然掉焦、
    // 回来输入法变成中文"。
    show: false,
    // **小地图永远不许被节流**（用户 2026-12-11：「打开大地图之后，再截屏更新坐标，
    // 小地图就不刷新了，重新打开小地图才好」）。
    // 大地图是整屏置顶窗口，一打开小地图就被完全遮住 —— Chromium 判定它"不可见"，
    // 合成器不再出帧。此时坐标早就通过 state 更新进 DOM 了，屏幕上却还是那张旧图，
    // 直到窗口被重建/重新显示才 invalidate() 一次（`createMiniWindow` 复用分支里那句）。
    // 大地图自己建窗时就是 backgroundThrottling:false（见 createBigmapWindow），
    // 小地图作为常驻 HUD 更没有理由省这点 CPU。
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });
  miniWin.setIgnoreMouseEvents(false);
  miniIgnoreMouse = false;
  try { miniWin.setFocusable(false); } catch {}
  // 不透明窗口 + 圆形雷达：把窗口裁成圆形（含两个按钮区），圆外不再露方块背景。
  // 透明窗口本来就靠 CSS 圆形 + 透明背景，不需要裁。
  const mb = miniWin.getBounds();
  miniLog(`创建窗口（${miniWhyCn(reason)}）：位置 ${mb.x},${mb.y}，大小 ${mb.width}×${mb.height}`);
  safeLoad(miniWin, 'app://renderer/minimap.html', '小地图');
  // 不透明 + 圆形：建窗后立刻裁成圆（尺寸此时已定；后面每次 resize 都会重算）
  applyMiniWindowShape(miniWin);
  // 重载后同样要补一次完整配置（理由见 broadcast / mainWin 的同名处理）
  miniWin.webContents.on('did-finish-load', () => configSentTo.delete(miniWin.webContents));
  try { miniWin.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true }); } catch {}

  // selfWin：窗口销毁重建（配置开关小地图、换屏等）时，旧窗口的 closed 回调可能在新窗口
  // 建好之后才到。不校验就会把 miniWin 清成 null —— 新窗口变成"没人管的孤儿"，看门狗也找不到它。
  const selfWin = miniWin;
  miniWin.on('closed', () => {
    if (miniWin !== selfWin) { miniLog('窗口已关闭（已被新窗口替换，忽略）'); return; }
    miniLog('窗口已关闭'); stopMiniDrag('closed'); stopMiniPan('closed'); stopMiniUnlockWatch(); miniWin = null; miniHidden = false; broadcastMiniStatus();
  });
  miniWin.on('hide', () => { miniHidden = true; stopMiniDrag('hide'); stopMiniPan('hide'); miniLog('窗口已隐藏'); broadcastMiniStatus(); });
  miniWin.on('show', () => { miniHidden = false; miniLog('窗口已显示'); miniReassert(); });
  miniWin.on('minimize', () => { miniLog('窗口被最小化，已恢复'); try { miniWin.restore(); } catch {} });
  miniWin.on('moved', () => {
    // 非拖动路径（系统/其他代码）移动后也记住位置
    if (!miniDrag && miniAlive()) {
      const b = miniWin.getBounds();
      settings.miniPos = { x: b.x, y: b.y };
    }
  });
  miniWin.on('focus', () => {
    // 透明无边框窗口在 Windows 上被点击/激活后可能不重绘（表现为"窗口突然没了"）
    // [焦点] tag 和主窗口那两行一致，排查"输入法为什么跳了"时一条 grep 就能串起来
    miniLog('小地图获得焦点，重绘并重新置顶');
    try { miniWin.webContents.invalidate(); } catch {}
    miniReassert();
  });
  miniWin.on('blur', () => { miniLog('小地图失去焦点'); stopMiniDrag('blur'); miniReassert(); });
  miniWin.on('unresponsive', () => { miniLog('小地图无响应'); stopMiniDrag('unresponsive'); stopMiniPan('unresponsive'); });
  miniWin.on('responsive', () => miniLog('小地图恢复响应'));
  /**
   * 把建好但还没亮出来的小地图显示出来（show:false 建窗，所以必须有人来"亮"它）。
   * 用 showInactive：雷达是挂着看的，任何时候都不抢焦点。
   * 已经显示 / 用户刚把它关掉（miniVisible=false 或 miniHidden）就什么都不做 ——
   * 否则"点了关闭小地图又自己冒出来"会重演。
   */
  const revealMini = () => {
    if (!miniWin || miniWin.isDestroyed()) return;
    if (!settings || !settings.miniVisible) return;
    if (miniHidden || miniWin.isVisible()) return;
    miniWin.showInactive();
    // 透明窗口从"隐藏"状态第一次亮出来容易是一帧空白（Windows 合成器那层还没内容），
    // 亮完立刻 invalidate 逼它重画一次。
    try { miniWin.webContents.invalidate(); } catch {}
    miniReassert();
    broadcastMiniStatus();
  };
  // ready-to-show 在透明窗口上不保证来（Electron 文档明说），所以 did-finish-load 再兜一次
  miniWin.once('ready-to-show', () => { miniLog('窗口就绪，显示小地图'); revealMini(); });
  miniWin.webContents.on('did-finish-load', () => {
    miniLog('页面加载完成');
    try { miniWin.webContents.invalidate(); } catch {}
    applyMiniClickThrough();
    revealMini(); // 兜底：ready-to-show 没来也照样亮出来
    miniReassert();
  });
  miniWin.webContents.on('did-fail-load', (_e, code, desc, url) => {
    miniLog(`页面加载失败（${code} ${desc}），准备重新加载`);
    stopMiniDrag('did-fail-load');
    stopMiniPan('did-fail-load');
    setTimeout(() => { if (miniAlive()) miniWin.webContents.reload(); }, 800);
  });
  miniWin.webContents.on('render-process-gone', (_e, details) => {
    miniLog('小地图渲染进程结束：' + ((details && details.reason) || '未知原因'));
    stopMiniDrag('render-gone');
    stopMiniPan('render-gone');
    setTimeout(() => { if (miniAlive()) { miniLog('崩溃后重新加载'); miniWin.webContents.reload(); } }, 500);
  });
  broadcastMiniStatus();
  return miniWin;
}

// ---------------------------------------------------------------------------
// IPC
// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// 资料库窗口（物品/价格/弹药/藏身处/制作/交换/倒卖/BOSS/钥匙/收集）
// ---------------------------------------------------------------------------
// 独立窗口而不是主窗口的一个页签：资料库是"查表"，和地图抢屏幕没有意义，
// 而且它要加载十来兆 JSON，塞进地图窗口会让首屏变慢。
let libraryWin = null;
function openLibrary(opts) {
  const o = opts || {};
  const goto = (o.tab || o.id || o.q) ? o : null;
  if (libraryWin && !libraryWin.isDestroyed()) {
    if (libraryWin.isMinimized()) libraryWin.restore();
    libraryWin.show();
    if (!VERIFY_QUIET) libraryWin.focus();
    if (goto) libraryWin.webContents.send('library:goto', goto);
    return libraryWin;
  }
  libraryWin = new BrowserWindow({
    width: 1240, height: 840, minWidth: 940, minHeight: 600,
    backgroundColor: '#0b0e13',
    title: '塔科夫资料库',
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false },
  });
  safeLoad(libraryWin, 'app://renderer/library.html', '资料库');
  libraryWin.on('closed', () => { libraryWin = null; });
  libraryWin.webContents.once('did-finish-load', () => { if (goto) libraryWin.webContents.send('library:goto', goto); });
  return libraryWin;
}

// ---------------------------------------------------------------------------
// OCR 查价浮窗（透明置顶，显示在截取区域下方）
// ---------------------------------------------------------------------------

const OCR_BOX_PAD = 2; // 虚线框外扩 2px（DIP），虚线贴在截取区域外沿

/**
 * 只建窗、不显示。
 *
 * Windows 上"新建一个透明置顶窗口"那一下会抢一次激活 —— 全屏游戏里的表现就是
 * 任务栏弹出来、塔科夫掉焦点。所以建窗必须 show:false，显示统一走 showInactive()；
 * 启动时再预热一次（prewarmOcrOverlays），让第一次按快捷键跟后面几次走同一条路径。
 */
function ensureOcrBoxWin() {
  if (ocrBoxWin && !ocrBoxWin.isDestroyed()) return ocrBoxWin;
  const pad = OCR_BOX_PAD;
  // 不透明模式下这个窗口必须**用 setShape 裁成几条细带**，否则一个实心方块会直接
  // 盖在物品名上 —— 那比"看不见"更糟。见 shapeOcrBoxFrame()。
  const boxOpaque = shouldUseOpaqueWindows(true);
  ocrBoxWin = new BrowserWindow({
    // 尺寸只是建窗初值：窗口是复用的，真正显示前一定会 setBounds（按当前屏 DIP 算）。
    // OCR_W 现在是物理像素，不能再直接当 DIP 窗口宽度用，这里给个够用的保守值。
    width: 320 + pad * 2, height: 60 + pad * 2,
    x: -10000, y: -10000,        // 预热位置（屏幕外）；真正显示前一定会 setBounds
    show: false,                 // 关键：建窗 ≠ 显示，否则任务栏会被顶出来
    frame: false, transparent: !boxOpaque, resizable: false, movable: false,
    skipTaskbar: true, alwaysOnTop: true, hasShadow: false, focusable: false,
    backgroundColor: boxOpaque ? '#0b0e13' : '#00000000',
    // 虚线框在最小化时也会出现；它是无脚本的数据页，但同样不能吃后台节流。
    webPreferences: { contextIsolation: true, nodeIntegration: false, backgroundThrottling: false },
  });
  ocrBoxWin.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(
    `<!DOCTYPE html><html><head><meta charset="utf-8"><style>
      html,body { margin:0; padding:0; background:transparent; overflow:hidden; user-select:none; }
      /* 画成「C」形：左边一整条竖虚线 + 上下各 5px 的横线短头，右边不画。
         整圈虚线会横穿物品名（上下两条线正好压在字上），读字更费劲；
         C 形只标"从这儿开始认、认到哪儿结束"，字面干干净净。
         尺寸用 left/top/right/bottom 撑满窗口（不写死 width/height）：
         这个窗口是复用的，只有 setBounds 会变，写死的话框宽会停在第一次的尺寸。 */
      .box { position:absolute; left:${pad}px; top:${pad}px; right:${pad}px; bottom:${pad}px;
        border-left:2px dashed rgba(255,200,60,0.9); box-sizing:border-box; }
      .cap { position:absolute; left:0; width:5px; height:0;
        border-top:2px dashed rgba(255,200,60,0.9); }
      .cap.t { top:0; }
      .cap.b { bottom:0; }
      /* 不透明窗口（软件合成 / 兼容模式）：虚线画不出来也看不清，改成实线加粗，
         配合主进程的 setShape 把窗口裁成这几条带子（见 shapeOcrBoxFrame）。 */
      body.opaque { background:#0b0e13; }
      body.opaque .box { border-left:3px solid rgba(255,200,60,0.95); }
      body.opaque .cap { width:6px; border-top:3px solid rgba(255,200,60,0.95); }
    </style></head><body class="${boxOpaque ? 'opaque' : ''}"><div class="box"><i class="cap t"></i><i class="cap b"></i></div></body></html>`
  ));
  ocrBoxWin.setIgnoreMouseEvents(true, { forward: true });
  try { ocrBoxWin.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true }); } catch {}
  ocrBoxWin.on('closed', () => { ocrBoxWin = null; });
  return ocrBoxWin;
}

/**
 * 不透明模式下把虚线框窗口裁成"C"形的三条细带。
 *
 * 为什么需要：窗口不能透明时，整块 360x40 的实心矩形会盖住物品名（比看不见更糟）。
 * setShape 走 SetWindowRgn，窗口只保留这几条带子，其余像素不存在 —— 既不用透明，
 * 也不会挡住游戏。透明模式下什么都不做（CSS 的虚线自己就够）。
 *
 * 返回 false = 裁不出来（老系统/API 失败）。调用方必须**放弃显示**，绝不退化成实心方块。
 */
function shapeOcrBoxFrame(win) {
  if (!shouldUseOpaqueWindows()) return true;
  try {
    const b = win.getBounds();
    const pad = OCR_BOX_PAD;
    const t = 3;      // 线宽，和 CSS 里的 3px 对齐
    const capW = 6;
    const innerH = Math.max(t, b.height - pad * 2);
    win.setShape([
      { x: pad, y: pad, width: t, height: innerH },
      { x: pad, y: pad, width: capW, height: t },
      { x: pad, y: b.height - pad - t, width: capW, height: t },
    ]);
    return true;
  } catch (e) {
    appLog('[查价] 设置窗口形状失败，跳过显示（避免实心方块盖住物品名）：' + ((e && e.message) || e));
    return false;
  }
}

/**
 * 物理像素矩形 → DIP 矩形（Electron 窗口/鼠标坐标用的都是 DIP）。
 *
 * 为什么不用 `x / scaleFactor`：多显示器可以各自不同的缩放（主屏 150% + 副屏 100%），
 * 这种情况下 DIP 虚拟桌面坐标不是"物理坐标 ÷ 单一比例"，手除会错位。Electron 的
 * screenToDipPoint() 是按每块屏自己的缩放算的，混合 DPI 也准。
 */
function physRectToDip(x, y, w, h) {
  let p1, p2;
  try {
    p1 = screen.screenToDipPoint({ x, y });
    p2 = screen.screenToDipPoint({ x: x + w, y: y + h });
  } catch {
    // 极老的 Electron 没有这个 API：退回单一比例换算（单屏场景足够）
    const sf = (screen.getDisplayNearestPoint({ x, y }) || {}).scaleFactor || 1;
    p1 = { x: x / sf, y: y / sf };
    p2 = { x: (x + w) / sf, y: (y + h) / sf };
  }
  return {
    x: Math.round(p1.x), y: Math.round(p1.y),
    width: Math.max(1, Math.round(p2.x - p1.x)),
    height: Math.max(1, Math.round(p2.y - p1.y)),
  };
}

/** 显示 OCR 检测范围的虚线框（透明置顶、点击穿透，画在检测区域外沿） */
function showOcrBox(bounds) {
  // bounds 为 DIP 坐标 {x, y, width, height}，即实际截取区域
  const pad = OCR_BOX_PAD;
  cancelOverlayIdle();
  const win = ensureOcrBoxWin();
  win.setBounds({
    // 往左偏 2px（用户 2026-11-07 要求：框贴实物时视觉上偏右，左移 2px 对齐）
    x: bounds.x - pad - 2, y: bounds.y - pad,
    width: bounds.width + pad * 2, height: bounds.height + pad * 2,
  });
  // 尺寸变了必须重新裁一次（setShape 是按当时的窗口区域算的）
  if (!shapeOcrBoxFrame(win)) {
    try { win.hide(); } catch {}
    return;
  }
  win.showInactive();
  win.setAlwaysOnTop(true, 'screen-saver');
  win.moveTop();
  // 识别过程中就要能"按任意键 / 点一下"把框收掉：这时候浮窗还没出来，
  // 不在这里开钩子的话，识别那 1~2 秒里按键是收不掉框的。
  setInputHook('ocr', true);
}

/** 隐藏 OCR 虚线框 */
function hideOcrBox() {
  if (ocrBoxWin && !ocrBoxWin.isDestroyed()) {
    try { ocrBoxWin.hide(); } catch {}
    // 单独隐藏虚线框（不经过 hideOcrPriceWin）时也要能被回收
    scheduleOverlayIdle();
  }
}

/** 浮窗高度按内容估算：多出来的透明区域会挡住游戏点击，所以不能一律按最大高度开 */
/**
 * 浮窗高度的**估算**（只用于第一帧；真正的尺寸由渲染层量完回报，见 ocr:resize）。
 *
 * 踩过的坑：估小了 8~20px，卡片底部（连同 8px 圆角）就被窗口裁掉 ——
 * 用户看到的就是"下面被截了、没有圆角"。所以这里的常数按 CSS 实际盒模型算，
 * 宁可多给几像素（透明窗口多出来的部分是看不见的），也绝不能少。
 *   卡片 = margin 6 + padding 10 + 标题行 26 + 标题下间距 8 + 各行 + padding 10 + margin 6
 */
function ocrPriceHeight(payload) {
  // 提示型浮窗（比如"任务识别中，查价不可用"）只有一行字，给固定高度
  if (payload && payload.notice) return 120;
  const m = (payload && payload.match) || {};
  // 认到物品就一定有「跳蚤价」那一行（没成交价时写「无」，行照样占位）。
  // 认不到物品时只有一行「未匹配到物品」。
  const matched = !!(payload && payload.name);
  // 84 = 卡片外边距/内边距 + 顶部「右键关闭」提示（12 + 4 - 2）+ 标题行（26px 的「搜」按钮撑起来的）
  let h = 84;
  if (matched) h += 24;          // 跳蚤价那一行字号 15px，比普通行高（写「无」时也是这一行）
  else h += 20;                  // 提示行
  const picks = (!matched && payload && Array.isArray(payload.candidates)) ? payload.candidates.length : 0;
  if (picks) h += picks * 32;    // 每个候选一行（实际高度仍由渲染层量完回报）
  if (m.sell && m.sell.length) h += 22;
  if (m.avg24 != null) h += 21;
  if (m.buy && m.buy.length) h += 22;
  const nd = (payload && payload.needs) || {};
  const rows = (nd.rows || []).length;
  // .needs 块：margin-top 6 + padding-top 6；每条 .need 是 line-height 18 + 上下 padding 1+1
  if (rows) h += 12 + rows * 20;
  // **上限跟着工作区走，不再写死 560**（用户 2026-12-07：「直接全部显示」）：
  // 需求全部列出后单件物品能有 25 条以上，560 会把后半截连圆角一起裁掉。
  // 内容真比屏幕高时只能贴满工作区（浮窗不滚动），至少不会画出屏幕外。
  const maxH = (ocrAnchor && ocrAnchor.workArea && ocrAnchor.workArea.height)
    ? Math.max(120, ocrAnchor.workArea.height - 24)
    : 900;
  // 底部计数面板：展开约 62px（两行 + 边框），收起约 24px。
  // 浮窗加载后会用真实高度回报（ocrResize）修正，这里给个不闪的初值。
  if (nd.collect && (nd.collect.need || nd.collect.firNeed || nd.collect.have || nd.collect.firHave)) h += 62;
  return Math.max(120, Math.min(maxH, Math.round(h)));
}

/**
 * 查价浮窗的尺寸必须跟着**软件缩放**走（用户 2026-12-07：110~150% 缩放时内容被裁，
 * 100% 正常）。根因：Electron 的 zoomFactor 是按 origin 记的，浮窗和主窗口同属
 * `app://renderer`，主窗口 setZoomFactor(uiScale) 之后浮窗也一起缩放了；
 * 而 `setSize` 要的是 DIP，渲染层报的是 CSS px，两者差一个缩放系数 z：
 *   DIP = CSS px × z
 * 不乘这个 z，窗口就会矮一截，正好切在「收购价」那行。
 * 宽度同理：窗口宽度也要 ×z，CSS 宽度才还是 360，排版和 100% 时一致。
 */
const OCR_POPUP_W = 360;
function ocrPopupZoom() {
  let z = 0;
  try { if (ocrPriceWin && !ocrPriceWin.isDestroyed()) z = ocrPriceWin.webContents.getZoomFactor(); } catch {}
  if (!(z > 0)) z = Number(settings && settings.uiScale) || 1;
  return Math.max(1, Math.min(3, z));
}
/** 估算尺寸（DIP）：估算公式按 100% 写，乘上缩放系数才是窗口该有的 DIP */
function ocrPopupSize(payload) {
  const z = ocrPopupZoom();
  return { w: Math.round(OCR_POPUP_W * z), h: Math.round(ocrPriceHeight(payload) * z) };
}

function showOcrPriceWin(payload) {
  cancelOverlayIdle();
  // 记住"最新一份内容"：窗口刚建、还没 did-finish-load 时 send 是会被丢掉的，
  // 加载完要把**最后**那一份补发过去。不记的话，先弹的"正在加载"提示会在
  // 加载完成时把已经算好的查价结果盖回去（加载慢的机器上真会遇到）。
  ocrPricePayload = payload;
  const size0 = ocrPopupSize(payload);
  if (ocrPriceWin && !ocrPriceWin.isDestroyed()) {
    try { ocrPriceWin.setSize(size0.w, size0.h); } catch {}
    ocrPriceWin.webContents.send('ocr:result', payload);
    return ocrPriceWin;
  }
  // 软件渲染下透明窗口的合成路径可能失效 —— 浮窗会变成"什么都看不见"（用户 2026-11-25
  // 报「只弹框不弹信息窗」，他跑 2.6.5，代码和正常用户一样，只可能是环境差异）。
  // 检测到软件渲染 / 沙箱已关就改用不透明窗口：圆角外是纯色方块（丑一点），但至少内容能看到。
  // 判定统一走 shouldUseOpaqueWindows()，别再各处自己算一遍（2026-11-30 修）。
  const popupTransparent = !shouldUseOpaqueWindows(true);
  appLog(`[查价] 创建查价浮窗（透明：${popupTransparent ? '是' : '否'}）`);
  ocrPriceWin = new BrowserWindow({
    width: size0.w, height: size0.h,
    show: false,                 // 建窗 ≠ 显示：否则第一次查价会把任务栏顶出来、游戏掉焦点
    frame: false, transparent: popupTransparent, resizable: false, movable: false,
    skipTaskbar: true, alwaysOnTop: true, hasShadow: false, focusable: true,
    backgroundColor: popupTransparent ? '#00000000' : '#0b0e13',
    // F3 的结果页是另一条渲染进程。主窗口最小化时若开启默认节流，
    // showInactive 后内容可能停在空白/旧内容，直到主窗口重新激活。
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, backgroundThrottling: false },
  });
  safeLoad(ocrPriceWin, 'app://renderer/ocr-price.html', '查价浮窗');
  try { ocrPriceWin.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true }); } catch {}
  // 浮窗诊断（用户 2026-11-25「查价只弹框不弹信息窗，什么提示都没有」）：
  // 窗口是 transparent 的，页面一旦加载失败或脚本报错，用户看到的就是"什么都没有"，
  // 而 app.log 也一片干净。这两条监听把原因留痕。
  ocrPriceWin.webContents.on('did-fail-load', (_e, code, desc, url) => {
    appLog(`[查价] 浮窗加载失败（${code} ${desc}）：${url}`);
  });
  ocrPriceWin.webContents.on('console-message', (event, level, message) => {
    const lvl = typeof level === 'object' ? level.level : level;
    if (lvl === 3 || lvl === 'error') appLog('[查价] 浮窗页面报错：' + message);
  });
  ocrPriceWin.webContents.once('did-finish-load', () => {
    appLog('[查价] 查价浮窗加载完成');
    // 闲置销毁可能在加载完成前就把它干掉了（极端情况），别对着死窗口 send
    if (!ocrPriceWin || ocrPriceWin.isDestroyed()) return;
    // 补发"最新"那一份（不一定是建窗时传进来的那份，见上面的 ocrPricePayload）
    if (ocrPricePayload) ocrPriceWin.webContents.send('ocr:result', ocrPricePayload);
  });
  ocrPriceWin.on('closed', () => { ocrPriceWin = null; ocrPricePayload = null; });
  return ocrPriceWin;
}

function ocrPriceHtml() {
  return `<!DOCTYPE html><html><head><meta charset="utf-8">  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    html,body { background: transparent; overflow: hidden; font-family: "Microsoft YaHei","Segoe UI",sans-serif; user-select: none; }
    .card { margin: 6px; padding: 10px 12px; border-radius: 8px; background: rgba(11,14,19,0.92); border: 1px solid rgba(255,255,255,0.10); color: #e6e9ef; box-shadow: 0 4px 18px rgba(0,0,0,0.5); }
    .head { display: flex; align-items: center; gap: 8px; margin-bottom: 8px; }
    /* 顶部淡淡的关闭提示（用户 2026-12-17）：浮窗没有关闭按钮，在窗口上方空白处写「右键关闭」 */
    .close-hint { margin: -2px 0 4px; text-align: center; font-size: 10px; line-height: 12px; letter-spacing: 1px; color: rgba(154,163,178,0.45); }
    /* 计数面板：浮窗下方独立一块，占满宽度；顶边中间的箭头一键展开/收起。
       用户 2026-12-15 给的手绘图就是这个布局 —— 放右侧会把价格区挤烂。 */
    /* 有计数面板时主卡片下沿贴死、方角；没有时恢复圆角 + 下边距 */
    body.has-count .card { margin-bottom: 0; border-radius: 8px 8px 0 0; }
    #count-panel {
      position: relative; margin: 0 6px 6px; padding: 13px 10px 8px;
      border: 1px solid rgba(255,255,255,0.12); border-top: 1px solid rgba(255,255,255,0.10);
      border-radius: 0 0 8px 8px; background: rgba(11,14,19,0.92);
    }
    /* 只有这件物品存在「战局内带出」需求时整块变红 */
    #count-panel.fir { border-color: rgba(248,113,113,0.55); border-top-color: rgba(248,113,113,0.30); }
    #count-panel.hidden { display: none; }
    body.has-count #count-panel { margin-top: 0; }
    /* 收缩态：整块面板消失，只留中间那个小箭头（用户 2026-12-15）；
       高度留 14px 让箭头整个落在窗口内，不再挂到窗口外面（用户 2026-12-17） */
    #count-panel.collapsed {
      padding: 0; height: 14px; border: 0; background: transparent;
    }
    #count-panel.collapsed .cp-body { display: none; }
    /* 面板没了，箭头自己是个完整的小 tab */
    #count-panel.collapsed .cp-handle {
      border: 1px solid rgba(255,255,255,0.14); border-radius: 4px;
    }
    #count-panel.collapsed.fir .cp-handle { border-color: rgba(248,113,113,0.4); }
    .cp-handle {
      position: absolute; top: 0; left: 50%; transform: translate(-50%, 0);
      min-width: 30px; height: 11px; padding: 0 4px;
      border: 1px solid rgba(255,255,255,0.14); border-top: 0; border-radius: 0 0 4px 4px;
      background: #11151d; color: #9aa3b2; font-size: 8px; line-height: 9px;
      cursor: pointer;
    }
    #count-panel.fir .cp-handle { border-color: rgba(248,113,113,0.4); color: #fca5a5; }
    .cp-handle:hover { background: rgba(255,255,255,0.1); }
    #count-panel.fir .cp-handle:hover { background: rgba(248,113,113,0.16); }
    .cp-body { display: flex; flex-direction: column; gap: 4px; }
    .title { flex: 1; min-width: 0; font-size: 14px; font-weight: 700; color: #fff; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .lib-btn { flex: none; display: flex; align-items: center; justify-content: center; height: 26px; min-width: 26px; padding: 0 8px; border: 1px solid rgba(255,255,255,0.18); border-radius: 6px; background: rgba(255,255,255,0.06); color: #d7dce5; font-size: 12px; font-weight: 600; cursor: pointer; transition: background .12s, border-color .12s; }
    .lib-btn:hover { background: rgba(96,165,250,0.22); border-color: rgba(96,165,250,0.6); color: #fff; }
    .lib-btn:active { background: rgba(96,165,250,0.34); }
    .lib-btn:disabled { opacity: .4; cursor: default; }
    /* 低精度标记：PaddleOCR 没起来时挂在标题右边，别让用户以为"识别变准/变差"是玄学 */
    .row { display: flex; justify-content: space-between; align-items: center; padding: 2px 0; font-size: 13px; }
    .row .k { color: #9aa3b2; }
    .row .v { font-weight: 600; font-variant-numeric: tabular-nums; }
    .row.flea .v { color: #fbbf24; font-size: 15px; }
    /* 没有成交价时那一行写「无」：灰、比价格小一号，别让人误读成"价格就是无" */
    .row.flea .v.none-v { color: #7c8595; font-size: 13px; font-weight: 600; }
    /* 跳蚤价后面那个很小的数据时间：不抢眼，但能看出这个价是几点抓的 */
    .row.flea .at { margin-left: 4px; font-size: 9.5px; font-weight: 400; color: #6b7280; letter-spacing: 0; }
    .row.sell .v { color: #4ade80; }
    /* 商人收购价与 24h 均价差距在 5% 以内：红字「[价格接近]」紧贴数字（用户 2026-12-17：打上 []、贴着数字） */
    .row.sell .near-avg { color: #f87171; font-size: 11px; font-weight: 700; margin: 0 0 0 4px; white-space: nowrap; }
    .row.buy .v { color: #60a5fa; }
    .row.sub .v.dim { color: #7c8595; font-size: 11px; }
    .row.avg24 .k { color: #9aa3b2; }
    .row.avg24 .v { color: #cbd2dd; font-size: 12px; }
    .row.avg24 .v .ch { font-weight: 700; margin-left: 6px; }
    .none { color: #9aa3b2; font-size: 12px; }
    .pick-hint { margin-bottom: 2px; }
    .pick { display: flex; align-items: center; gap: 8px; width: 100%; margin-top: 5px; padding: 5px 8px; border: 1px solid rgba(96,165,250,.28); border-radius: 6px; background: rgba(96,165,250,.08); color: #e6e9ef; font: inherit; font-size: 12px; cursor: pointer; }
    .pick:hover { border-color: rgba(96,165,250,.68); background: rgba(96,165,250,.18); }
    .pick .pick-name { flex: 1; min-width: 0; text-align: left; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .pick .pick-score { flex: none; color: #93c5fd; font-size: 10px; font-variant-numeric: tabular-nums; }
    /* 任务 / 藏身处需求：决定"这东西该卖还是该留"，所以单独一块、带分隔线 */
    .needs { margin-top: 6px; padding-top: 6px; border-top: 1px dashed rgba(255,255,255,0.12); }
    /* 收集清单数量：和地图底部窗口同一份数据 */
    .cp-body .collect-num { display: flex; align-items: center; gap: 3px; font-size: 11px; white-space: nowrap; }
    .cp-body .collect-num .lb { color: #9aa3b2; flex: none; font-size: 10px; }
    .cp-body .collect-num.fir .lb { color: #f87171; }
    .cp-body .collect-num button {
      width: 18px; height: 18px; padding: 0; line-height: 1; font-size: 12px; flex: none;
      background: rgba(255,255,255,0.06); color: #e5e7eb;
      border: 1px solid rgba(255,255,255,0.14); border-radius: 6px;
      cursor: pointer; white-space: nowrap;
    }
    .cp-body .collect-num button:hover { border-color: #38bdf8; color: #fff; }
    .cp-body .collect-num button:active { background: rgba(56,189,248,0.22); }
    .cp-body .collect-num .vl { display: inline-block; line-height: 15px; width: 34px; text-align: center; font-variant-numeric: tabular-nums; background: rgba(255,255,255,0.06); border: 1px solid rgba(255,255,255,0.14); border-radius: 3px; color: #e5e7eb; font-size: 11px; padding: 0 1px; }
    .cp-body .collect-num .vl:focus { border-color: #38bdf8; outline: none; }
    .cp-body .collect-num .vl { -moz-appearance: textfield; appearance: textfield; }
    .cp-body .collect-num .vl::-webkit-inner-spin-button,
    .cp-body .collect-num .vl::-webkit-outer-spin-button { -webkit-appearance: none; margin: 0; }
    .cp-body .collect-num .nd { color: #9aa3b2; min-width: 26px; text-align: center; }
    .cp-body .cb-done { color: #86efac; font-size: 10px; }
    .need { display: flex; gap: 6px; align-items: baseline; padding: 1px 0; font-size: 11.5px; line-height: 18px; }
    .need.task-link { cursor: pointer; }
    .need.task-link:hover .txt { color: #93c5fd; text-decoration: underline; }
    .need .tag { flex: none; padding: 0 5px; border-radius: 3px; font-size: 10px; font-weight: 700; line-height: 16px; }
    .need.task .tag { background: rgba(251,191,36,0.18); color: #fbbf24; }
    .need.hideout .tag { background: rgba(96,165,250,0.18); color: #93c5fd; }
    /* 剧情需求（用户 2026-12-08）：和任务/藏身处分开配色，一眼能看出"这条是剧情要的" */
    .need.storyline .tag { background: rgba(167,139,250,0.20); color: #c4b5fd; }
    /* 一行放不下就省略号：浮窗高度是按"每条 18px"算的，换行会把内容裁掉 */
    .need .txt { color: #d7dce5; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .need .fir { color: #f87171; font-weight: 700; margin-left: 4px; white-space: nowrap; }
  </style></head><body><div class="card">
    <div class="close-hint" id="close-hint">右键关闭</div>
    <div class="head"><div class="title" id="t"></div><button class="lib-btn" id="lib" title="在资料库中搜索匹配到的物品名（不是 OCR 原文）">搜</button></div>
    <div id="rows"></div>
  </div>
  <div id="count-panel" class="hidden">
    <button class="cp-handle" id="cp-toggle" title="展开/收缩计数面板">▾</button>
    <div class="cp-body" id="cp-body"></div>
  </div>
  <script>
    var lastText = '';
    var ccCollapsed = false;   // 收集数量区的展开/收缩（重绘后保持）
    var lastPayload = null;
    var curItem = null;   // 当前认到的钥匙 {id}；不是钥匙就是 null（见 render）
    var curCollectId = ''; // 当前认到的物品 id（钥匙/普通物品都有，专给数量 +/− 用）
    var curMode = '';     // 这次查价用的模式（pve / regular / pvps），点「搜」时带给资料库
    // 价格数字：一万以上缩写成「xx万」（12.3万；用户 2026-12-17），一万以下照旧千分位
    function fmt(n){
      if(n==null) return '—';
      var v = Number(n);
      if(!isFinite(v)) return '—';
      if(Math.abs(v) >= 10000){
        var w = Math.round(v / 1000) / 10;
        if(Math.abs(w) >= 100) w = Math.round(w);
        return w + '万';
      }
      return v.toLocaleString('en-US');
    }
    // 收集数量（已有 / 需要）：一万以上也缩写成「xx万」，一万以下原样（用户 2026-12-17）
    function fmtWan(n){
      var v = Number(n);
      if(!isFinite(v)) return String(n==null?'':n);
      if(Math.abs(v) >= 10000){
        var w = Math.round(v / 1000) / 10;
        if(Math.abs(w) >= 100) w = Math.round(w);
        return w + '万';
      }
      return String(v);
    }
    function esc(s){return String(s==null?'':s).replace(/[&<>"]/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c];});}
    // "跳蚤价"后面那个很小的数据时间（价格每 10 分钟刷一次，得让人知道是几点的价）。
    // 没时间就不显示，别留个空标签。
    function atHtml(p){
      if(!p.priceClock) return '';
      return '<span class="at" title="价格数据抓取时间 ' + esc(p.priceAt || '') + (p.priceUpstreamAt ? '；该物品上游更新 ' + esc(p.priceUpstreamAt) : '') + '">' + esc(p.priceClock) + '</span>';
    }
    function render(p){
      lastPayload = p;
      // 提示型浮窗：不渲染价格区，只显示一句说明（见 showOcrNotice）
      if (p.notice) {
        lastText = '';
        curItem = null;
        document.getElementById('t').textContent = p.notice;
        document.getElementById('lib').disabled = true;
        document.getElementById('rows').innerHTML = '<div class="none">识别完成后自动恢复</div>';
        // 提示型浮窗不显示计数：不然上一条识别的计数会挂在"正在加载"下面
        var cpb = document.getElementById('cp-body');
        if (cpb) cpb.innerHTML = '';
        hideCountPanel();
        return;
      }
      var m=p.match||{};
      // 「搜」= **OCR 最后截取到的原文**（p.text），不是匹配到的物品全名，也不是
      // 挑出来的短语（用户 2026-11-14："点击搜索不是要搜索识别出来的物品，
      // 是最后截取文字是什么就搜什么"）。
      // 「搜」用完整的识别文字（主进程给 p.search）；p.text 只是浮窗标题显示的第一行
      lastText = p.search || p.text || '';
      // 钥匙：只记 id（点「搜」时落到「钥匙」页并选中这一把），**搜索框仍填检测出的字**。
      // 这里曾经填的是 p.name（认到的那把钥匙的全名），用户 2026-11-11 纠正：
      // "检测出是什么字就搜索什么 —— 检测『…办公室钥匙』后半段『办公室钥匙』，
      //   应该只搜索办公室钥匙"。OCR 只截到"办公室钥匙"时认到的可能是
      // "海关 Tarcone 主管办公室钥匙"（17 把里排第一的那把），填全名就等于替他挑了物品，
      // 列表只剩一行、想看看别的"办公室钥匙"就没机会了。
      curItem = p.isKey && p.itemId ? { id: p.itemId } : null;
      // 数量的 +/− 用这个：任何物品都要能改，不能依赖只对钥匙赋值的 curItem
      curCollectId = p.itemId ? String(p.itemId) : '';
      curMode = p.mode || '';
      document.getElementById('lib').title = curItem
        ? '在资料库「钥匙」页按检测出的字搜索，并选中认到的那把（用途 / 商人需求 / 价格都在那儿）'
        : '在资料库中搜索检测出的字（不是匹配到的物品名）';
      document.getElementById('t').textContent = p.name || p.text || '';
      document.getElementById('lib').disabled = !lastText;
      var rows=[];
      // 认到物品（有名字）就一定有「跳蚤价」这一行：没价写「无」。
      // 只认到基准价的物品不给数字 —— 那种东西多半跳蚤市场不能上架，
      // 写个基准价出来会让人以为"能卖这个价"，比空着更骗人。
      var matched = !!p.name;
      if(matched){
        if(m.flea!=null) rows.push('<div class="row flea"><span class="k">跳蚤价'+atHtml(p)+'</span><span class="v">₽ '+fmt(m.flea)+'</span></div>');
        else rows.push('<div class="row flea"><span class="k">跳蚤价</span><span class="v none-v" title="没有 24h 成交记录，通常是跳蚤市场无法上架（不显示基准价，那个价卖不出去）">无</span></div>');
      }
      // 顺序：跳蚤价 → 24h均价 → 收购价 → 最低买价。
      // 24h均价紧跟跳蚤价（两者是同一件事的两个口径，涨跌幅也挂在这一行），
      // 商人收购/买入排在后面。
      if(m.avg24!=null){
        var ch='';
        if(m.flea!=null && m.avg24>0){var d=m.flea-m.avg24;var pct=Math.round(d/m.avg24*1000)/10;ch='<span class="ch" style="color:'+(d>=0?'#f87171':'#4ade80')+'">'+(d>=0?'↑':'↓')+Math.abs(pct)+'%</span>';}
        rows.push('<div class="row avg24"><span class="k">24h均价</span><span class="v">₽ '+fmt(m.avg24)+ch+'</span></div>');
      }
      if(m.sell&&m.sell.length){
        var b=m.sell[0];
        rows.push('<div class="row sell"><span class="k">收购价 · '+b.name+'</span>'+(m.sellNearAvg?'<span class="near-avg">[价格接近]</span>':'')+'<span class="v">₽ '+fmt(b.p)+'</span></div>');
      }
      if(m.buy&&m.buy.length){
        var bb=m.buy[0];
        rows.push('<div class="row buy"><span class="k">最低买价 · '+bb.name+'</span><span class="v">₽ '+fmt(bb.p)+'</span></div>');
      }
      var candidates = (!matched && p.candidates) ? p.candidates : [];
      if (!matched && candidates.length) {
        rows.push('<div class="none pick-hint">识别不确定，请选择物品：</div>');
        for (var ci=0; ci<candidates.length; ci++) {
          var c = candidates[ci] || {};
          rows.push('<button type="button" class="pick" data-ocr-pick="' + esc(c.id) + '" title="按这件物品重新查价">'
            + '<span class="pick-name">' + esc(c.name || '') + '</span>'
            + '<span class="pick-score">' + esc(c.score == null ? '' : c.score + '%') + '</span></button>');
        }
      } else if(!matched) rows.push('<div class="none">' + (p.text ? '未匹配到物品：「'+p.text+'」' : '未识别到文字') + '</div>');
      // 任务 / 藏身处需求：卖掉就废了的那种（FIR）用红字标出来
      var nd = p.needs || {};
      var nr = nd.rows || [];
      // 顶部「必须战局内带出 N 处需求」横幅已按用户 2026-12-17 要求去掉：
      // 每条需求行尾本身就有红字「需战局内带出」，不再重复一条横幅。
      if (nr.length) {
        var nb = [];
        for (var i=0;i<nr.length;i++){
          var r = nr[i];
          // 三类需求的标签/配色各一套（剧情 = 紫，任务 = 琥珀，藏身处 = 蓝）
          var kind = r.kind==='task' ? 'task' : (r.kind==='storyline' ? 'storyline' : 'hideout');
          var tag = kind==='task' ? '任务' : (kind==='storyline' ? '剧情' : '藏身处');
          // 收集页识物窗口里：任务行按任务名跳，藏身处行按（设施 key + 等级）跳到任务栏「藏身处」那一级
          var clickable = p.fromCollect && (kind === 'task' ? !!r.name : (kind === 'hideout' && !!r.key));
          var linkAttr = '';
          if (clickable) {
            linkAttr = kind === 'task'
              ? ' data-task-name="'+esc(r.name)+'" title="点击跳转到这个任务"'
              : ' data-hideout-key="'+esc(r.key)+'" data-hideout-level="'+(Number(r.level)||0)+'" title="点击跳转到这个藏身处升级"';
          }
          nb.push('<div class="need '+kind+(clickable?' task-link':'')+'"'+linkAttr+'>'+
            '<span class="tag">'+tag+'</span>'+
            '<span class="txt">'+esc(r.text)+(r.fir?'<span class="fir">需战局内带出</span>':'')+'</span></div>');
        }
        rows.push('<div class="needs">' + nb.join('') + '</div>');
      }
      // 右侧计数栏（独立一栏，两行竖排）：和地图底部「收集」窗口共用主进程同一份数量。
      // 不再塞进 rows 里当横条 —— 那个挤在价格区下面，需求一多就被埋了。
      var cpBody = document.getElementById('cp-body');
      if (cpBody) cpBody.innerHTML = '';
      var cc = nd.collect || null;
      var hasNeed = !!(cc && (cc.need || cc.firNeed || cc.have || cc.firHave));
      if (hasNeed) {
        setCountPanelVisible(true, cc.firNeed > 0);
        var numLine = function(isFir){
          var need = isFir ? cc.firNeed : cc.need;
          var have = isFir ? cc.firHave : cc.have;
          if (!need && !have) return '';
          return '<div class="collect-num'+(isFir?' fir':'')+'"><span class="lb">'+(isFir?'战局内找到':'无要求')+'</span>'
            + '<button data-c="dec" data-fir="'+(isFir?'1':'')+'" title="减 1">-</button>'
            + '<span class="vl">'+fmtWan(have)+'</span>'
            + '<span class="nd">/'+fmtWan(need)+'</span>'
            + '<button data-c="inc" data-fir="'+(isFir?'1':'')+'" title="加 1">+</button></div>';
        };
        if (cpBody) cpBody.innerHTML = numLine(false) + numLine(true)
          + (cc.done ? '<div class="cb-done">已完成</div>' : '');
      } else {
        // 搜索中 / 未匹配 / 这件物品不需要收集：红色额外窗口根本不该出现
        hideCountPanel();
      }
      document.getElementById('rows').innerHTML=rows.join('');
      reportOcrHeight();
    }
    // 量真实高度回报给主进程：窗口高度按内容自适应。
    // 估算公式（ocrPriceHeight）只算个大概，差几像素就会把卡片底部（连同圆角）切掉。
    // **必须把下方计数面板也算进去**（用户 2026-12-17：「正常识物窗口的额外窗口出 bug 了」——
    // 以前只报 card 的高度，计数面板展开时被窗口下沿裁掉）。
    function reportOcrHeight(){
      var card = document.querySelector('.card');
      if (!card || !window.api || !window.api.ocrResize) return;
      var cr = card.getBoundingClientRect();
      var bottom = cr.bottom != null ? cr.bottom : (cr.height || 0);
      // 命中矩形初值 = 卡片本体（用户 2026-12-17：卡片外的透明区要穿透鼠标，别吞下面的点击）
      var hx = cr.left, hy = cr.top, hxx = cr.right, hxy = cr.bottom;
      var cp = document.getElementById('count-panel');
      if (cp && cp.classList && !cp.classList.contains('hidden')) {
        if (cp.getBoundingClientRect) {
          var pr = cp.getBoundingClientRect();
          var pb = pr.bottom != null ? pr.bottom : (pr.height || 0);
          if (pb > bottom) bottom = pb;
          // 计数面板也算可交互区（展开/收缩箭头、+/- 都要点得到）
          hx = Math.min(hx, pr.left); hy = Math.min(hy, pr.top);
          hxx = Math.max(hxx, pr.right); hxy = Math.max(hxy, pr.bottom);
        }
        var hd = cp.querySelector && cp.querySelector('.cp-handle');
        if (hd && hd.getBoundingClientRect) {
          var hr = hd.getBoundingClientRect();
          if (hr.bottom != null && hr.bottom > bottom) bottom = hr.bottom;
          hxy = Math.max(hxy, hr.bottom);
        }
      }
      if (window.api.ocrHitbox) {
        window.api.ocrHitbox({ x: hx, y: hy, w: hxx - hx, h: hxy - hy });
      }
      // +6 = 最底下那块（卡片或计数面板）的 margin-bottom
      window.api.ocrResize(Math.ceil(bottom) + 6);
    }
    // 收集页弹的浮窗：点任务行跳到主窗口的对应任务，点藏身处行展开对应的藏身处升级
    document.getElementById('rows').addEventListener('click', function(e){
      var row = e.target.closest && e.target.closest('.need.task-link');
      if (!row) return;
      var hk = row.getAttribute('data-hideout-key');
      if (hk) {
        if (!window.api.gotoHideout) return;
        window.api.gotoHideout({ key: hk, level: Number(row.getAttribute('data-hideout-level')) || 0 });
        return;
      }
      if (!window.api.gotoQuestByName) return;
      window.api.gotoQuestByName(row.getAttribute('data-task-name'));
    });

    document.getElementById('lib').addEventListener('click', function(){
      if(!lastText) return;
      // 两条路都搜**检测出的字**（lastText）：
      //   钥匙 -> 落到「钥匙」页 + 选中认到的那把，搜索框里仍是检测出的字；
      //   其它 -> 就在「物品」页按检测出的字搜。
      // mode 一起带过去：资料库按**这次查价用的模式**显示，跟浮窗里的价格口径一致
      // （不带的话资料库用它自己上次记的模式，就会出现"浮窗 PVE、点搜进去 PVP"）
      if (curItem) { window.api.openLibrary({ tab: 'keys', id: curItem.id, q: lastText, mode: curMode }); return; }
      window.api.openLibrary({ q: lastText, mode: curMode });
    });
    document.getElementById('rows').addEventListener('click', function(e){
      var node = e.target && e.target.closest ? e.target.closest('[data-ocr-pick]') : null;
      if (!node) return;
      var id = node.getAttribute('data-ocr-pick');
      if (id && window.api && window.api.ocrPick) window.api.ocrPick(id);
    });
    var cpPanel = document.getElementById('count-panel');
    function setCountPanelVisible(on, fir){
      if (!cpPanel || !cpPanel.classList) return;   // 单测的极简 DOM 没有 classList
      cpPanel.classList.toggle('hidden', !on);
      cpPanel.classList.toggle('fir', !!fir);
      if (document.body && document.body.classList) document.body.classList.toggle('has-count', !!on);
    }
    function hideCountPanel(){ setCountPanelVisible(false, false); }

    // OCR 的 +/- 和收集窗口完全同一套：发增量给主进程原子累加 + 加速长按
    var holdDelay = 0, holdTimer = 0, holdBtn = null, holdGap = 220;
    function stopHold(){
      clearTimeout(holdDelay); clearTimeout(holdTimer);
      holdBtn = null; holdGap = 220;
    }
    function applyOcrStep(b){
      if (!curCollectId || !window.api.collectSet) return;
      var isFir = b.dataset.fir === '1';
      var dir = b.dataset.c === 'inc' ? 1 : -1;
      window.api.collectSet({
        id: curCollectId, mode: curMode,
        field: isFir ? 'firHave' : 'have',
        value: dir, delta: true
      });
    }
    function tickHold(){
      if (!holdBtn) return;
      applyOcrStep(holdBtn);
      holdGap = Math.max(35, Math.round(holdGap * 0.82));
      holdTimer = setTimeout(tickHold, holdGap);
    }
    var cpBodyForHold = document.getElementById('cp-body');
    if (cpBodyForHold && cpBodyForHold.addEventListener) {
      cpBodyForHold.addEventListener('pointerdown', function(e){
        var b = e.target.closest && e.target.closest('button[data-c="inc"], button[data-c="dec"]');
        if (!b) return;
        e.preventDefault();
        applyOcrStep(b);
        holdBtn = b;
        holdDelay = setTimeout(tickHold, 400);
      });
      cpBodyForHold.addEventListener('pointerup', stopHold);
      cpBodyForHold.addEventListener('pointercancel', stopHold);
      cpBodyForHold.addEventListener('pointerleave', stopHold);
    }

    // 计数面板整体展开/收缩：顶边那个小箭头
    var cpToggle = document.getElementById('cp-toggle');
    function applyCollapsed(){
      if (cpPanel && cpPanel.classList) cpPanel.classList.toggle('collapsed', ccCollapsed);
      if (cpToggle) cpToggle.textContent = ccCollapsed ? '▴' : '▾';
      if (lastPayload && typeof reportOcrHeight === 'function') reportOcrHeight();
    }
    applyCollapsed();
    if (cpToggle) cpToggle.addEventListener('click', function(){
      ccCollapsed = !ccCollapsed;
      applyCollapsed();
    });

    window.api.onOcrResult(function(p){ render(p); });
    // 收集数量 +/- 与展开收缩：和地图底部「收集」窗口写的是同一份主进程记录，
    // 这里点完主进程会 refreshOcrNeeds() 把新数量重发回来，浮窗自己重绘。
    // 右键任意位置关闭浮窗（用户 2026-12-17：窗口上方写着「右键关闭」）
    if (document.addEventListener) {
      document.addEventListener('contextmenu', function(e){
        e.preventDefault();
        if (window.api && window.api.hideOcrPrice) window.api.hideOcrPrice();
      });
    }
  </script></body></html>`;
}

// 触发 OCR 查价（F3）
/**
 * 查价被临时禁用时给个浮窗提示（不静默 —— 按了键没反应用户只会以为坏了）。
 * 复用查价浮窗：payload 只带 notice，渲染端走专门的提示分支；位置逻辑和正常查价一致，
 * 鼠标按下会自动隐藏（uiohook 的 mousedown 监听）。
 */
function showOcrNotice(notice) {
  try {
    const pt = screen.getCursorScreenPoint();
    const disp = screen.getDisplayNearestPoint(pt);
    const payload = { notice: String(notice || ''), name: '', match: {}, count: 0, text: '' };
    ocrAnchor = { pt: { x: pt.x, y: pt.y }, workArea: disp && disp.workArea };
    const win = showOcrPriceWin(payload);
    const [ww, wh] = win.getSize();
    const pos = placePopup(pt, { w: ww, h: wh }, disp && disp.workArea, { gap: OCR_POPUP_GAP });
    win.setPosition(pos.x, pos.y);
    win.showInactive();
    win.setAlwaysOnTop(true, 'screen-saver');
    win.moveTop();
    try { win.webContents.invalidate(); } catch {}
    // 浮窗在屏幕上这段时间才需要全局钩子（点一下 / 按 Tab 关掉它）
    setInputHook('ocr', true);
  } catch (e) {
    appLog && appLog('[查价] 提示浮窗出错：' + e.message);
  }
}

/**
 * 预热两个 OCR 浮窗（建好但**不显示**）。
 *
 * 用户报的现象：每次开软件后**第一次**按查价快捷键，屏幕下方任务栏会弹出来、
 * 塔科夫掉焦点。原因是那一次要现建两个透明置顶窗口，Windows 在建窗那一下会给
 * 一次激活。提前建好之后，第一次查价只剩 setBounds + showInactive，
 * 跟后面几次走完全相同的路径，不会再动焦点。
 */
function prewarmOcrOverlays() {
  try {
    ensureOcrBoxWin();
    if (ocrBoxWin && !ocrBoxWin.isDestroyed()) ocrBoxWin.hide();
  } catch (e) { appLog && appLog('[查价] 预热虚线框出错：' + e.message); }
  try {
    showOcrPriceWin({ notice: '', name: '', match: {}, count: 0, text: '' });
    if (ocrPriceWin && !ocrPriceWin.isDestroyed()) ocrPriceWin.hide();
  } catch (e) { appLog && appLog('[查价] 预热查价浮窗出错：' + e.message); }
}

// ---------------------------------------------------------------------------
// 查价提速（用户 2026-11-13："只截取一次，然后裁剪，1234"；随后多次澄清：
//   "按之前的逐段截取，首先取最大" / "不要只针对我的屏幕做适配，别人也要用的" /
//   装上后仍反馈"依旧卡死，而且识别框乱飘"，于是彻底不用 desktopCapturer）
//   ① 每一档都直接 ImageGrab 截这一小块（物理像素，任何显示缩放下是同一块画面）；
//      全在 Python 子进程里截，主进程零阻塞。
//      **不要再用 desktopCapturer**：实测 getSources() 468~788ms 且钉住主进程，
//      第一档最宽、几乎总要读进多个结果 → 必然进第二档 → 每次按 F3 都卡 0.5 秒。
//      抓整屏再裁也一样卡（整屏 toPNG 88ms / 561KB），用户已经骂过一次"整个屏幕截图"。
//   ② 记住上次收敛的宽度，作为下一轮的起点
//   ③ 同一坐标短时间内连按直接复用上一份结果（0 次 OCR）
//   ④ paddleRequest 排队（见上面），连按不会串包
// ---------------------------------------------------------------------------
const OCR_REUSE_MS = 4000;
let lastOcrGoodWidth = 0;
let lastOcrGoodH = 0;      // 上面那个宽度是在多高的屏上量的（换分辨率就作废）
let lastOcrHit = null;
// 连点 F3 的作废令牌：每次进入 triggerOcrPrice 自增，上一轮在 await 之后发现
// 自己不是最新一轮就立刻退出 —— 否则几轮探测会叠在一起，浮窗跟着"跳跳跳"。
let ocrRunSeq = 0;

/** 把查价结果显示出来（新结果和缓存复用走同一条路）。 */
function showOcrPopup(pt, disp, payload) {
  ocrAnchor = { pt: { x: pt.x, y: pt.y }, workArea: disp && disp.workArea };
  const win = showOcrPriceWin(payload);
  const [ww, wh] = win.getSize();
  const pos = placePopup(pt, { w: ww, h: wh }, disp && disp.workArea, { gap: OCR_POPUP_GAP });
  win.setPosition(pos.x, pos.y);
  // showInactive：浮窗弹出时不抢游戏焦点（只有用户点「搜」才需要焦点）
  win.showInactive();
  win.setAlwaysOnTop(true, 'screen-saver');
  win.moveTop();
  startOcrHitWatch(); // 透明区穿透，卡片区可点（用户 2026-12-17「下方一块区域按不了」）
  try { win.webContents.invalidate(); } catch {}
  // 显示留痕：查价"没反应"时，先看这行有没有 —— 没有就是浮窗压根没走到显示这一步
  appLog(`[查价] 显示浮窗：${ww}×${wh}，位置 ${pos.x},${pos.y}（${payload && payload.name ? '有物品名' : '无物品名'}）`);
  setInputHook('ocr', true);
  return win;
}

async function triggerOcrPrice() {
  // **不要用"鼠标是否被锁"来决定查不查价**（用户 2026-11-25 的教训）：
  // 窗口模式/无边框模式下，游戏也会把光标 clip 在窗口内，锁定判断照样返回"锁着"，
  // 结果就是按 F3 连黄框都不画（日志里 126 次全被拦）。
  // 按 F3 就是用户明确要查价，不做这种会误判的前置拦截。
  // 识物被禁用（用户 2026-11-26）：**不能静默、不能一直转圈**，直接广播给渲染层
  // 弹横幅 + 响错误音，然后立刻返回。
  if (settings && settings.ocrEnabled === false) {
    broadcast({ ocrDisabledAt: Date.now() });
    return;
  }
  const runId = ++ocrRunSeq;   // 这一轮的身份；被后一次 F3 顶掉后所有 await 之后都会作废
  const t0 = Date.now();
  try {
    // 识别任务截图期间禁用查价：PaddleOCR 是单进程串行服务，两条请求同时塞进管道
    // 会互相读到对方的输出（任务识别会少行、查价会认错东西）。给个浮窗说明，别静默。
    if (questShotBusy) { showOcrNotice('任务截图识别中，查价暂时不可用'); return; }
    const pt = screen.getCursorScreenPoint();
    // 坐标换算：getCursorScreenPoint / BrowserWindow 用 DIP，截图（ImageGrab）用物理像素。
    // 用 Electron 的 dipToScreenPoint() 而不是 `pt.x * scaleFactor`：多显示器可以各自
    // 不同缩放（主屏 150% + 副屏 100%），DIP 虚拟桌面坐标不是"物理坐标 ÷ 单一比例"，
    // 手乘会在副屏上错位。这个 API 按鼠标所在屏自己的缩放算。
    const disp = screen.getDisplayNearestPoint(pt);
    const sf = (disp && disp.scaleFactor) || 1;   // 只给兜底和窗口 DIP 用
    // ③ 同一坐标 4 秒内连按：直接复用上一份结果，一次 OCR 都不跑。
    // 模式或价格快照变了立刻作废，免得把旧模式的价摆到人眼前。
    const modeNow = resolvedGameMode().mode;
    if (lastOcrHit && lastOcrHit.payload && lastOcrHit.payload.name
        && Date.now() - lastOcrHit.at < OCR_REUSE_MS
        && Math.abs(lastOcrHit.x - pt.x) <= 2 && Math.abs(lastOcrHit.y - pt.y) <= 2
        && lastOcrHit.mode === modeNow && lastOcrHit.econFetchedAt === econFetchedAt) {
      showOcrPopup(pt, disp, lastOcrHit.payload);
      return;
    }
    let ptPhys;
    try { ptPhys = screen.dipToScreenPoint({ x: pt.x, y: pt.y }); }
    catch { ptPhys = { x: Math.round(pt.x * sf), y: Math.round(pt.y * sf) }; }
    // 截取鼠标"右上角"区域：区域左下角 = 鼠标向右 gap、向上 up 处，区域再往上、往右延伸。
    // 尺寸按**鼠标所在屏的物理高度**等比缩放（1080p 收窄、4K 放大，见 ocrMetricsFor）。
    const dispPhysH = (disp && disp.size && disp.scaleFactor)
      ? Math.round(disp.size.height * disp.scaleFactor)
      : OCR_REF_H;
    const m = ocrMetricsFor(dispPhysH);
    const x = ptPhys.x + m.gap;                   // 左边缘 = 鼠标右移 gap
    const y = ptPhys.y - (m.up + m.h);            // 底部 = 鼠标上移 up，再往上 h
    const h = m.h;
    // 贴屏幕右边缘时框会伸出去一截：屏幕外那块截出来是黑的，纯属噪声，
    // 所以按显示器右边界把宽度收回来（虚线框也按收窄后的画，所见即所截）。
    const bounds = (disp && disp.bounds) || null;
    let availW = m.w;
    if (bounds) {
      let rightPhys;
      try { rightPhys = screen.dipToScreenPoint({ x: bounds.x + bounds.width, y: pt.y }).x; }
      catch { rightPhys = Math.round((bounds.x + bounds.width) * sf); }
      availW = Math.max(m.minW, Math.min(m.w, rightPhys - x));
    }
    // 用户 2026-11-14 定稿："截图 ocr 识别一次，然后逐级截取文字"。
    // **只 runOcr 一次**（最宽框），后面每一级都从这同一份文字里截前缀去匹配，
    // 不再逐档截屏识别 —— 每档重新 OCR 时，框宽不同 PaddleOCR 会认出不同的字，
    // 探测再拿这个漂移的结果数决定下一档，越探越歪（用户："那之后就不正确了"）。
    // 探测策略仍是 2026-11-13 定稿的爬坡 + 二分，只是探测对象从"框宽"
    // 换成"文字截取长度"（w/availW 映射到字符数，见 sliceOcrText）。
    // 上次收敛的宽度只在**同一屏高**下复用：换分辨率（1080p ↔ 4K）后旧宽度没有意义，
    // 拿它当起点会从错的地方开始爬坡。
    const reuseW = lastOcrGoodH === dispPhysH ? lastOcrGoodWidth : 0;
    const probe = createWidthProbe({
      availW,
      start: reuseW || m.probeStart,
      step: m.probeStep,
      maxW: m.probeMax,
    });
    // 虚线框按最大框画一次（所见即所截），后面逐级截文字不会再动它。
    const trace = [];   // 分段计时：用户反馈"卡"时靠它定位是哪一步在耗时
    const tb = Date.now();
    showOcrBox(physRectToDip(x, y, availW, h));
    trace.push(`box:${Date.now() - tb}ms`);
    // 立刻给一句状态（用户 2026-11-26）：虚线框画出来的同时就说清正在干什么，
    // 别让用户对着一个空框等十几秒，以为软件卡死了。
    showOcrNotice('截取区域 · 识别文字中…');
    // 模型还在加载时先给一句"正在加载"：首次要加载模型（1~15 秒，取决于机器），
    // 这期间按快捷键什么都不出来，用户只会以为快捷键没生效 / 软件卡了。
    if (!paddleReady) showOcrNotice('OCR 正在加载，请稍候…');
    // ① 唯一的一次 OCR：ImageGrab 在 Python 子进程里只截 availW x OCR_H 这一小块，
    // 主进程全程 await，零阻塞。**不用 desktopCapturer**（getSources 会钉住主进程
    // 468~788ms，用户已经否掉两次："你脑馋啊，整个屏幕截图"）。
    const to = Date.now();
    const firstOcr = await runOcrPriceRegion(x, y, availW, h);
    let rawText = firstOcr.text;
    let ocrDetail = firstOcr.detail;
    // 连点 F3：这一轮已经被新的一次顶掉，立刻收工
    if (runId !== ocrRunSeq) return;
    trace.push(`ocr:${Date.now() - to}ms`);
    // 引擎没就绪要单独说清楚：这时候 rawText 是 null，但"没引擎"和"读了没认出"
    // 是两回事 —— 一律显示「未识别到文字」会让用户以为是自己截图截歪了。
    if (!paddleProc || !paddleReady) {
      hideOcrBox();
      showOcrNotice('PaddleOCR 未就绪，查价暂不可用');
      return;
    }
    // 文字识别完了，进入匹配阶段 —— 状态文字跟着变（用户要看到"在动"，不是干等）
    showOcrNotice('识别完成 · 匹配物品中…');
    let found = { items: [], phrase: '' };
    let bestGuess = null;  // 兜底：结果数最接近 1 的那一级
    let ambiguousCandidates = [];
    let ocrRank = null;
    // 「搜」= **最后真正用来定案的那段文字**（用户 2026-11-17："按搜会搜索多余的文字……
    // 应该搜索最后匹配的文字"）。
    //
    // 原来是整段 rawText 拼成一行 —— 截取框比 tooltip 宽的时候，右边那一截（玩家名、
    // 旁边物品标签）会一起被拼进去，实测搜出来是 "BNTI Gzhel-K（彩瓷-K）防弹衣 猫 Turbobea"。
    // 现在只认"喂给匹配、并且定案了"的那一段；一个都没命中时才退回整段（那种情况
    // 本来也没有"匹配到的文字"可搜，退回整段至少还能搜到点东西）。
    let searchText = '';
    const wholeText = rawText ? String(rawText).replace(/\r?\n/g, ' ').replace(/\s+/g, ' ').trim() : '';
    // ② 先按**行块**匹配：OCR 把 tooltip 和旁边物品标签切成不同块时，"花瓶"这种短块
    //    会被 sliceIsSpecific 挡掉，长块（真正的物品名）优先。整段喂给 matchItems 的话，
    //    第一词唯一命中就早退，旁边那个物品会抢先定案（用户 2026-11-14 的截图）。
    let lineHit = null;
    for (const s of ocrLineCandidates(rawText)) {
      if (!sliceIsSpecific(s)) continue;
      const items = findItemsByText(s);
      if (items.length === 1) { lineHit = { items, text: s }; break; }
    }
    if (lineHit) {
      found = { items: lineHit.items, phrase: lineHit.text };
      searchText = lineHit.text;   // 最后用来定案的那段文字，就是「搜」要搜的
      trace.push('line:1');
    }
    let wPhys;
    // ③ 行块没定下来才逐级截取**文字**：每一级按 w 从同一份 rawText 截前缀，
    //    交给 findItemsByText。一次 OCR 之后全是纯字符串操作，0 次额外截屏、0 次额外 OCR。
    while (!lineHit && (wPhys = probe.next()) != null) {
      const slice = sliceOcrText(rawText, wPhys, availW);
      const f = slice ? findItemsByText(slice) : { items: [], phrase: '' };
      const n = f.items.length;
      // 识别逻辑：太短的片段（单个词 / 去空白后 < 6 字）即使"精确命中 1 件"
      // 也不算收敛。`Ars` 正好是「Fab Defense FX-KPOS ARS 枪托」的 short，
      // 让这种片段收敛就会把整件东西认错（用户："只能搜出来 arc"）。
      probe.feed(wPhys, n === 1 && !sliceIsSpecific(slice) ? 2 : n);
      if (probe.done) {
        found = f;
        searchText = slice;        // 定案用的就是这一段 —— 「搜」也只搜它
        lastOcrGoodWidth = wPhys;
        lastOcrGoodH = dispPhysH;
        break;
      }
      // 兜底：结果数最少优先；同数取**更长**的片段（信息更全）
      if (n > 0 && (!bestGuess || n < bestGuess.count
          || (n === bestGuess.count && slice.length > bestGuess.len))) {
        bestGuess = { count: n, found: f, len: slice.length, text: slice };
      }
    }
    if (!found.items.length && bestGuess) {
      found = bestGuess.found;
      searchText = bestGuess.text || '';   // 兜底那一级同样是"匹配到的文字"
    }
    // 有些分辨率/物品位置下 tooltip 会跑到鼠标下方，或标题刚好卡在原框上沿外：
    // 没命中时补一个以鼠标为中心、上下各 120px 的高框，仍然只做一次额外 OCR。
    if (!found.items.length) {
      const altH = Math.max(h * 2, Math.round(240 * m.k));
      const altY = ptPhys.y - Math.round(altH / 2);
      // 回退框只在后台 OCR，不再把虚线框改成高框（用户要求：别让框突然变高）。
      const altOcr = await runOcrPriceRegion(x, altY, availW, altH);
      const altText = altOcr.text;
      if (runId !== ocrRunSeq) return;
      if (altText) {
        for (const s of ocrLineCandidates(altText)) {
          if (!sliceIsSpecific(s)) continue;
          const f = findItemsByText(s);
          if (f.items.length === 1) {
            found = f;
            searchText = s;
            rawText = altText;
            ocrDetail = altOcr.detail;
            trace.push('fallback-below:1');
            break;
          }
        }
        if (!found.items.length) {
          const f = findItemsByText(altText);
          if (f.items.length === 1) {
            found = f;
            searchText = altText;
            rawText = altText;
            ocrDetail = altOcr.detail;
            trace.push('fallback-below:whole');
          }
        }
      }
    }
    // 精确索引只在“完整且唯一”时定案。OCR 认错一个字导致 0 个/多个时，
    // 再用带置信度的模糊候选排序；第一、二名接近就停手，交给浮窗让玩家点选。
    if (found.items.length !== 1 && econByText) {
      ocrRank = rankOcrItems(econByText, ocrDetail || rawText, { topK: 4 });
      if (ocrRank.decision === 'auto' && ocrRank.candidates.length) {
        const top = ocrRank.candidates[0];
        found = { items: [top.item], phrase: top.phrase || wholeText };
        searchText = found.phrase;
        trace.push(`rank:auto:${top.score.toFixed(2)}`);
        ocrRank = null;   // 已自动定案，不再当候选列表展示
      } else if (ocrRank.decision === 'ambiguous') {
        ambiguousCandidates = ocrRank.candidates;
        found = { items: [], phrase: '' };
        trace.push(`rank:pick:${ambiguousCandidates.length}`);
      } else {
        ocrRank = null;
      }
    }
    // 很老的助手没有结构化结果，模糊索引也认不出，但旧精确规则确实返回了多件：
    // 仍然要让人选，不能像以前一样默默拿数组第一件当成答案。
    if (!ambiguousCandidates.length && found.items.length > 1) {
      ambiguousCandidates = found.items.slice(0, 4).map((item, i) => ({
        item, score: Math.max(0.34, 1 - i * 0.15), phrase: searchText,
      }));
      found = { items: [], phrase: '' };
      trace.push(`exact:pick:${ambiguousCandidates.length}`);
    }
    // 一个片段都没命中（未匹配）：退回整段原文，至少让「搜」还能搜点东西
    if (!searchText) searchText = wholeText;
    // 浮窗"未匹配"时把这段文字回显出来，多行塞进去只会被 ellipsis 截掉 ——
    // 标题只显示第一行；「搜」用的是上面那段**定案片段**（不是这里的整段）。
    const text = rawText ? String(rawText).split(/\r?\n/)[0] : rawText;
    // OCR 完成后延迟隐藏虚线框（给用户看清框的时间）
    setTimeout(() => { hideOcrBox(); }, 900);
    const items = found.items;
    const mode = resolvedGameMode().mode;
    // 单件定案时「搜」直接用物品名：OCR 原文常带多余字符（`BNTIGzhel-K（彩瓷-K))防弹衣单衣`、
    // `包糖糖糖28/70`），拿去搜会搜错。多件/未命中才退回定案片段。
    if (items.length === 1) searchText = items[0].name;
    let payload;
    if (ambiguousCandidates.length) {
      // 不报错，也不默默取第一件。候选只带精简字段，不把完整物品对象跨 IPC 复制。
      payload = {
        text, search: wholeText || text || '', name: '', match: {}, count: ambiguousCandidates.length, mode,
        ambiguous: true,
        candidates: ambiguousCandidates.map((x) => ({
          id: x.item.id, name: x.item.name,
          score: Math.round(Math.max(0, Math.min(1, x.score || 0)) * 100),
        })),
      };
    } else if (items.length) {
      // search：单件定案时用物品名；未命中才回到 OCR 原文。
      payload = ocrMatchedPayload(items[0], mode, text, searchText, items.length);
    } else {
      payload = { text, search: searchText, name: '', match: {}, count: 0, mode };
    }
    // 跳蚤价格数据的时间（"跳蚤价"后面那行小字）：显示**我们本地这份价格数据的抓取时间**
    // （econFetchedAt，来自 economy-dump.json 的 fetchedAt）。
    // 以前显示的是上游每条价格自己的 p.<mode>.updated（用户 2026-11-25 要求），但那个时间
    // 按物品各自更新、可能几小时都不动，用户 2026-12-21 反馈"时间没有更新，显示的是开软件时候的时间"。
    // 上游 updated 仍放进 priceUpstreamAt 挂在悬停提示里，方便想查单件价格新旧时对照。
    const upAt = (payload.match && payload.match.updated) || null;
    payload.priceAt = econFetchedAt || upAt || null;
    payload.priceClock = clockText(payload.priceAt);
    payload.priceUpstreamAt = upAt;
    // 浮窗显示在截取区域正下方（DIP 定位，Electron 窗口按 DIP 设置位置）。
    // 位置必须夹进显示器工作区：贴着屏幕右/下边缘按快捷键时，固定偏移会把窗口推出去一半，
    // 用户只会看到"查价没反应"。
    // 先记锚点：浮窗一显示就会按真实内容高度回报 resize（见 ocr:resize），
    // 那一刻要用它把窗口重新夹进工作区。
    // 记住这份结果：同一坐标 4 秒内连按 F3 直接复用（0 次 OCR）。
    // 模式或价格快照变了就作废，免得拿旧模式的价给人看。
    // econFetchedAt 记"本地数据文件什么时候重载的"：它变了说明价格可能整体换了一批，
    // 缓存必须作废；浮窗上显示的 payload.priceAt 是上游时间，不参与复用判定。
    if (payload.name) {
      lastOcrHit = { payload, x: pt.x, y: pt.y, at: Date.now(), mode, econFetchedAt };
    }
    // 最后一档跑完时可能又被顶掉了：别把旧结果弹出来
    if (runId !== ocrRunSeq) return;
    showOcrPopup(pt, disp, payload);
    // 原文也记一行：OCR 按视觉块切行（`Ars` / `Arma …` 各一行）时，光看"命中 X"
    // 根本判断不出是认错了还是切错了 —— 排查先看这行的 ⏎ 位置。
    // 屏高 / 框宽也记进来：用户报"某个分辨率下认不准"时，第一眼看这个就知道
    // 是"框算小了把名字截断"还是"框算大了读到旁边的东西"。
    // 收敛宽度顶到上限（= m.w）时额外标出来 —— 说明这屏的框可能不够宽。
    const hitMax = lastOcrGoodH === dispPhysH && lastOcrGoodWidth >= m.w;
    const ocrShape = ocrDetail
      ? `结构化 ${ocrDetail.lines.length} 行/最低置信 ${ocrDetail.lines.length ? Math.min(...ocrDetail.lines.map((x) => x.score == null ? 1 : x.score)).toFixed(2) : '-'}`
      : '旧版纯文本';
    appLog(`[ocr] 查价 ${Date.now() - t0}ms / 1 次 OCR + ${probe.tries} 级文字 / ${trace.join(' ')}`
      + ` / 屏高 ${dispPhysH} → 框 ${m.w}x${m.h} k=${m.k.toFixed(3)} 收敛${lastOcrGoodWidth || '-'}${hitMax ? '(顶到上限!)' : ''}`
      + ` / 命中 ${items.length}${items.length ? '：' + items[0].name : ''}`
      + ` / ${ocrShape}`
      + (ambiguousCandidates.length ? ` / 候选 ${ambiguousCandidates.map((x) => x.item.name).join('｜')}` : '')
      + ` / 原文 ${JSON.stringify(String(rawText == null ? '' : rawText).replace(/\r?\n/g, '⏎'))}`);
    // 不再定时消失：改为"鼠标按下就隐藏"（见 uiohook 的 mousedown 监听）
  } catch (e) {
    appLog && appLog('[查价] 查价失败：' + e.message);
  }
}

// ===========================================================================
//  自动更新（用户 2026-12-01）
//
//  ## 为什么自己写而不上 electron-updater
//
//  本项目只发**免安装目录版 zip**。electron-updater 的"静默替换"依赖它自己的安装器/
//  squirrel 流程，对目录版没有对应路径；它还要求每个 Release 附带 latest.yml，
//  等于给发布加一份必须严格同步的额外资产。这里改成：查 GitHub Release API →
//  下载 zip → 校验 SHA256 → 交给外部更新器执行替换（因为运行中的 exe 删不掉自己）。
//
//  ## 联网边界（重要）
//
//  这是本项目**唯一**会联网的地方。`settings.autoUpdateCheck === false` 时，
//  连检查请求都不发 —— 不是"发了但忽略结果"。用户关掉它就是完全离线。
//
//  ## 失败怎么处理
//
//  更新是锦上添花，绝不能影响启动和使用。所以整条链路：
//    - 只在首屏之后才启动检查（不抢启动时间）
//    - 所有错误都吞掉并记日志，界面保持"暂时没检查成功"即可
//    - 替换失败时旧版本仍然完整可用（替换是"先写新、再删旧"，中途失败不回退旧文件）
// ===========================================================================

const UPDATE_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;   // 6 小时内不重复检查
const UPDATE_DIR = path.join(USER_DATA_DIR, 'updates');
// 发布页从 update-check 里取：那边支持 AQUAMAP_UPDATE_REPO 覆盖，这里不再写死第二份地址
// （两份写死最容易出的错就是"换了仓库只改了一处"—— 检查走了新仓库、兜底链接还在老仓库）。
const UPDATE_PAGE = updateCheck.RELEASES_PAGE;

/** 更新运行态（只在内存里，不落盘；落盘的只有 settings 里的开关和时间） */
const update = {
  checking: false,
  downloading: false,
  applying: false,
  error: '',
  release: null,        // normalizeRelease() 的结果
  progress: null,       // { got, total }
  ready: null,          // 已下载并校验通过的 zip 路径
  lastResult: '',       // 'no-update' | 'available' | 'error'
  lastCheckedAt: 0,     // 本次运行内上次检查的时间（6 小时节流只在本进程内生效）
  isPatch: false,       // 当前 ready 的包是不是增量补丁（updateState 要给渲染层看）
  patchFrom: '',        // 增量补丁的起始版本
};

/** 给渲染层的快照（不含绝对路径等内部细节，只给用得上的） */
function updateState() {
  const r = update.release;
  return {
    current: app.getVersion(),
    enabled: settings.autoUpdateCheck !== false,
    prerelease: !!settings.autoUpdatePrerelease,
    checking: update.checking,
    downloading: update.downloading,
    applying: update.applying,
    error: update.error || '',
    lastResult: update.lastResult,
    ready: !!update.ready,
    progress: update.progress,
    latest: r && r.hasUpdate ? r.latest : '',
    notes: r && r.hasUpdate ? String(r.notes || '').slice(0, 4000) : '',
    pageUrl: UPDATE_PAGE,
    // 渲染层要用的补丁信息（以前没给，设置页一直显示成 undefined）与"已忽略的版本号"
    isPatch: !!update.isPatch,
    patchFrom: update.isPatch ? String(update.patchFrom || '') : '',
    ignoredVersion: settings.ignoredUpdateVersion || '',
  };
}

/** 把最新状态推给渲染层（窗口可能还没建好 / 已销毁，都要容错） */
function pushUpdateState(win) {
  try {
    const target = win || mainWin;
    if (!target || target.isDestroyed()) return;
    target.webContents.send('update:state', updateState());
  } catch {}
}

/**
 * 查一次更新。
 *
 * @param {{force?:boolean, manual?:boolean}} [opts] force 忽略"6 小时内查过"
 */
async function checkForUpdates(opts = {}) {
  if (update.checking || update.downloading || update.applying) return updateState();
  // 用户关了自动检查：**手动点按钮**也允许（那是他明确要求联网），但后台定时任务不允许
  if (!opts.manual && settings.autoUpdateCheck === false) return updateState();

  // 限流：非强制时本次运行内 6 小时只查一次（设置页手动检查走 force）。
  // 不再用 settings.lastUpdateCheckAt 拦启动检查 —— 以前每次开机都查、但距上次
  // 不足 6 小时就直接跳过，用户频繁重启时可能一直看不到新版本（用户 2026-12-20）。
  if (!opts.force && update.lastCheckedAt && Date.now() - update.lastCheckedAt < UPDATE_CHECK_INTERVAL_MS) {
    appLog('[更新] 6 小时内已检查过，跳过');
    return updateState();
  }

  update.checking = true;
  update.error = '';
  update.lastCheckedAt = Date.now();
  pushUpdateState();
  try {
    const res = await updateCheck.checkLatest({
      currentVersion: app.getVersion(),
      allowPrerelease: !!settings.autoUpdatePrerelease,
    });
    update.checking = false;
    if (!res.ok) {
      // 没网 / API 出错都算"这次没查到"，不当成错误弹给用户
      update.lastResult = 'error';
      update.error = res.error || 'check-failed';
      appLog('[更新] 检查失败：' + update.error);
    } else {
      // 查到的版本和之前下载好的包不是同一个 -> 旧包作废，等用户点「更新」重新下载
      const prevLatest = update.release && update.release.hasUpdate ? update.release.latest : '';
      if (prevLatest && prevLatest !== res.latest) {
        update.ready = null;
        update.isPatch = false;
        update.patchFrom = '';
        update.progress = null;
        update.forceFull = false;
      }
      update.release = res;
      update.lastResult = res.hasUpdate ? 'available' : 'no-update';
      update.lastCheckedAt = Date.now();
      settings.lastUpdateCheckAt = new Date().toISOString();
      scheduleSettingsSave();
      appLog(`[更新] 当前版本 ${res.current}，最新版本 ${res.latest}`
        + (res.hasUpdate ? `（有新版本：${res.asset ? res.asset.name : '无安装包'}）` : '（已是最新版本）'));
      if (res.hasUpdate && !res.asset) {
        // 有新版但找不到 zip（发布漏传）：提示用户去页面手下了
        update.error = 'no-asset';
      }
    }
  } catch (e) {
    update.checking = false;
    update.error = (e && e.message) || 'check-failed';
    update.lastResult = 'error';
    appLog('[更新] 检查异常：' + update.error);
  }
  pushUpdateState();
  return updateState();
}

/**
 * 下载并校验更新包。
 *
 * 目标文件名固定为 `update-<版本>.zip`：同版本重复下载会直接覆盖，
 * 不会在用户磁盘上堆一堆历史包（更新目录只保留当前这一个）。
 */
async function downloadUpdate() {
  const r = update.release;
  if (!r || !r.hasUpdate || !r.asset) {
    return { ok: false, error: 'nothing-to-download', state: updateState() };
  }
  if (update.downloading || update.applying) return { ok: false, error: 'busy', state: updateState() };

  update.downloading = true;
  update.error = '';
  // 增量包优先（2026-12-12）：Release 里有 AquaMap-<当前版本>-to-<latest>-patch.zip
  // 就只下补丁。以前这里只会去下 r.asset（全量 900MB+），补丁资产传了也没人用。
  const patch = (r.patches && r.patches[app.getVersion()]) || null;
  const usePatch = !update.forceFull && !!(patch && patch.url);
  const plannedSize = usePatch ? (Number(patch.size) || 0) : (r.asset.size || 0);
  update.isPatch = usePatch;
  update.patchFrom = usePatch ? app.getVersion() : '';
  update.progress = { got: 0, total: plannedSize };
  pushUpdateState();
  appLog(`[更新] 开始下载 ${usePatch ? patch.name : r.asset.name}（${Math.round((plannedSize || 0) / 1048576)}MB${usePatch ? '，增量包' : ''}）`);

  try {
    fs.mkdirSync(UPDATE_DIR, { recursive: true });
    // 顺手清掉旧版本留下的包，避免占几百 MB
    try {
      for (const f of fs.readdirSync(UPDATE_DIR)) {
        if (/^update-.*\.zip$/i.test(f) && !f.includes(r.latest)) fs.rmSync(path.join(UPDATE_DIR, f), { force: true });
      }
    } catch {}

    const dest = path.join(UPDATE_DIR, `update-${r.latest}.zip`);
    let lastPush = 0;
    const res = await updateCheck.downloadAsset(usePatch ? patch.url : r.asset.browser_download_url, dest, {
      expectedSha256: usePatch ? (patch.sha256 || null) : (r.sha256 || null),
      onProgress: ({ got, total }) => {
        update.progress = { got, total: total || plannedSize };
        const now = Date.now();
        if (now - lastPush > 400) { lastPush = now; pushUpdateState(); }   // 别把 IPC 刷爆
      },
    });
    update.downloading = false;
    update.progress = null;
    if (!res.ok) {
      update.error = res.error || 'download-failed';
      appLog('[更新] 下载失败：' + update.error + (res.sha256 ? `（实际 SHA256 ${res.sha256}）` : ''));
      pushUpdateState();
      return { ok: false, error: update.error, state: updateState() };
    }
    update.ready = res.path;
    if (!usePatch) update.forceFull = false;   // 成功拿到全量后解除强制
    appLog(`[更新] 下载完成且校验通过：${res.path}（${(res.size / 1048576).toFixed(1)} MB${usePatch ? '，增量包' : ''}）`);
    pushUpdateState();
    return { ok: true, state: updateState() };
  } catch (e) {
    update.downloading = false;
    update.progress = null;
    update.error = (e && e.message) || 'download-failed';
    appLog('[更新] 下载异常：' + update.error);
    pushUpdateState();
    return { ok: false, error: update.error, state: updateState() };
  }
}

/**
 * 解压 + 生成替换计划 + 启动外部更新器 + 退出自己。
 *
 * 顺序很关键：
 *   1. 先解压到 `<用户数据>/updates/staging`（**不在程序目录里**，失败也不污染安装目录）
 *   2. 生成计划（写哪些、删哪些、保护哪些）
 *   3. 把更新器 exe 复制到**用户数据目录**再启动它 —— 否则更新器自己也在程序目录里，
 *      替换时会把自己也覆盖掉（Windows 允许但行为诡异），而且它得活到主程序退出之后
 *   4. 启动更新器后，本进程退出（不要自己走 quit 流程，用 app.exit 直接结束）
 */
async function applyUpdateAndRestart() {
  if (update.applying) return { ok: false, error: 'busy', state: updateState() };
  const zip = update.ready;
  if (!zip || !fs.existsSync(zip)) return { ok: false, error: 'not-downloaded', state: updateState() };

  update.applying = true;
  update.error = '';
  pushUpdateState();

  try {
    // 程序目录 = exe 所在目录。开发态（npm start）不支持就地替换，直接告知
    if (!app.isPackaged) {
      update.applying = false;
      update.error = 'dev-mode';
      appLog('[更新] 开发态不支持自动替换（exe 就是 electron.exe 本身），请用打包版验证');
      pushUpdateState();
      return { ok: false, error: 'dev-mode', state: updateState() };
    }
    const targetDir = path.dirname(process.execPath);
    const stagingDir = path.join(UPDATE_DIR, 'staging');

    const ex = updateApply.extractTo(zip, stagingDir);
    if (!ex.ok) throw new Error('解压失败：' + ex.error);
    appLog(`[更新] 已解压 ${ex.files.length} 个文件到暂存目录`);

    // 补丁包（带 patch-manifest.json）只能按 manifest 写/删：套用 buildPlan 会把
    // 补丁没带的 950MB paddle_ocr、410MB data 全列进"删除清单"。
    const patchManifest = path.join(stagingDir, 'patch-manifest.json');
    let built;
    if (fs.existsSync(patchManifest)) {
      let meta = null;
      try { meta = JSON.parse(fs.readFileSync(patchManifest, 'utf8')); } catch (e) { meta = null; }
      if (!meta) throw new Error('patch-manifest.json 解析失败');
      built = updateApply.buildPatchPlan(stagingDir, targetDir, meta);
      appLog(`[更新] 增量包：${meta.from || '未知'} → ${meta.to || '未知'}，共 ${(meta.files || []).length} 个文件`);
    } else {
      built = updateApply.buildPlan(stagingDir, targetDir);
    }
    if (update.isPatch) {
      // 补丁打不上（跨版本 / 用户改过程序目录 / 下坏了）→ 清掉 ready 并强制下次走全量。
      // 不这样做的话按钮会卡在"重启并安装"，再点还是同一个坏补丁。
      if (!built.ok) {
        update.ready = null;
        update.forceFull = true;
        update.error = 'patch-rejected';
        update.applying = false;
        appLog(`[更新] 增量包被拒绝：${built.error} —— 未改动任何文件，请重新下载全量包`);
        pushUpdateState();
        return { ok: false, error: 'patch-rejected', state: updateState() };
      }
    }
    if (!built.ok) throw new Error('生成替换计划失败：' + built.error);

    // 更新器本体：electron-builder 把它放在 `resources/updater/aquamap-updater.exe`
    // （见 package.json extraResources）。它不能就地运行 —— 替换时要覆盖程序目录里的 exe，
    // 自己也在那个目录里 ，运行中的文件删不掉/换不掉，所以先复制到用户数据目录再启动它。
    const bundled = app.isPackaged
      ? path.join(process.resourcesPath, 'updater', 'aquamap-updater.exe')
      : path.join(__dirname, 'updater', 'out', 'aquamap-updater.exe');
    if (!fs.existsSync(bundled)) throw new Error('找不到更新器 aquamap-updater.exe（打包时漏了 extraResources？）');
    const runnerDir = path.join(UPDATE_DIR, 'runner');
    fs.mkdirSync(runnerDir, { recursive: true });
    const runner = path.join(runnerDir, 'aquamap-updater.exe');
    fs.copyFileSync(bundled, runner);

    const exeName = path.basename(process.execPath);
    const plan = {
      ...built.plan,
      version: (update.release && update.release.latest) || '',
      waitPid: process.pid,
      launch: exeName,
    };
    const planPath = path.join(UPDATE_DIR, 'plan.json');
    fs.writeFileSync(planPath, JSON.stringify(plan, null, 2));
    appLog(`[更新] 替换计划：写入 ${plan.write.length} 个、删除 ${plan.remove.length} 个、保留 ${plan.keep.join('、') || '无'}`);

    const { spawn } = require('child_process');
    const child = spawn(runner, ['--plan', planPath], {
      detached: true, stdio: 'ignore', windowsHide: true, cwd: runnerDir,
    });
    child.unref();
    appLog(`[更新] 已启动更新程序（进程 ${child.pid}），本程序即将退出`);

    // 给渲染层一点时间显示"正在重启"，然后硬退出（不要走 quit 的清理流程，
    // 那会写配置和日志，和更新器抢文件句柄）
    update.applying = false;
    pushUpdateState();
    setTimeout(() => {
      try { app.exit(0); } catch { process.exit(0); }
    }, 350);
    return { ok: true, state: updateState() };
  } catch (e) {
    update.applying = false;
    update.error = (e && e.message) || 'apply-failed';
    appLog('[更新] 应用失败：' + update.error);
    pushUpdateState();
    return { ok: false, error: update.error, state: updateState() };
  }
}

/**
 * 启动后的后台检查入口。
 *
 * 延迟 8 秒：首屏、地图、OCR 都在抢 CPU，检查更新一点也不急。
 * 关掉开关时什么都不做（连定时器都不用建）。
 */
function scheduleUpdateCheck() {
  if (settings.autoUpdateCheck === false) {
    appLog('[更新] 自动检查已关闭（设置里可开启）');
    return;
  }
  setTimeout(() => {
    checkForUpdates({ force: false }).catch(() => {});
  }, 8000);
  // 应用长时间开着也要能发现新版本（用户 2026-12-20）：之后每 6 小时复查一次。
  // unref：这个定时器不应阻止进程退出。
  const timer = setInterval(() => {
    checkForUpdates({ force: false }).catch(() => {});
  }, UPDATE_CHECK_INTERVAL_MS);
  if (timer && typeof timer.unref === 'function') timer.unref();
}

function setupIpc() {
  // 从查价浮窗点「搜」也要把识别框一起收掉（用户："按下搜按钮并没有让识别框消失啊"）。
  // 主窗口自己的「在资料库中打开」走的是同一条路，浮窗没显示时这里无副作用。
  ipcMain.handle('library:open', (_e, opts) => { hideOcrPriceWin(); openLibrary(opts); return true; });
  // 资料库顶栏的「刷新」：用户手动抓一次最新数据（跳蚤价/商人价，即 economy + market）。
  // 只走价格这一路 —— 任务/地图属于"结构数据"，重抓会触发整页 reload 把用户的页签和搜索词冲掉。
  // 后台正在跑一轮时不排队（两个脚本同时写同一个 dump 会互相覆盖），直接回报 busy。
  // **局内也照刷**（manual: true）：用户 2026-12-09「手动刷新允许，自动刷新关了就行」——
  // 局内冻结只针对定时器那条路，按钮点下去就该有反应。
  ipcMain.handle('data:refresh', async () => {
    const res = await maybeAutoUpdate({ priceOnly: true, manual: true });
    appLog('[价格] 手动刷新：' + (res.busy ? '后台正在刷新，跳过'
      : res.pricesUpdated ? '价格已更新' : '没拿到新数据（离线/超时），保留旧数据'));
    return res;
  });
  // 查价浮窗按内容自适应高度：渲染层量出真实高度后回报。
  // 高度估算公式（ocrPriceHeight）只能算个大概，差的那几像素正好把卡片底部圆角切掉 ——
  // 用户看到的就是"下面被截了一块、没有圆角"。以渲染层量到的为准。
  /**
   * 从「收集」窗口点某件物品，直接弹它的识物窗口（用户 2026-12-15）。
   * 和 F3 用同一套 payload / 同一份数量记录，只是不需要 OCR 截图那一段。
   */
  /**
   * 从「收集」页弹出的识物窗口点任务行 -> 主窗口跳到那个任务。
   * 名字来自 summarizeNeeds 的 row.name（已完成的任务同样能跳，focusQuest 会切到归档清单）。
   */
  ipcMain.handle('quest:goto-by-name', (_e, name) => {
    const key = foldText(String(name == null ? '' : name));
    if (!key) return false;
    let id = '';
    for (const t of ensureQuestTasks()) {
      if (!t || !t.name || !t.id) continue;
      if (foldText(String(t.name)) === key) { id = String(t.id); break; }
    }
    if (!id || !mainWin || mainWin.isDestroyed()) return false;
    // 只有从「收集」页点开的识物浮窗才带 fromCollect（浮窗里也只有那种任务行可点）：
    // 跳过去时主窗口自动切到「显示全部」（用户 2026-12-17）。
    const fromCollect = !!(ocrPricePayload && ocrPricePayload.fromCollect === true);
    const send = () => { try { mainWin.webContents.send('quest:focus', { id, showAll: fromCollect }); } catch {} };
    if (mainWin.webContents.isLoading()) mainWin.webContents.once('did-finish-load', send);
    else send();
    if (typeof focusMainWindow === 'function') focusMainWindow();
    return true;
  });
  /**
   * 从「收集」页识物窗口点藏身处需求行 -> 主窗口展开任务栏「藏身处」里对应的那一级（用户 2026-12-17）。
   * target = { key: normalizedName（medstation）, level: 等级 }。
   */
  ipcMain.handle('quest:goto-hideout', (_e, target) => {
    const key = String((target && target.key) || '').trim();
    if (!key) return false;
    const level = Math.max(0, Number(target && target.level) || 0);
    if (!mainWin || mainWin.isDestroyed()) return false;
    const fromCollect = !!(ocrPricePayload && ocrPricePayload.fromCollect === true);
    const send = () => { try { mainWin.webContents.send('quest:focus', { hideout: { key, level }, showAll: fromCollect }); } catch {} };
    if (mainWin.webContents.isLoading()) mainWin.webContents.once('did-finish-load', send);
    else send();
    if (typeof focusMainWindow === 'function') focusMainWindow();
    return true;
  });
  ipcMain.handle('ocr:show-item', (_e, msg) => {
    if (!msg || !msg.id) return false;
    const mode = isMode(msg.mode) ? msg.mode : resolvedGameMode().mode;
    ensureEconIndex();
    noteEconUsed();
    const it = econById && econById.get(String(msg.id));
    if (!it) return false;
    const payload = {
      text: String(it.name || ''),
      search: String(it.name || ''),
      name: String(it.name || ''),
      short: String(it.short || it.nameEn || ''),
      match: priceSummary(it, mode),
      count: 1,
      needs: needsOfItem(it.id, mode),
      itemId: it.id,
      isKey: isKeyItem(it, econKeyIds),
      mode,
      fromCollect: msg.fromCollect === true,  // 标记：这个浮窗是从「收集」页点开的，任务行可跳转
    };
    const pt = Number.isFinite(msg.x) && Number.isFinite(msg.y)
      ? { x: Math.round(msg.x), y: Math.round(msg.y) }
      : screen.getCursorScreenPoint();
    showOcrPopup(pt, screen.getDisplayNearestPoint(pt), payload);
    return true;
  });
  // 右键关闭查价浮窗（浮窗页面里 contextmenu 触发；只认浮窗自己发的）
  ipcMain.on('ocr:hide', (e) => {
    if (!ocrPriceWin || ocrPriceWin.isDestroyed()) return;
    if (e.sender !== ocrPriceWin.webContents) return;
    hideOcrPriceWin();
  });
  // 浮窗卡片命中矩形（CSS px，相对窗口左上）：透明窗口整块吃鼠标时用它区分"卡片内可点 / 透明区穿透"
  ipcMain.on('ocr:hitbox', (e, r) => {
    if (!ocrPriceWin || ocrPriceWin.isDestroyed()) return;
    if (e.sender !== ocrPriceWin.webContents) return; // 只认浮窗自己报的
    ocrHitRect = r && Number.isFinite(r.x) && Number.isFinite(r.y)
      && Number.isFinite(r.w) && Number.isFinite(r.h) && r.w > 0 && r.h > 0
      ? { x: r.x, y: r.y, w: r.w, h: r.h } : null;
  });
  ipcMain.on('ocr:resize', (e, h) => {
    if (!ocrPriceWin || ocrPriceWin.isDestroyed()) return;
    if (e.sender !== ocrPriceWin.webContents) return; // 只认浮窗自己报的
    // 渲染层报的是 CSS px，setSize 要 DIP —— 必须乘缩放系数（见 ocrPopupZoom 的注释）。
    // 上限用工作区高度，不再写死 600：内容比屏幕高时也不许滚动，只能贴满工作区。
    const z = ocrPopupZoom();
    const maxH = ocrAnchor && ocrAnchor.workArea && ocrAnchor.workArea.height
      ? Math.max(120, ocrAnchor.workArea.height - 24)
      : 900;
    const want = Math.max(80, Math.min(maxH, Math.round((Number(h) || 0) * z)));
    if (!want) return;
    const w = Math.round(OCR_POPUP_W * z);
    const [curW, curH] = ocrPriceWin.getSize();
    if (Math.abs(curH - want) < 1 && Math.abs(curW - w) < 1) return; // 已经对齐，别白 setSize（会闪）
    try { ocrPriceWin.setSize(w, want); } catch { return; }
    // 尺寸变了要按新尺寸重新夹位置（placePopup 保证整窗落在工作区内）
    if (ocrAnchor) {
      const pos = placePopup(ocrAnchor.pt, { w, h: want }, ocrAnchor.workArea, { gap: OCR_POPUP_GAP });
      try { ocrPriceWin.setPosition(pos.x, pos.y); } catch {}
    }
  });
  // 模糊匹配没把握时由玩家点选；主进程按同一套价格/需求口径重画浮窗。
  // 只接受当前查价浮窗发来的候选 id，不能让任意渲染窗口借这条通道伪造物品。
  ipcMain.on('ocr:pick', (e, id) => {
    if (!ocrPriceWin || ocrPriceWin.isDestroyed() || e.sender !== ocrPriceWin.webContents) return;
    const old = ocrPricePayload;
    if (!old || !old.ambiguous || !Array.isArray(old.candidates)) return;
    if (!old.candidates.some((c) => String(c.id) === String(id))) return;
    const it = econById && econById.get(String(id));
    if (!it) return;
    const mode = old.mode || resolvedGameMode().mode;
    const payload = ocrMatchedPayload(it, mode, old.text || it.name, it.name, 1);
    const upAt = (payload.match && payload.match.updated) || null;
    // 与普通查价同一口径：小字显示本地价格快照时间，上游单件时间放悬停提示。
    payload.priceAt = econFetchedAt || upAt || null;
    payload.priceClock = clockText(payload.priceAt);
    payload.priceUpstreamAt = upAt;
    payload.picked = true;
    showOcrPriceWin(payload);
    if (ocrAnchor && ocrAnchor.pt) {
      lastOcrHit = {
        payload, x: ocrAnchor.pt.x, y: ocrAnchor.pt.y,
        at: Date.now(), mode, econFetchedAt,
      };
    }
    appLog(`[ocr] 候选点选：${it.name}（原识别 ${JSON.stringify(String(old.text || '').slice(0, 100))}）`);
  });
  // 钥匙详情：用在哪里（按地图归并）+ 怎么获得（商人/跳蚤/交换）+ 任务与藏身处需求
  ipcMain.handle('keys:info', (_e, id, mode) => keyInfo(id, mode));
  // 钥匙 -> 用到它的地图名（列表里搜"海岸线"就能筛出海岸线的钥匙）
  ipcMain.handle('keys:map-index', () => {
    const out = {};
    for (const [k, names] of mapNamesByKey(ensureKeyUsageIndex())) out[k] = names;
    return out;
  });
  // 藏身处设施清单（设置页「藏身处设施等级」的下拉框）：name 的中文映射只在主进程有一份
  ipcMain.handle('hideout:facilities', () => hideoutFacilityList());
  // 藏身处升级清单（任务栏「藏身处」筛选）：设施 -> 等级 -> 需求物品
  ipcMain.handle('hideout:upgrades', () => hideoutUpgradeList());
  // 初次加载也要带上房间快照（broadcast 里就带着它）。
  // 少这一口的话，窗口刚打开/刷新时如果已经在房间里，顶栏胶囊和设置页的提示行
  // 要等到"下一个状态事件"才会出现 —— 队友不动、你也不按截图键，那就一直空着。
  ipcMain.handle('state:get', () => ({ ...state, config: settings, room: room ? room.snapshot() : null, ...envFields() }));
  ipcMain.handle('config:get', () => settings);
  // 渲染层诊断日志：像"缩放记不住"这种只发生在真实操作里的问题，光读代码猜不出来，
  // 让渲染层把关键节点打到 app.log（主窗口日志，出问题直接看这一个文件）。
  ipcMain.on('app:log', (_e, msg) => {
    try { appLog(String(msg).slice(0, 400)); } catch {}
  });
  ipcMain.handle('config:set', (_e, patch) => {
    const tStart = Date.now();
    // 识物开关要**立即**生效（用户 2026-11-26）：关掉就杀进程，打开就重新启动。
    // 小地图换屏（用户 2026-11-26）：选完立刻把窗口挪到目标显示器的默认位置
    if (patch && Object.prototype.hasOwnProperty.call(patch, 'miniDisplayId')) {
      try {
        const d = patch.miniDisplayId
          ? screen.getAllDisplays().find((x) => String(x.id) === String(patch.miniDisplayId))
          : null;
        if (d && miniAlive()) {
          const sz = miniSize();
          const pos = defaultPos(sz, d.workArea);
          settings.miniPos = { x: pos.x, y: pos.y };
          placeMini(pos.x, pos.y);
          scheduleSettingsSave();
          miniLog(`小地图换到显示器「${d.label || d.id}」，位置 ${pos.x},${pos.y}`);
        }
      } catch (e) { appLog('[小地图] 换显示器失败：' + ((e && e.message) || e)); }
    }
    // 软件缩放倍率（用户 2026-11-26）：改完立即生效，只作用于主窗口
    if (patch && Object.prototype.hasOwnProperty.call(patch, 'uiScale')) {
      const v = Math.max(0.75, Math.min(1.5, Number(patch.uiScale) || 1));
      settings.uiScale = v;
      try { if (mainWin && !mainWin.isDestroyed()) mainWin.webContents.setZoomFactor(v); } catch {}
    }
    // 功能开关「仅在塔科夫启动时使用快捷键」（用户 2026-12-20）：勾上/取消立即生效
    if (patch && Object.prototype.hasOwnProperty.call(patch, 'hookOnlyWhenGameRunning')) {
      applyHookOnlyWhenGameRunning(patch.hookOnlyWhenGameRunning === true);
    }
    if (patch && Object.prototype.hasOwnProperty.call(patch, 'ocrEnabled')) {
      const on = patch.ocrEnabled !== false;
      settings.ocrEnabled = on;   // 先更新：initPaddleOcr 内部会检查这个值，不先改会被自己拦住
      if (!on) stopPaddleOcr();
      else initPaddleOcr().catch((e) => appLog('[查价] 重新启动失败：' + ((e && e.message) || e)));
    }
    // 大地图常驻（用户 2026-12-01）：**关掉开关时要把藏着的窗口真关掉**。
    // 不然窗口会一直挂在后台占着 ~200MB，用户以为"我明明关了这个选项"。
    if (patch && Object.prototype.hasOwnProperty.call(patch, 'bigmapResident')) {
      const on = patch.bigmapResident === true;
      settings.bigmapResident = on;
      if (!on && bigmapAlive()) {
        let visible = true;
        try { visible = bigmapWin.isVisible(); } catch {}
        if (visible) {
          // 正开着：等用户下次收起时自然 close（dismissBigMap 会按新设置走 close 分支）
          appLog('[大地图] 常驻已关闭：当前窗口仍可见，收起后会正常释放');
        } else {
          appLog('[大地图] 常驻已关闭：释放隐藏中的窗口');
          try { bigmapWin.close(); } catch {}
          bigmapWin = null;
          stopBigmapFocusWatch();
          stopBigmapIdleTimer();
        }
      }
    } // 分段计时：整体 >150ms 才写一行（见函数末尾）
    const roomChanged = patch && Object.prototype.hasOwnProperty.call(patch, 'room');
    // markerToggles 是"增量合并"：只传变的那些开关。
    // 例外：值是 null 表示**删掉这个开关**（房间成员的开关会随人来人走，需要能清干净）。
    const togglePatch = (patch && patch.markerToggles) || null;
    let markerToggles = settings.markerToggles;
    if (togglePatch) {
      markerToggles = { ...markerToggles };
      for (const [k, v] of Object.entries(togglePatch)) {
        if (v === null) delete markerToggles[k];
        else markerToggles[k] = v;
      }
    }
    // labelToggles 同理（图例大类 -> 是否在地图上写文字）：只传变了的大类，null = 删掉这个开关
    const labelPatch = (patch && patch.labelToggles) || null;
    let labelToggles = settings.labelToggles;
    if (labelPatch) {
      labelToggles = { ...labelToggles };
      for (const [k, v] of Object.entries(labelPatch)) {
        if (v === null) delete labelToggles[k];
        else labelToggles[k] = v;
      }
    }
    settings = {
      ...settings,
      ...patch,
      // **quests 必须浅合并，不能整块换掉**（用户 2026-12-01：选了「只读取转生后日志」，
      // 重开又全部读一遍）。
      //
      // 渲染层的 saveQuestCfg() 每次勾选/取消任务都会把**它自己知道的那部分** quests 发上来，
      // 里面没有 logCutoff（那是主进程独占的字段，渲染层根本不知道）。
      // 原来这里是 `...patch` 直接替换，于是刚写好的转生切点被下一句 saveQuestCfg() 冲掉，
      // 落盘的 settings.json 里永远没有 logCutoff —— 重启就当作没设过，日志全读回来。
      quests: { ...settings.quests, ...((patch && patch.quests) || {}) },
      markerToggles,
      labelToggles,
      room: { ...settings.room, ...((patch && patch.room) || {}) },
      autoShot: { ...settings.autoShot, ...((patch && patch.autoShot) || {}) },
    };
    // 图例单独倍率：只收 1~4 的整数，其余丢掉（渲染层会传整个 map 过来，这里再兜一层）
    if (patch && Object.prototype.hasOwnProperty.call(patch, 'markerGroupScales')) {
      const src = patch.markerGroupScales || {};
      const clean = {};
      for (const [k, v] of Object.entries(src)) {
        const n = Number(v);
        if (isGroupScale(n)) clean[k] = n;
      }
      settings.markerGroupScales = clean;
    }
    // 目标物品：只收 [{id,name,on}]（去重、扔掉脏值）；空数组 = 清空
    if (patch && Object.prototype.hasOwnProperty.call(patch, 'wantedItems')) {
      const src = patch.wantedItems || [];
      const clean = [];
      const seen = new Set();
      for (const x of Array.isArray(src) ? src : []) {
        if (!x || typeof x.id !== 'string' || !x.id || seen.has(x.id)) continue;
        seen.add(x.id);
        clean.push({ id: x.id, name: String(x.name || x.id), on: x.on !== false });
      }
      settings.wantedItems = clean;
      settings.wantedItem = null;
    }
    // 其它楼层的标记：归一化后回写，并把老字段 showAllMarkers 对齐（雷达还在读它）
    if (patch && Object.prototype.hasOwnProperty.call(patch, 'offFloorStyle')) {
      const v = settings.offFloorStyle;
      settings.offFloorStyle = (v === 'ghost' || v === 'hide') ? v : 'all';
      settings.showAllMarkers = settings.offFloorStyle === 'all';
    }
    // 健身宏延迟：设置页边改边发，主进程每次落盘前都清洗成 15 个 0~60000 的整数
    if (patch && Object.prototype.hasOwnProperty.call(patch, 'fitnessMacroDelays')) {
      settings.fitnessMacroDelays = normalizeFitnessDelays(settings.fitnessMacroDelays);
    }
    // 「忽略这个版本的更新提示」：只收字符串版本号（用户 2026-12-20）
    if (patch && Object.prototype.hasOwnProperty.call(patch, 'ignoredUpdateVersion')) {
      settings.ignoredUpdateVersion = typeof settings.ignoredUpdateVersion === 'string'
        ? settings.ignoredUpdateVersion.trim()
        : '';
      try { pushUpdateState(); } catch {}   // 让渲染层拿到最新 ignoredVersion
    }
    // 「自动获取」开关（用户 2026-12-23）：只收布尔；关掉后不再自动纠正日志目录
    if (patch && Object.prototype.hasOwnProperty.call(patch, 'autoLogsPath')) {
      settings.autoLogsPath = patch.autoLogsPath !== false;
    }
    // 日志目录"认路"（用户 2026-12-02）：选到游戏安装根目录 / build 目录是常事。
    // 纠正必须发生在 saveSettings() **之前**，否则错路径照样落盘，
    // 下次启动又得靠 loadSettings 再救一遍。
    if (patch && Object.prototype.hasOwnProperty.call(patch, 'logsPath')) {
      const before = String(patch.logsPath == null ? '' : patch.logsPath);
      // 用户手动改了目录（不是「自动获取」自己写的）：关掉自动获取，之后不再自动改他的选择
      if (!Object.prototype.hasOwnProperty.call(patch, 'autoLogsPath')) settings.autoLogsPath = false;
      settings.logsPath = fixLogsPath(before, '换目录');
      if (settings.logsPath !== before) logsPathCorrected = { from: before, to: settings.logsPath };
    }
    saveSettings();
    const tSave = Date.now();
    // 雷达形状切换（circle <-> square）：不透明模式下窗口裁剪要跟着变，
    // 否则会出现"圆形窗口 + 方形 CSS"或反过来的错位（用户 2026-11-25）
    if (patch && Object.prototype.hasOwnProperty.call(patch, 'miniShape')) applyMiniWindowShape();
    // 雷达大小快捷键：开关或键位变化时立刻重新应用 —— 关掉必须真的 unregister，
    // 否则 = / - 还被软件占着，游戏里照样收不到（用户 2026-11-24）。
    const miniSizeHotkeysChanged = patch && (
      Object.prototype.hasOwnProperty.call(patch, 'miniSizeHotkeys')
      || Object.prototype.hasOwnProperty.call(patch, 'miniSizeUpHotkey')
      || Object.prototype.hasOwnProperty.call(patch, 'miniSizeDownHotkey'));
    if (miniSizeHotkeysChanged) applyMiniSizeHotkeys();
    // 最小化到托盘开关：开启时预建托盘图标，关闭时销毁
    if (patch && Object.prototype.hasOwnProperty.call(patch, 'minimizeToTray')) {
      if (settings.minimizeToTray) ensureAppTray();
      else destroyAppTray();
    }
    syncWatchers();
    const tWatch = Date.now();
    if (patch && Object.prototype.hasOwnProperty.call(patch, 'autoShot')) {
      // 改了截图键：之前按的次数作废，重新计数
      if (patch.autoShot && Object.prototype.hasOwnProperty.call(patch.autoShot, 'key')) shotKeyPressCount = 0;
      syncAutoShot();
    }
    // 截图目录变了要重算"目录在不在"（不在就不按了）
    if (patch && Object.prototype.hasOwnProperty.call(patch, 'screenshotsPath')) {
      shotKeyPressCount = 0;
      shotPathPromptShown = false;
      try { shotEverReceived = !!(shotWatcher && shotWatcher.latest && shotWatcher.latest()); } catch {}
      syncAutoShotContext();
    }
    if (patch && Object.prototype.hasOwnProperty.call(patch, 'miniClickThrough')) applyMiniClickThrough();
    // 进图倒计时提示的"提前几秒"：立刻生效（不用重开日志监听）
    if (patch && Object.prototype.hasOwnProperty.call(patch, 'alertLeadSec') && raidAlerts) raidAlerts.setLeadSec(patch.alertLeadSec);
    // 自动开图开关：立刻生效（关掉时状态机自己复位，不会残留"以为在匹配"的状态）
    if (patch && Object.prototype.hasOwnProperty.call(patch, 'autoShowMap') && autoShow) autoShow.setEnabled(patch.autoShowMap);
    // 勾选任务变了：同步给房间（队友的图上就有你的勾选）
    if (patch && Object.prototype.hasOwnProperty.call(patch, 'quests')) {
      pushQuests();
      // 次级目标取消勾选也走 quests 这块：OCR 浮窗里那条物品需求要立刻消失
      refreshOcrNeeds();
    }
    if (patch && Object.prototype.hasOwnProperty.call(patch, 'gameMode')) {
      refreshGameMode();
      // 切模式后剧情/任务/藏身处三套进度全换了，浮窗开着就得重算
      refreshOcrNeeds();
    }
    // 剧情步骤打勾/取消：查价浮窗里的「剧情」需求要跟着消失/回来
    if (patch && Object.prototype.hasOwnProperty.call(patch, 'story')) refreshOcrNeeds();
    // 藏身处等级变了（设置页下拉或任务栏「藏身处」列表勾选）：查价浮窗里的藏身处需求要跟着消失/回来
    if (patch && Object.prototype.hasOwnProperty.call(patch, 'hideoutLevelsByMode')) refreshOcrNeeds();
    // 小地图开关同理：设置页勾/去勾必须立刻开/关窗口，不能只改配置。
    // 顺手交出自动开图的处置权 —— 用户既然自己设了，局末就别替他关。
    if (patch && Object.prototype.hasOwnProperty.call(patch, 'miniVisible')) {
      autoMiniOpened = false;
      applyMiniVisible();
    }
    // 小地图雷达总开关：关掉立刻收窗口；重新打开时按 miniVisible 恢复（用户自己的显示偏好不动）
    if (patch && Object.prototype.hasOwnProperty.call(patch, 'miniRadar')) {
      autoMiniOpened = false;
      applyMiniVisible();
    }
    // 雷达窗口大小：设置页滑块一拖就落到窗口上（圆盘变大/变小立刻可见）
    if (patch && Object.prototype.hasOwnProperty.call(patch, 'miniSize')) applyMiniSize();
    // OCR 查价快捷键：改了立刻重新注册（注册结果会广播回设置页的提示行）
    if (patch && Object.prototype.hasOwnProperty.call(patch, 'ocrHotkey')) applyOcrHotkey(patch.ocrHotkey);
    // 自动截图开关快捷键：同上
    if (patch && Object.prototype.hasOwnProperty.call(patch, 'autoShotHotkey')) applyAutoShotHotkey(patch.autoShotHotkey);
    // 小地图开关快捷键：同上
    if (patch && Object.prototype.hasOwnProperty.call(patch, 'miniHotkey')) applyMiniHotkey(patch.miniHotkey);
    // 健身宏：开关或热键变了就重新注册/注销（关闭时不占用全局键）
    if (patch && (Object.prototype.hasOwnProperty.call(patch, 'fitnessMacroEnabled')
      || Object.prototype.hasOwnProperty.call(patch, 'fitnessMacroHotkey'))) {
      applyFitnessMacroHotkey(settings.fitnessMacroHotkey);
    }
    // 房间配置变了（开关/地址/房间号/昵称/共享项）才重新握手
    if (roomChanged) syncRoom();
    // 本机服务端端口改了：正在跑就按新端口重起，否则设置页写着新端口、实际还挂在老端口上
    if (patch && (Object.prototype.hasOwnProperty.call(patch, 'serverPort')
      || Object.prototype.hasOwnProperty.call(patch, 'serverListen')) && localServer.running()) {
      restartLocalServer().catch(() => {});
    }
    const tMid = Date.now();
    // 日志目录被纠正过：随这次广播一次性告诉设置页"我给你换到哪儿了"
    if (logsPathCorrected) {
      broadcast({ logsPathCorrected });
      logsPathCorrected = null;
    } else {
      broadcast({}); // 立刻把新配置推给所有窗口（雷达的透明度/方向/楼层/穿透等）
    }
    const tEnd = Date.now();
    // 慢就说明白是哪一段慢：合并配置 / 重建监听器 / 其它分支 / 广播（广播里落 state.json）
    if (tEnd - tStart > 150) {
      appLog(`[卡顿] 保存设置耗时 ${tEnd - tStart}ms（合并 ${tSave - tStart}、监听 ${tWatch - tSave}、其余 ${tMid - tWatch}、广播 ${tEnd - tMid}）`);
    }
    return settings;
  });
  // 房间：探活（设置页"测试连接"）
  ipcMain.handle('room:test', async (_e, cfg) => {
    const target = cfg && cfg.url ? cfg : settings.room;
    const res = await probeServer(target.url, Number(target.port) || undefined);
    appLog(`[房间] 测试连接 ${roomTargetText(target)}：${res.ok ? `成功（版本 ${res.ver}，协议 ${res.proto}）` : `失败，${res.error}`}`);
    return res;
  });
  ipcMain.handle('room:generate', () => generateRoomCredentials());
  ipcMain.handle('room:build-invite', (_e, data) => inviteText(data || {}));
  ipcMain.handle('room:parse-invite', (_e, text) => parseInviteText(text));
  ipcMain.handle('room:parse-endpoint', (_e, input, preferredPort) => {
    const raw = String(input == null ? '' : input).trim();
    const wanted = Number(preferredPort);
    const fallback = Number.isInteger(wanted) && wanted >= 1 && wanted <= 65535
      ? wanted : (Number(settings.room && settings.room.port) || 8787);
    const defaultPort = /^(wss|https):\/\//i.test(raw) ? 443 : fallback;
    const info = parseServer(raw, defaultPort);
    return info ? { ok: true, host: info.host, port: info.port, secure: info.secure } : { ok: false, error: '地址格式不正确' };
  });
  ipcMain.handle('clipboard:write', (_e, text) => {
    const s = String(text == null ? '' : text);
    if (!s || s.length > 8192) return false;
    clipboard.writeText(s);
    return true;
  });
  ipcMain.handle('clipboard:read-text', () => String(clipboard.readText() || '').slice(0, 8192));
  ipcMain.handle('room:status', () => (room ? room.snapshot() : null));
  ipcMain.handle('room:reconnect', () => {
    // 已经在连/已连上就不要重来一遍（"加入房间"会先写配置触发连接，再调这里兜底）
    const st = room ? room.snapshot().status : 'off';
    if (st === 'online' || st === 'connecting') return room.snapshot();
    appLog('[房间] 手动重连');
    if (room) {
      room.fatal = null;
      room.connect();
    }
    return room ? room.snapshot() : null;
  });
  ipcMain.handle('room:leave', () => {
    appLog('[房间] 手动离开房间');
    settings = { ...settings, room: { ...settings.room, enabled: false } };
    saveSettings();
    if (room) room.applyConfig({ ...settings.room, ver: app.getVersion() });
    broadcast({});
    return room ? room.snapshot() : null;
  });
  // ---- 本机房间服务端（设置页「启动服务端」）----
  // 打包成 portable 之后既没有 node 也没有 npm，用户敲不了 `npm run room`，
  // 所以服务端本体由主进程内嵌跑（见 src/local-server.js）。
  ipcMain.handle('server:status', () => localServer.state());
  ipcMain.handle('server:start', async (_e, opts) => {
    // 端口优先用界面传来的那个：用户改完端口直接点「启动服务端」时，
    // 数字框的 change 事件和点击谁先到不保证，传过来就不用赌了
    const want = Number(opts && opts.port);
    const port = Number.isFinite(want) && want >= 1 && want <= 65535 ? Math.round(want) : settings.serverPort;
    const listen = opts && opts.listen === 'loopback' ? 'loopback' : settings.serverListen;
    const host = listenHost(listen);
    const res = await localServer.start({ port, host });
    appLog(`[local] 启动服务端 :${port} -> ${res.ok ? `OK 实际端口 ${res.state.port}` : `失败 ${res.error}`}`);
    broadcast({ server: res.state });
    return res;
  });
  ipcMain.handle('server:stop', async () => {
    const st = await localServer.stop();
    appLog('[联机] 停止服务端');
    broadcast({ server: st });
    return st;
  });
  // 我画的标注 -> 房间（渲染层只在"增/删"时发一条，不做全量同步）
  ipcMain.handle('room:anno', (_e, msg) => {
    if (!room || !msg || !msg.op) return false;
    if (msg.op === 'add' && msg.anno) return room.sendAnnoAdd(msg.anno);
    if (msg.op === 'del' && msg.id) return room.sendAnnoDel(msg.map, msg.id);
    return false;
  });

  // ---------------------------------------------------------------- 手机投影
  /** 从网卡地址里挑最像"局域网"的那个：192.168 > 10 > 172.16-31 > 其他。
   *  169.254 是自动分配地址（DHCP 没拿到），手机上基本连不通，排最后。 */
  function pickLanIp(list) {
    const ip4 = (list || []).filter((a) => /^\d{1,3}(\.\d{1,3}){3}$/.test(String(a)));
    const score = (ip) => {
      if (ip.startsWith('192.168.')) return 4;
      if (ip.startsWith('10.')) return 3;
      if (/^172\.(1[6-9]|2\d|3[01])\./.test(ip)) return 2;
      if (ip.startsWith('169.254.')) return 0;
      return 1;
    };
    return ip4.slice().sort((a, b) => score(b) - score(a))[0] || '';
  }

  /** 投影房间标识。用户配了房间号就沿用（手机和电脑进同一间），没配就给个本机默认的。
   *  手机上只带这个哈希，不带明文房间号和口令 —— 扫到码能进，但也就仅此而已。 */
  function mobileRoomKey() {
    const cfg = settings.room || {};
    return roomKeyOf(String(cfg.roomId || '').trim() || 'aquamap-local', cfg.pass || '');
  }

  // 手机是另一台设备，必须走局域网地址。Fork 的 loopback 是给 SakuraFrp 等
  // 本机隧道用的；这里不能绕过用户的监听范围设置偷偷改成 0.0.0.0。
  const MOBILE_NEEDS_LAN = '手机投影需要手机能访问这台电脑：请先到「设置 → 联机房间 → 监听范围」选择「局域网 / EasyTier（所有网卡）」，再打开手机投影。';
  const mobileBoundToLoopback = (st) => /^(127\.|::1$|localhost$)/i.test(String((st && st.host) || ''));

  ipcMain.handle('mobile:info', async () => {
    // 服务端没跑就先拉起来。手机连不上时用户只会看到"网页打不开"，
    // 那种错误没人能自己想到"原来是电脑上的服务端没开"。
    if (!localServer.running()) {
      if (settings.serverListen === 'loopback') return { ok: false, error: MOBILE_NEEDS_LAN };
      const r = await localServer.start({ port: settings.serverPort, host: listenHost(settings.serverListen) });
      if (!r.ok) return { ok: false, error: r.error || '本机服务端启动失败' };
      try { broadcast({ server: r.state }); } catch {}
    }
    const st = localServer.state();
    if (mobileBoundToLoopback(st)) return { ok: false, error: MOBILE_NEEDS_LAN, port: st.port, host: st.host };
    const ip = pickLanIp(st.lan);
    const key = mobileRoomKey();
    const nick = String((settings.room && settings.room.nick) || '').trim() || '电脑';
    const url = ip
      ? `http://${ip}:${st.port}/m/?k=${encodeURIComponent(key)}&n=${encodeURIComponent(nick)}`
      : '';

    let qr = '';
    if (url && QRCode) {
      try {
        qr = await QRCode.toString(url, { type: 'svg', margin: 1, width: 220, errorCorrectionLevel: 'M' });
      } catch { qr = ''; }
    }

    const roomCfg = settings.room || {};
    const snap = room ? room.snapshot() : null;
    const target = roomCfg.enabled ? parseServer(roomCfg.url, Number(roomCfg.port) || undefined) : null;
    const localTarget = !target || /^(127\.0\.0\.1|localhost)$/i.test(String(target.host || ''));
    return {
      ok: !!url,
      error: url ? '' : '没找到局域网地址（电脑是不是没连 WiFi / 网线？）',
      url, qr, ip, port: st.port, roomKey: key,
      lan: st.lan || [],
      room: {
        enabled: !!roomCfg.enabled,
        status: (snap && snap.status) || 'off',
        peers: (snap && Array.isArray(snap.peers) ? snap.peers.length : 0),
        local: localTarget,
        target: roomCfg.enabled ? roomTargetText(roomCfg) : '',
      },
    };
  });

  /**
   * 把联机切到本机服务端。
   *
   * 投影最常见的失败不是二维码扫不出来，而是"手机上只有地图、没有位置"——
   * 因为用户压根没开联机，电脑不在任何房间里，服务端自然没有位置可转发。
   * 打开手机投影时渲染层会自动调这一步（用户 2026-12-23：取消原来那个手动按钮）：
   * 开本机服务端 + 电脑连进去 + 手机跟着进同一间。
   */
  ipcMain.handle('mobile:use-local', async () => {
    if (!localServer.running()) {
      if (settings.serverListen === 'loopback') return { ok: false, error: MOBILE_NEEDS_LAN };
      const r = await localServer.start({ port: settings.serverPort, host: listenHost(settings.serverListen) });
      if (!r.ok) return { ok: false, error: r.error || '本机服务端启动失败' };
    }
    if (mobileBoundToLoopback(localServer.state())) return { ok: false, error: MOBILE_NEEDS_LAN };
    const port = localServer.state().port;
    settings.room = settings.room || {};
    settings.room.enabled = true;
    settings.room.url = '127.0.0.1';
    settings.room.port = port;
    if (!String(settings.room.roomId || '').trim()) settings.room.roomId = 'aquamap-local';
    if (!String(settings.room.nick || '').trim()) settings.room.nick = '电脑';
    saveSettings();
    const on = syncRoom();
    appLog(`[手机] 本机联机（端口 ${port}）：${on ? '已启用' : '未启用'}`);
    broadcast({ roomAt: Date.now() });
    return { ok: true, port, roomId: settings.room.roomId };
  });

  /**
   * 关掉本机服务端（投影弹窗里那个红按钮）。
   *
   * 顺手把"连本机的联机"一起断掉：服务端都没了，RoomClient 只会一直重连失败，
   * 界面上那个房间状态就永远红着 —— 那不是用户点这个按钮想要的结果。
   * 连**外部**服务器的联机不动：停本机 8787 跟它没关系。
   */
  ipcMain.handle('mobile:stop', async () => {
    const cfg = settings.room || {};
    const target = cfg.enabled ? parseServer(cfg.url, Number(cfg.port) || undefined) : null;
    const isLocal = !!target && /^(127\.0\.0\.1|localhost)$/i.test(String(target.host || ''));
    const st = await localServer.stop();
    appLog(`[手机] 手动关闭服务端${isLocal ? '，本机联机一并断开' : ''}`);
    if (isLocal) {
      settings.room = settings.room || {};
      settings.room.enabled = false;
      saveSettings();
      syncRoom();
    }
    broadcast({ server: st, roomAt: Date.now() });
    return { ok: true, server: st, roomOff: isLocal };
  });

  // 手机端要显示的标记：任务点（渲染层算好推过来）+ 右键标点（主进程自己就有 state.rightPin）。
  // 缓存一份任务点，这样右键标点变了也能带着任务点一起重推（不然手机上任务点会闪没）。
  let mobileMarks = { map: '', items: [] };

  function pushMarksToMobile() {
    const rp = state.rightPin;
    const pin = rp && Number.isFinite(rp.x) && Number.isFinite(rp.z)
      ? { x: rp.x, z: rp.z, path: Array.isArray(rp.path) ? rp.path.slice(-80) : [] }
      : null;
    return localServer.setMarks({ map: mobileMarks.map, items: mobileMarks.items, pin });
  }

  ipcMain.handle('mobile:marks', (_e, data) => {
    if (!data || typeof data !== 'object') return false;
    mobileMarks = {
      map: typeof data.map === 'string' ? data.map : '',
      items: Array.isArray(data.items) ? data.items : [],
    };
    return pushMarksToMobile();
  });
  // 收集清单：地图底部窗口和 OCR 查价浮窗共用这一份口径（见 collectList / needsOfItem）
  ipcMain.handle('collect:list', (_e, mode) => collectList(isMode(mode) ? mode : currentGameMode()));
  ipcMain.handle('collect:group', (_e, groupId) => {
    noteEconUsed();
    return collectGroupItems(groupId);
  });
  ipcMain.handle('collect:set', (_e, msg) => {
    if (!msg || !msg.id) return null;
    const m = isMode(msg.mode) ? msg.mode : currentGameMode();
    settings.collectCounts = settings.collectCounts || { regular: {}, pve: {}, pvps: {} };
    settings.collectCounts[m] = settings.collectCounts[m] || {};
    const id = String(msg.id);
    const row = settings.collectCounts[m][id] = settings.collectCounts[m][id] || {};
    if (msg.field === 'have' || msg.field === 'firHave') {
      // delta=增量：主进程原子累加，避免两个窗口各自读旧值 +1 导致长按丢步/不同步
      const cur = Math.max(0, Number(row[msg.field]) || 0);
      if (msg.delta === true) {
        const d = Math.round(Number(msg.value) || 0);
        row[msg.field] = Math.max(0, Math.min(9999, cur + d));
      } else {
        row[msg.field] = Math.max(0, Math.min(9999, Math.round(Number(msg.value) || 0)));
      }
    } else if (msg.field === 'done') {
      row.done = !!msg.value;
    } else {
      return null;
    }
    saveSettings();
    // 数量只记一份，两边要实时对上（用户 2026-12-17）：
    //   - OCR 浮窗正开着同一件物品：重发一份新数量（浮窗自己重绘）；
    //   - 改数量的是 OCR 浮窗（不是主窗口）：通知主窗口的「收集」页立刻刷新（之前漏了这条，浮窗点 +/- 收集页不动）。
    try { refreshOcrNeeds(); } catch {}
    const fromOcr = !!(ocrPriceWin && !ocrPriceWin.isDestroyed() && _e && _e.sender === ocrPriceWin.webContents);
    if (fromOcr && mainWin && !mainWin.isDestroyed()) {
      try { mainWin.webContents.send('collect:changed', { mode: m }); } catch {}
    }
    return collectList(m);
  });
  ipcMain.handle('map:list', () => mapsData.listMaps());
  ipcMain.handle('map:select', (_e, { key, id }) => {
    const detail = key ? mapsData.getByKey(key) : mapsData.getById(id);
    if (detail) {
      // 手动换图：上一张图的定位/轨迹在新图上没有意义（否则会出现横穿地图的假路线）
      const changed = detail.id !== state.mapId;
      broadcast({
        mapId: detail.id, mapKey: detail.key, floor: 'auto', lastMapSource: 'manual',
        ...(changed ? { trail: [], position: null, quaternion: null, headingDeg: null, positionAt: null, lastFile: null } : {}),
      });
    }
    return state;
  });
  /**
   * 资料库「在地图上查看」：{id, x, z} -> 叫出主窗口、换到那张图、把视野对准这个点。
   * 渲染层收到 map:focus 后自己决定"先等图加载完再聚焦"（切图是异步的）。
   */
  ipcMain.handle('map:goto', (_e, sel) => {
    const detail = sel && sel.id ? mapsData.getById(sel.id) : null;
    if (!detail) return null;
    focusMainWindow();
    const changed = detail.id !== state.mapId;
    broadcast({
      mapId: detail.id, mapKey: detail.key, floor: 'auto', lastMapSource: 'manual',
      ...(changed ? { trail: [], position: null, quaternion: null, headingDeg: null, positionAt: null, lastFile: null } : {}),
    });
    const x = Number(sel.x);
    const z = Number(sel.z);
    if (Number.isFinite(x) && Number.isFinite(z) && mainWin && !mainWin.isDestroyed()) {
      const payload = { mapId: detail.id, x, z };
      const send = () => { try { mainWin.webContents.send('map:focus', payload); } catch {} };
      if (mainWin.webContents.isLoading()) mainWin.webContents.once('did-finish-load', send);
      else send();
      appLog(`[跳转] 定位到 ${detail.name}（${Math.round(x)}, ${Math.round(z)}）`);
    }
    return state;
  });
  ipcMain.handle('floor:set', (_e, floor) => { broadcast({ floor }); return state; });
  // 右键标点：主窗口是发起方，写进 state 再广播 —— 雷达窗口会拿到同一个点，
  // 两个窗口的 MapView 都画「人 → 点」连线（用户 2026-11-14）。
  ipcMain.handle('right-pin:set', (_e, pin) => {
    // 右键路径：{x,z} 兼容单点，{path:[{x,z},…]} 是连续标点。
    const raw = pin && Array.isArray(pin.path) ? pin.path : (pin ? [pin] : []);
    const path = raw
      .filter((p) => p && Number.isFinite(p.x) && Number.isFinite(p.z))
      .map((p) => ({ x: p.x, z: p.z }))
      .slice(-200);
    state.rightPin = path.length
      ? { x: path[path.length - 1].x, z: path[path.length - 1].z, path }
      : null;
    broadcast({});
    // 手机端也要看到这条标点路径（低频，走 HTTP 轮询；见 server.js 的 setMarks）
    try { pushMarksToMobile(); } catch {}
    // 走房间 pin 协议广播给所有队友（含手机）：这样房间内其他人也能看到电脑的右键标点。
    // 和手机长按走同一条协议，只是带 path（连续多点）和 from:'pc'。
    try {
      if (room && room.sendPin) {
        if (path.length) {
          room.sendPin({ map: state.mapId, x: path[path.length - 1].x, z: path[path.length - 1].z, path, from: 'pc' });
        } else {
          room.sendPin({ map: state.mapId, clear: true });
        }
      }
    } catch {}
    return true;
  });
  ipcMain.handle('mini:toggle', () => toggleMiniVisible());
  // 日志目录探测（用户 2026-12-02）：设置页那条红字唯一的数据来源。
  //
  // **以前这个 handler 根本不存在** —— preload 里写着 invoke('path:probe-logs')，
  // 主进程没注册，invoke 直接 reject，渲染层 catch 之后当成 {exists:false}，
  // 于是不管用户填什么路径，界面永远亮着「游戏日志目录错误或为空」。
  // 这就是「为什么显示 游戏日志目录错误或为空」的真凶。
  //
  // 返回：exists（路径本身在不在）/ hasSessions（里面有没有 log_ 会话目录）/
  //       fixed（选错层级时应该改成的那个目录，给界面提示用）。
  ipcMain.handle('path:probe-logs', (_e, p) => {
    const io = dirIo;   // 注入点：单测里换成假目录树（和 fixLogsPath 一个路数）
    const cur = String(p == null ? '' : p).trim();
    if (!cur) return { exists: false, hasSessions: false, fixed: null };
    let exists = false;
    try { exists = fs.existsSync(cur) && fs.statSync(cur).isDirectory(); } catch { exists = false; }
    if (!exists) return { exists: false, hasSessions: false, fixed: null };
    const hit = resolveLogsRoot(cur, io);
    if (hit && hit.dir === cur) return { exists: true, hasSessions: true, fixed: null };
    // 选错了层级（游戏根 / build）：把正确的那一层回给界面，别让用户自己猜
    return { exists: true, hasSessions: false, fixed: hit ? hit.dir : null };
  });
  // 「自动获取」按钮（用户 2026-12-23）：立刻探测一次游戏日志目录。
  // 成功 → 写入 logsPath 并保持自动获取开启；失败 → 自动关闭开关并如实回报。
  ipcMain.handle('logs:auto-detect', () => {
    let det = { logsPath: null, screenshotsPath: null };
    try { det = detectGameDirs(); } catch (e) { appLog('[日志] 自动获取探测出错：' + ((e && e.message) || e)); }
    const r = applyAutoLogsDetect(det, '手动自动获取');
    saveSettings();
    syncWatchers();
    broadcast({});
    return { ok: r.ok, path: settings.logsPath || '', autoLogsPath: settings.autoLogsPath !== false };
  });
  // 大地图（用户 2026-11-23）
  ipcMain.handle('bigmap:toggle', () => toggleBigMap(false));   // 顶栏按钮：不在局内也允许（用户主动点的）
  // Esc / Tab / 浮层关闭按钮：走同一套收起逻辑（常驻模式只 hide，下次 show 才 11ms）
  // 快捷键打开的大地图，关掉后把焦点还给游戏（用户 2026-12-07）
  ipcMain.handle('bigmap:close', () => {
    const openedByHotkey = bigmapOpenedByHotkey;
    bigmapOpenedByHotkey = false;
    dismissBigMap('Esc', { restoreFocus: openedByHotkey });
    return false;
  });
  // 雷达大小快捷键（用户 2026-11-23）：改键后立刻重注册
  ipcMain.handle('mini:set-size-hotkeys', (_e, patch) => {
    const p = patch || {};
    if (p.up != null) applyHotkey('miniSizeUpHotkey', p.up, '=', () => { resizeMiniBy(-1); });
    if (p.down != null) applyHotkey('miniSizeDownHotkey', p.down, '-', () => { resizeMiniBy(1); });
    return { up: settings.miniSizeUpHotkey, down: settings.miniSizeDownHotkey };
  });
  ipcMain.handle('bigmap:set-hotkey', (_e, input) => {
    const info = applyHotkey('bigMapHotkey', input, 'F7', (o) => { toggleBigMap(true, o); });
    try { broadcast({ bigMapHotkey: info }); } catch {}
    return info;
  });
  ipcMain.handle('mini:resize-by', (_e, deltaY) => resizeMiniBy(deltaY));
  // 主界面「三狗报告」按钮：强制拉一次（不走 5 分钟缓存），把原始上报交给渲染层
  ipcMain.handle('goon:reports', async () => {
    const c = await refreshGoon(true);
    // 用当前显示的地图算一遍命中（弹窗里要标黄"你这张图"那几行）。
    // 手动查看不弹提醒、不写 goonAlertedRaid —— 用户只是点了下按钮，不代表在匹配。
    const cur = state.mapId ? mapsData.getById(state.mapId) : null;
    const mapKey = cur ? cur.key : null;
    const a = pickGoonAlert(c.reports, mapKey);
    return { at: c.at, error: c.error || null, ...a, mapName: cur ? cur.name : null };
  });
  ipcMain.handle('mini:ensure', () => {
    autoMiniOpened = false; // 同上：手动叫出来的，局末不替用户关
    settings.miniVisible = true;
    saveSettings();
    createMiniWindow('ensure');
    return miniStatus();
  });
  ipcMain.handle('mini:opacity', (_e, opacity) => {
    if (!miniAlive()) return;
    const o = Number(opacity);
    if (!Number.isFinite(o)) return;
    // 永不全透明：setOpacity(0) 会让窗口"看着消失"但仍吃掉鼠标点击
    miniWin.setOpacity(Math.max(0.2, Math.min(1, o)));
  });
  // 拖动小地图（移动窗口本身，不是平移地图）
  // Ctrl + 拖动：平移圆盘里的地图（不动窗口）；返回按下时的光标位置作为换算基准
  ipcMain.handle('mini:drag-start', () => startMiniDrag());
  ipcMain.handle('mini:drag-end', () => { stopMiniDrag('release'); return settings.miniPos || null; });
  ipcMain.handle('mini:pan-start', () => startMiniPan());
  ipcMain.handle('mini:pan-end', () => { stopMiniPan('release'); return true; });
  // 渲染层诊断（现在也并进 userData/app.log，带 [mini] 前缀）：记按下时看到的修饰键状态，
  // 万一"Ctrl 拖不动"能一眼看出是 ctrlKey 没送到、还是平移本身没生效
  ipcMain.handle('mini:probe', () => true);
  // 诊断用：直接问 Windows"Ctrl 现在是不是按着的"（渲染层拿到的 ctrlKey 实测可能是 false）
  ipcMain.handle('mini:ctrl-state', async () => {
    const real = await ctrlKeyDown();
    if (real !== null) return real;
    // 助手不可用：退回一次性查询（慢，但只是个诊断/保底路径）
    return new Promise((resolve) => {
      try {
        require('child_process').execFile('powershell', [
          '-NoProfile', '-NonInteractive', '-Command',
          'Add-Type -AssemblyName System.Windows.Forms; ' +
          'if ([System.Windows.Forms.Control]::ModifierKeys -band [System.Windows.Forms.Keys]::Control) { "1" } else { "0" }',
        ], { timeout: 4000, stdio: ['ignore', 'pipe', 'ignore'] }, (err, stdout) => resolve(err ? null : String(stdout).trim() === '1'));
      } catch { resolve(null); }
    });
  });
  ipcMain.handle('mini:status', () => miniStatus());
  // 点击穿透开关（写配置）；锁定期间由主进程轮询光标，悬停"解锁"小块时临时恢复交互
  ipcMain.handle('mini:click-through', (_e, on) => {
    settings.miniClickThrough = !!on;
    saveSettings();
    applyMiniClickThrough();
    broadcastMiniStatus();
    broadcast({});
    return miniStatus();
  });
  // 渲染层上报"解锁"小块位置（用于锁定时命中判定）
  ipcMain.on('mini:unlock-rect', (_e, rect) => {
    if (rect && Number.isFinite(rect.x) && Number.isFinite(rect.y)) {
      miniUnlockRect = { x: rect.x, y: rect.y, w: rect.w, h: rect.h };
      // 真实矩形变了就重裁一次窗口形状（不透明窗口下按钮区域要精确贴合）
    }
  });
  // 右上角「人居中」按钮的位置：和上面完全同一套，渲染层量 DOM 报上来
  ipcMain.on('mini:center-rect', (_e, rect) => {
    if (!rect || !Number.isFinite(rect.x) || !Number.isFinite(rect.y)) return;
    miniCenterRect = { x: rect.x, y: rect.y, w: rect.w, h: rect.h };
  });
  // 渲染层活动（指针进入/按下）时刷新窗口：透明窗口被点击后偶发停止重绘
  ipcMain.handle('mini:ping', () => {
    miniReassert();
    if (miniAlive()) { try { miniWin.webContents.invalidate(); } catch {} }
    return miniStatus();
  });
  // ---- 截图添加任务 ----
  ipcMain.handle('quest-shot:start', (_e, mode) => questShotStart(mode));
  ipcMain.handle('quest-shot:stop', () => questShotStop());
  ipcMain.handle('quest-shot:state', () => questShotSnapshot());
  ipcMain.handle('quest-shot:remove', (_e, name) => {
    if (questShot) {
      const i = questShot.files.findIndex((f) => f.name === name);
      if (i >= 0) {
        try { fs.unlinkSync(questShot.files[i].path); } catch {}
        questShot.files.splice(i, 1);
      }
    }
    return questShotSnapshot();
  });
  ipcMain.handle('quest-shot:ocr', async () => questShotRecognize());
  // 「通过截图识别截图目录」（用户 2026-12-17）：传 dataURL 图片，返回 { ok, dir, exists }
  ipcMain.handle('shot-path:ocr', (_e, dataUrl) => recognizeShotPath(dataUrl));
  // 弹窗里「读取剪贴板」按钮：直接取系统剪贴板里的图片（不依赖页面焦点/粘贴事件）
  ipcMain.handle('shot-path:clipboard-image', () => {
    try {
      const img = clipboard.readImage();
      if (!img || img.isEmpty()) return { ok: false, error: '剪贴板里没有图片，先在游戏里按 PrintScreen 截图' };
      return { ok: true, dataUrl: img.toDataURL() };
    } catch (e) {
      return { ok: false, error: '读取剪贴板失败：' + ((e && e.message) || e) };
    }
  });
  // 「日志识别任务」开关 / 设置页「重新读取」按钮：立刻重扫一次并返回当前快照（渲染层也会收到广播）。
  // **只有「重新读取」传 `{all:true}`**（用户 2026-12-11：「读取目录下的所有日志，而不是最近 40 条」）；
  // 打开开关那条路不传，仍然只读最近 12 个 —— 它会在每次启动时跑，全读等于把几个月前的
  // "接取"重新灌进任务栏（用户报过"战争迷雾根本没这个任务却被勾上"）。
  ipcMain.handle('quest:log-sync', (_e, msg) => {
    scanQuestLogHistory({ all: !!(msg && msg.all) });
    return questLogProgress;
  });
  /**
   * 转生切点（用户 2026-11-22）：把某个模式"上一世"的日志通知作废。
   *
   * 两条路，用户自己选：
   *   - 默认（`deleteFiles` 不给）= **只读取转生后的**：只写切点，一个文件都不动；
   *   - `deleteFiles: true` = **删除转生前的日志**：把整段都在切点之前的会话文件夹删掉
   *     （跨切点的会话保留 —— 那种删了会连带删掉这一世的通知，而且软件按切点过滤已经够用）。
   *
   * @param {{mode?:string, at?:number|null, deleteFiles?:boolean}} msg
   */
  ipcMain.handle('quest:log-cutoff', (_e, msg) => {
    const mode = msg && ['regular', 'pve', 'pvps'].includes(msg.mode) ? msg.mode : null;
    if (!mode) return { ok: false, error: '模式不合法' };
    if (!settings.quests) settings.quests = {};
    if (!settings.quests.logCutoff || typeof settings.quests.logCutoff !== 'object') settings.quests.logCutoff = {};
    if (!settings.quests.prestigeDenied || typeof settings.quests.prestigeDenied !== 'object') settings.quests.prestigeDenied = {};
    const at = Number(msg.at);
    const valid = Number.isFinite(at) && at > 0;
    let deleted = 0;
    if (valid && msg && msg.deleteFiles) {
      const current = logWatcher && logWatcher.currentDir ? logWatcher.currentDir.full : null;
      deleted = deleteSessionsBefore(settings.logsPath, at, { skip: current, log: (m) => appLog(m) }).deleted;
      if (logWatcher) logWatcher.dirCache = null;   // 目录变了，缓存作废
    }
    if (valid) {
      settings.quests.logCutoff[mode] = at;
      settings.quests.logCutoffDir = settings.logsPath || '';
      // 重新设置转生：清掉否认记录，才谈得上"重新设置后自动弹窗还能再回来"（用户 2026-12-02）
      delete settings.quests.prestigeDenied[mode];
    } else {
      delete settings.quests.logCutoff[mode];
      // 三个模式都撤销时，目录标记也要删掉，否则下次启动白清一次
      if (!Object.keys(settings.quests.logCutoff).length) delete settings.quests.logCutoffDir;
    }
    saveSettings();
    // **清掉切点前的内存事件**（用户 2026-11-30：不管选「只读取转生后」还是「删除转生前」，
    // 勾选 / 已完成 / 失败 都该清空）。光设 cutoff 不够 —— rebuildQuestLogProgress 只重算
    // done/failed，渲染层的 quest.checked 是用户点出来的，不跟着日志走，必须显式通知它清。
    let removed = 0;
    if (valid) {
      const beforeCount = questLogEvents.length;
      questLogEvents = questLogEvents.filter((ev) => {
        let t = Number(ev.dt) > 0 ? Number(ev.dt) : 0;
        if (!t && ev.session) {
          try {
            const ses = sessionDirTime(ev.session);
            if (ses && ses.timestamp) t = ses.timestamp;
          } catch {}
        }
        return !(t > 0 && t < at);
      });
      removed = beforeCount - questLogEvents.length;
    }
    // 先广播 questReset（让渲染层记下 mode@at），再重算快照 —— 反了会连弹两次提示（用户 2026-12-02）
    if (valid) {
      try { broadcast({ questReset: { mode, at, removed } }); } catch {}
    }
    rebuildQuestLogProgress();
    appLog(`[任务] 转生切点（${mode}）：${valid ? '设为 ' + new Date(at).toISOString() : '已撤销'}`
      + (removed ? `，清掉 ${removed} 条转生前事件` : '')
      + (deleted ? `，删除 ${deleted} 个转生前的会话目录` : ''));
    return { ok: true, cutoff: settings.quests.logCutoff[mode] || null, deleted, removed };
  });
  /**
   * 「我没转生」（用户 2026-12-02）：软件判断错了。
   * 撤销该模式的切点 + 记住这次否认（prestigeDenied[mode] = 转生时刻），
   * 同一个转生时刻以后不再自动弹窗；prestigeDenied 随进度快照下发到每个模式。
   */
  ipcMain.handle('quest:prestige-deny', (_e, msg) => {
    const mode = msg && ['regular', 'pve', 'pvps'].includes(msg.mode) ? msg.mode : null;
    if (!mode) return { ok: false, error: '模式不合法' };
    const at = Number(msg.at);
    if (!Number.isFinite(at) || at <= 0) return { ok: false, error: '时间不合法' };
    if (!settings.quests) settings.quests = {};
    if (!settings.quests.prestigeDenied || typeof settings.quests.prestigeDenied !== 'object') settings.quests.prestigeDenied = {};
    settings.quests.prestigeDenied[mode] = at;
    if (settings.quests.logCutoff) delete settings.quests.logCutoff[mode];
    if (settings.quests.logCutoff && !Object.keys(settings.quests.logCutoff).length) delete settings.quests.logCutoffDir;
    if (settings.quests.cutoffSeen) delete settings.quests.cutoffSeen[mode];
    pendingCutoffClear = true;
    saveSettings();
    try { rebuildQuestLogProgress(); } catch {}
    appLog(`[任务] 用户否认转生（${mode}）：${new Date(at).toISOString()}，已撤销切点`);
    return { ok: true };
  });
  // 清空**全部**任务状态（用户 2026-11-28）：不只是"已勾选"，连日志识别出来的
  // 已完成/不想做/失败也一起清。只清渲染层的 Set 没用 —— 下一次 rebuildQuestLogProgress
  // 会从 questLogEvents 把 done/failed 重新灌回来，所以必须从事件源清。
  ipcMain.handle('quest:clear-all', () => {
    questLogEvents = [];
    questLogSeen.clear();
    try { rebuildQuestLogProgress(); } catch (e) { appLog('[任务] 清空后重建失败：' + ((e && e.message) || e)); }
    appLog('[任务] 用户清空了全部任务状态（勾选 + 完成 + 失败 + 日志事件）');
    return { ok: true };
  });

  ipcMain.handle('util:pick-screenshot', async () => {
    const r = await dialog.showOpenDialog(mainWin, {
      properties: ['openFile'], filters: [{ name: 'Screenshots', extensions: ['png'] }],
    });
    if (r.canceled || !r.filePaths[0]) return null;
    const name = path.basename(r.filePaths[0]);
    const parsed = require('./src/parsers').parseScreenshotFilename(name);
    if (!parsed) {
      const keyName = keyDisplayName((settings && settings.autoShot && settings.autoShot.key) || 'PrintScreen');
      return { error: `文件名中未找到坐标信息，请使用游戏内截图键（当前设置为 ${keyName}）生成的截图` };
    }
    applyPosition({ ...parsed, at: Date.now() });
    return parsed;
  });
  // 设置页的"游戏日志目录 / 截图目录"：直接弹系统文件夹选择框。
  // 只选目录（properties: openDirectory），不碰文件；选完由渲染层填进输入框，点「保存」才落盘。
  ipcMain.handle('util:pick-folder', async (_e, opts) => {
    const title = opts && typeof opts.title === 'string' ? opts.title.slice(0, 80) : '选择文件夹';
    const def = opts && typeof opts.defaultPath === 'string' ? opts.defaultPath.trim() : '';
    let defaultPath = null;
    if (def) {
      try { if (fs.statSync(def).isDirectory()) defaultPath = def; } catch {}
    }
    const r = await dialog.showOpenDialog(mainWin, {
      title,
      properties: ['openDirectory', 'createDirectory'],
      ...(defaultPath ? { defaultPath } : {}),
    });
    if (r.canceled || !r.filePaths[0]) return null;
    return { path: r.filePaths[0] };
  });
  // 在资源管理器里打开某个目录（设置页那两个「打开文件夹」按钮）。
  // 只认确实存在的路径：目录 -> 用系统默认方式打开，文件 -> 选中它。
  ipcMain.handle('util:open-path', (_e, p) => {
    const target = String(p || '').trim();
    if (!target) return { error: '路径是空的：先点「选择文件夹…」选一个目录' };
    let st = null;
    try { st = fs.statSync(target); } catch { return { error: `目录不存在：${target}` }; }
    if (st.isDirectory()) {
      shell.openPath(target).then((err) => { if (err) appLog(`[打开] 无法打开 ${target}：${err}`); }).catch(() => {});
      return { ok: true };
    }
    if (st.isFile()) { shell.showItemInFolder(target); return { ok: true }; }
    return { error: '这个路径打不开' };
  });
  // 任务详情卡里的"打开 Wiki"：只放行 https，其它一律忽略
  ipcMain.handle('util:open-external', (_e, url) => {
    const u = String(url || '');
    if (!/^https:\/\//i.test(u)) return false;
    shell.openExternal(u).catch(() => {});
    return true;
  });
  // 沙箱故障横幅上的「打开诊断」（用户 2026-12-01）：直接打开**最新那份归档**，
  // 让用户不用去 ProgramData 里翻 4 位数字的文件名。没有归档就打开 userData 本身。
  ipcMain.handle('diag:open', () => {
    const root = path.join(USER_DATA_DIR, 'diagnostics');
    let target = root;
    try {
      const latest = fs.readdirSync(root, { withFileTypes: true })
        .filter((e) => e.isDirectory() && /^\d{8}-\d{6}(-\d+)?$/.test(e.name))
        .map((e) => e.name).sort().pop();
      if (latest) target = path.join(root, latest);
    } catch {}
    try {
      const st = fs.statSync(target);
      if (st.isDirectory()) {
        shell.openPath(target).then((err) => { if (err) appLog(`[诊断] 无法打开诊断目录 ${target}：${err}`); }).catch(() => {});
        return { ok: true, path: target };
      }
    } catch {}
    // 还没有归档（第一次就黑屏）：退而求其次打开数据目录，至少用户能找到 app.log
    const fallback = USER_DATA_DIR;
    shell.openPath(fallback).then((err) => { if (err) appLog(`[诊断] 无法打开 ${fallback}：${err}`); }).catch(() => {});
    return { ok: true, path: fallback, fallback: true };
  });

  // ---- GPU 只读状态（用户 2026-12-21）：设置页显示，行为不变 ----
  ipcMain.handle('gpu:status', () => gpuStatusState());
  ipcMain.handle('gpu:refresh', async () => {
    try {
      const info = await app.getGPUInfo('complete');
      if (info) {
        if (!gpuInfoSettled) settleGpuInfo(info);
        else {
          gpuLastInfo = info;
          const impl = String(((info.auxAttributes) || {}).glImplementationParts || '');
          if (impl) gpuImpl = impl;
        }
      }
      // 点「刷新」时按当前合成状态重算一次，别停在启动早期的误判上（用户 2026-12-23）
      if (!gpuSoftwareMode) {
        const comp = gpuCompositingNow();
        const hw = comp === 'enabled' || comp === 'enabled_force';
        const sw = /software|disabled/i.test(comp);
        if (hw || sw) {
          const kind = hw ? 'hardware' : 'software';
          if (gpuMonitorLast !== kind) setGpuMonitorTransition(kind, '手动刷新');
          else gpuSoftwareRender = !hw;
        }
      }
    } catch {}
    gpuStatusLastCheck = Date.now();
    return pushGpuStatus();
  });

  // ---- 自动更新（用户 2026-12-01）----
  // 三条 IPC 分别对应"查 / 装 / 问进度"。查询是幂等的，装是一次性的（装完进程要退出）。
  ipcMain.handle('update:check', async (_e, opts) => {
    const force = !!(opts && opts.force);
    return checkForUpdates({ force, manual: true });
  });
  ipcMain.handle('update:download', async () => downloadUpdate());
  ipcMain.handle('update:apply', async () => applyUpdateAndRestart());
  ipcMain.handle('update:status', () => updateState());
  // "打开下载页"：用户想手动下载时用（比如自动替换失败、或者他就是想自己看看）
  ipcMain.handle('update:open-page', () => {
    const url = (update.release && update.release.pageUrl) || UPDATE_PAGE;
    try { shell.openExternal(url); return { ok: true, url }; } catch { return { ok: false }; }
  });
  // 手动标注：独立文件（不塞进 settings.json），写入做 500ms 防抖
  ipcMain.handle('annotations:get', () => annotations.get());
  ipcMain.handle('annotations:set', (_e, data) => {
    const next = annotations.set(data);
    clearTimeout(annoSaveTimer);
    annoSaveTimer = setTimeout(() => {
      annotations.save(ANNOTATIONS_FILE);
      const st = annotations.stats();
      appLog(`[标注] 已保存：${st.maps} 张图，${st.strokes} 笔手绘，${st.points} 个标点`);
    }, 500);
    // 标注变了要让小地图知道：雷达只在收到这个时间戳变化时才去重取（不做每秒 IPC）
    broadcast({ annosAt: Date.now() });
    return next;
  });
  ipcMain.handle('view:sync', (_e, viewport) => {
    // 主图视口 -> 小地图
    if (miniWin && !miniWin.isDestroyed()) {
      miniWin.webContents.send('viewport:sync', viewport);
    }
  });
  ipcMain.handle('state:sync-mini', () => state);
  ipcMain.on('mini:resize', (_e, scale) => {
    // 老接口（scale 1.0 = 240px）保留：换算成 miniSize 后走同一条路，避免两套尺寸互相打架
    settings = { ...settings, miniSize: clampMiniSize(240 * (Number(scale) || 1)) };
    saveSettings();
    if (miniAlive()) applyMiniSize();
    broadcastMiniStatus();
  });
}

// ---------------------------------------------------------------------------
// Watchers
// ---------------------------------------------------------------------------
let logWatcher = null;
let shotWatcher = null;

// ---------------------------------------------------------------------------
// 「按了 5 次截图键，但一张截图都没收到」提示（用户 2026-12-17）：
// 截图目录选错时截图键按了也白按。连续按 5 次截图键、且软件从来没收到过任何新截图
// （不管有没有解析出坐标 —— 只要收到过截图就永远不提示）→ 弹窗问要不要用
// 「通过截图识别地址」自动认截图目录。本次运行只提示一次。
// ---------------------------------------------------------------------------
const SHOT_KEY_PROMPT_AT = 5;
let shotKeyPressCount = 0;        // 启动以来按了几次截图键
let shotKeyHeldKeycode = null;    // 按住不放时系统重复 keydown 只算一次
let shotEverReceived = false;     // 收到过任何一张新截图（或目录里本来就有游戏截图）
let shotPathPromptShown = false;  // 本次运行只提示一次

/** DOM 的 e.code（如 KeyP / Digit1 / F12 / PrintScreen）→ uiohook 键码 */
function uiohookKeyOfCode(domCode) {
  if (!uiohook || !uiohook.UiohookKey) return null;
  const K = uiohook.UiohookKey;
  const code = String(domCode || '');
  if (!code) return null;
  if (code === 'PrintScreen') return K.PrintScreen;
  if (/^F\d{1,2}$/.test(code)) return K[code];
  if (/^Key[A-Z]$/.test(code)) return K[code.slice(3)];
  if (/^Digit[0-9]$/.test(code)) return K[code.slice(5)];
  if (/^Numpad[0-9]$/.test(code)) return K[code];
  const named = {
    Enter: 'Enter', Escape: 'Escape', Space: 'Space', Tab: 'Tab', Backspace: 'Backspace',
    CapsLock: 'CapsLock', Insert: 'Insert', Delete: 'Delete', Home: 'Home', End: 'End',
    PageUp: 'PageUp', PageDown: 'PageDown',
    ArrowLeft: 'ArrowLeft', ArrowUp: 'ArrowUp', ArrowRight: 'ArrowRight', ArrowDown: 'ArrowDown',
    Semicolon: 'Semicolon', Equal: 'Equal', Comma: 'Comma', Minus: 'Minus', Period: 'Period',
    Slash: 'Slash', Backquote: 'Backquote', BracketLeft: 'BracketLeft', Backslash: 'Backslash',
    BracketRight: 'BracketRight', Quote: 'Quote',
    NumpadAdd: 'NumpadAdd', NumpadSubtract: 'NumpadSubtract', NumpadMultiply: 'NumpadMultiply',
    NumpadDivide: 'NumpadDivide', NumpadDecimal: 'NumpadDecimal', NumpadEnter: 'NumpadEnter',
  }[code];
  return named && K[named] != null ? K[named] : null;
}

/** 这次 keydown 是不是配置里的截图键（只匹配 Ctrl/Alt/Super，不读 Shift；鼠标侧键在 mousedown 里另算） */
function isShotKeyDown(e) {
  if (!e) return false;
  const combo = String((settings && settings.autoShot && settings.autoShot.key) || 'PrintScreen');
  const parts = comboKeys(combo);
  if (!parts.length) return false;
  const main = parts[parts.length - 1];
  if (main === 'Mouse4' || main === 'Mouse5') return false;
  const want = new Set(parts.slice(0, -1));
  if (want.has('Control') !== !!e.ctrlKey) return false;
  if (want.has('Alt') !== !!e.altKey) return false;
  if (want.has('Super') !== !!e.metaKey) return false;
  const code = uiohookKeyOfCode(main);
  return code != null && code === e.keycode;
}

/**
 * 弹「软件未能接收到截图」提示（用户 2026-12-17 / 2026-12-23）：
 * 触发条件两条 —— ① 游戏里按了 5 次截图键；② 自动截图连续没效果（被暂停）且从没收到过截图。
 * 本次运行只弹一次；收到过任何截图（shotEverReceived）就不再提示。
 */
function triggerShotPathHint(source, extra) {
  if (shotEverReceived || shotPathPromptShown) return;
  shotPathPromptShown = true;
  const why = source === 'auto-shot'
    ? `自动截图连续 ${(extra && extra.noEffect) || 0} 次没拿到截图`
    : `已按下 ${shotKeyPressCount} 次截图键`;
  appLog(`[截图目录] ${why}但一张截图都没收到 → 弹窗提示截图目录可能设置错误`);
  try {
    if (mainWin && !mainWin.isDestroyed()) {
      mainWin.webContents.send('shot-path:hint', { count: shotKeyPressCount, source: source || 'key' });
    }
  } catch {}
}

function noteShotKeyPress() {
  if (shotEverReceived || shotPathPromptShown) return;
  shotKeyPressCount += 1;
  if (shotKeyPressCount < SHOT_KEY_PROMPT_AT) return;
  triggerShotPathHint('key', { count: shotKeyPressCount });
}

function syncWatchers() {
  // 换过日志目录就重置转生切点（用户 2026-12-02）
  try { ensureCutoffDirMatches(); } catch {}
  // 只有路径**真的变了**才重建监听器。
  // 以前是无条件 setRoot()：而 setRoot() = stop()+start()，stop() 会关掉文件尾巴，
  // 但 currentDir 没变 -> scan() 不会走"切换会话"分支 -> 不会重新打开日志文件 ->
  // 监听器一直读到 0 行,瞎到下次换会话为止。也就是说：游戏里随便动一下设置
  // （拖小地图、切图例、勾任务……任何一次 config:set）都会让"进图不切图"。
  // 反过来，重启还会重放回补窗口里的历史进图行，把地图抢回去（曾形成 700ms 死循环）。
  const logsChanged = Boolean(logWatcher && logWatcher.root !== settings.logsPath);
  if (logsChanged) {
    logWatcher.setRoot(settings.logsPath);
    if (questLogWatcher) questLogWatcher.setRoot(settings.logsPath);
    questLogEvents = [];
    questLogSeen.clear();
    setTimeout(() => scanQuestLogHistory(), 500);
  }
  if (shotWatcher && shotWatcher.dir !== settings.screenshotsPath) shotWatcher.setDir(settings.screenshotsPath);
  // **重判模式也只在日志目录变了时做**（用户点名要优化的第 1 条）。
  // 原来这里无条件 setTimeout(refreshGameMode)：而 detectGameMode() 要 readdir 日志根目录、
  // 对会话目录逐个 statSync、再读最多 3 个目录里 application/backend 日志尾各 512KB
  // （合计 1~3MB 同步读）。拖一下滑块、勾一个任务都会触发一次，主进程白白钉住几十上百毫秒。
  // 模式判定只取决于日志目录内容，跟其它设置项无关；换局（applyLogEvent）和手动锁模式
  // 各自还有独立的刷新调用，不会漏。
  if (logsChanged) setTimeout(() => { try { refreshGameMode(); } catch {} }, 0);
}

function startWatchers() {
  // 启动时对一遍日志目录：上次退出后目录被自动探测改掉就漏了（用户 2026-12-02）
  try { ensureCutoffDirMatches(); } catch {}
  // 战局提示音（匹配等待服务器 / 匹配到了 / 进图倒计时最后几秒）：纯状态机，日志事件喂给它
  raidAlerts = createRaidAlerts({
    leadSec: settings.alertLeadSec,
    log: (m) => appLog(m),
  });
  autoShow = createAutoShow({
    enabled: settings.autoShowMap,
    log: (m) => appLog(m),
  });
  logWatcher = new LogWatcher(settings.logsPath, (ev) => applyLogEvent(ev), (s) => {
    if (s.state === 'watching') {
      // 顺带报一下"这个会话最后写了多久以前"：用户 2026-11-22 报「不会自动切图 / 自动开小图
      // 没效果」，查下来是一直盯着 11-20 的旧会话 —— 有这一行下次就不用再猜了。
      appLog(`[日志] 正在监听游戏日志会话：${s.session}（版本 ${s.version}），目录 ${s.root}${sessionAgeNote(s.root, s.session)}`);
    }
    else if (s.state === 'unknown-map') {
      // 只是诊断信息（认不出的地图 bundle）：不进状态栏，也别把「日志: 监听中」顶掉
      appLog(`[日志] 认不出的地图编号：${s.bundle}（对局编号 ${s.rcid}），日志片段：${s.sample}`);
      return;
    }
    else appLog(`[日志] 日志监听状态：${({ watching: '监听中', 'no-session': '没有找到日志会话', 'unknown-map': '认不出地图', error: '出错' }[s.state] || s.state)}${s.reason ? `（${s.reason}）` : ''}${s.message ? '，' + s.message : ''}`);
    // 读不到会话 = 目录选错了（选成游戏根 / build）。**必须说人话**：
    // 以前这里只写一行 "log watcher: no-session"，界面上就是「日志: no-session」，
    // 用户完全不知道该怎么办（用户 2026-12-02：「为什么显示 游戏日志目录错误或为空」）。
    if (s.state === 'no-session') {
      const why = s.reason === 'empty' ? '目录是空的'
        : s.reason === 'no-logs' ? '目录里没有找到 log_日期_时间_版本 会话目录 / application_*.log 这类日志文件'
          : s.reason === 'unset' ? '还没有设置日志目录'
            : '目录不存在';
      appLog(`[日志] 这个目录里没有任何游戏日志会话（${why}）：${s.root || settings.logsPath}`
        + ' —— 请选到游戏根目录下的 Logs（或 build\\Logs），不是游戏安装目录本身');
    }
    // 换会话（重新开游戏）/日志目录没了：这一局的印象作废，自动截图先别按。
    // 自动开图的状态机也要复位：上一局要是异常退出（没走到 CompleteSelectedProfile），
    // phase 会一直停在 in-raid，下一局的 MatchingCompleted 就被"同一局去重"挡掉，
    // 表现就是"第一局有效、后面几局都不自动开图"。
    if (s.state === 'no-session' || (s.state === 'watching' && s.session && s.session !== raidSession)) {
      // 换会话时游戏可能已经回到菜单，`CompleteSelectedProfile` 落进了新会话目录：
      // 先把自动打开的小地图收掉，再 reset 状态机，否则旧会话的 autoMiniOpened
      // 会一直挂着，看起来就是“有时候自动关闭失效”。
      if (autoMiniOpened) closeMiniAfterRaid('日志会话切换');
      raidSession = s.session || null;
      raidSeen = false;
      raidSeenAt = 0;
      countdownSeen = false;
      enteredMap = false;
      if (autoShow) autoShow.reset();
      syncAutoShotContext();
    }
    broadcast({ logWatcherStatus: s });
  });
  shotWatcher = new ScreenshotWatcher(settings.screenshotsPath, (pos) => applyPosition(pos), (s) => {
    broadcast({ shotWatcherStatus: s });
  }, (info) => {
    // 只要收到过任何一张新截图（不管文件名能不能解析出坐标）就不再提示「截图目录可能选错了」
    shotEverReceived = true;
    shotKeyPressCount = 0;
    // 任意新截图（不管带不带坐标）：正在收集"截图添加任务"就收下
    const collecting = !!questShot;
    questShotTakeFile(info.file);
    // 自动截图：**截到图就算按键生效**，别等定位解析成功。
    // 否则"截图正常但 OCR/定位失败"会被误判成"按键无效"，连按 3 次进冷却，
    // 用户看到的就是"自动截图又失效了"（2026-11-30 修）。
    if (autoShotRunner) autoShotRunner.noteScreenshot(info.file);
    // 自动删除（用户 2026-11-26）：**坐标识别失败也要删**。
    // 原来只在 onPosition（识别成功）里删，读不出坐标的图就一直堆在硬盘上。
    // 这里必须**延迟 3 秒**：watcher 是先调 onAny 再调 onPosition（要让调用方先复制文件），
    // 立刻删会导致定位解析读不到原图。3 秒足够解析完；成功那张会被 onPosition 提前删掉，
    // 这里再删一次只会拿到 ENOENT（回调里忽略，无害）。
    if (settings.autoDeleteScreenshots && !collecting && inRaidNow()) {
      setTimeout(() => {
        try { fs.unlink(path.join(settings.screenshotsPath, info.file), () => {}); } catch {}
      }, 3000);
    }
  });
  logWatcher.start();
  shotWatcher.start();
  // 目录里本来就有游戏截图（文件名带坐标）→ 说明目录没选错，不用提示
  try { if (shotWatcher.latest()) shotEverReceived = true; } catch {}
  // 任务日志：先扫一遍历史（同步完成/失败都在里面），之后实时跟最新会话的推送文件。
  questLogWatcher = new QuestLogWatcher(settings.logsPath, (evs) => addQuestLogEvents(evs), (s) => {
    if (s.state === 'watching') appLog(`[任务] 开始监听任务日志：${s.session}`);
  }, (msg) => appLog(msg));
  questLogWatcher.start();
  setTimeout(() => {
    const n = scanQuestLogHistory();
    if (n) appLog(`[任务] 历史日志同步了 ${n} 条任务事件`);
  }, 1200);
  refreshGameMode(); // 启动就判定一次 PVE/PVP（日志里 Session mode 那一行）
}

// ---------------------------------------------------------------------------
// 定时自动截图（默认关）
//
// 定位只能来自"游戏写出的带坐标截图"，所以这个功能就是**按间隔替你按一次游戏截图键**。
// 只在"局内 + 游戏窗口在最前面"时才按；连续 3 次没新定位会冷却 60 秒再试，不会永久停。
// 实现见 src/auto-shot.js（纯 Node，可单测；按键注入在 Windows 上由常驻 PowerShell 助手完成）。
// ---------------------------------------------------------------------------
let autoShotRunner = null;
let autoShotHelper = null;
let autoShotBroadcastTimer = null;
let autoShotLastBroadcast = 0;
let raidSeen = false;      // 当前日志会话里出现过"进图行"（局内）
let raidSeenAt = 0;        // 上面那个标志置位的时间（毫秒）
// 「进图倒计时已经开始」：只有日志出现 GameSpawned 才置 true。
// raidSeen 在 scene-preset（场景加载）就置位了 —— 那比倒计时早几十秒，
// 自动截图如果只看 raidSeen，会在匹配/加载阶段就开始按（用户 2026-11-15 复报）。
let countdownSeen = false;
/**
 * 自动截图在 `GameSpawned`（进图）之后再等多久才开拍。
 *
 * 2026-11-15 实测（1.3.0.2）：日志里**没有倒计时事件** —— `GameRunned/GameSpawn/GameSpawned/
 * GameStarting/GameStarted` 是同一毫秒写的，屏幕上那个 "Deploying in 10s" 不写日志。
 * 所以「倒计时最后 8 秒」没法从日志精确取；用户最后定的是「spawn 之后就开拍」，即延迟 0。
 * （`GamePooled → GameSpawned` 实测 17.1~19.8 秒，可以当参考，但波动大，不拿来做锚点。）
 */
const AUTOSHOT_START_DELAY_MS = 0;
// 「倒计时结束、真的开始进地图了」：GameSpawned 只是倒计时开始（真实日志里到 GameStarting
// 还有 26~38 秒），在那之前截的全是加载画面 —— 用户 2026-11-25 报「开局前就自动截图、
// 而且那些图不删」。所以自动截图必须等这个标志，光有 countdownSeen 不够。
// 个别版本若不写 GameStarting/GameStarted，用下面的超时兜底放行，免得功能永久失效。
let enteredMap = false;
const ENTERED_MAP_FALLBACK_MS = 45 * 1000;  // spawn 后最多等 45s，还没日志就当已进场
let raidSession = null;    // 当前日志会话目录名（换会话 = 重新开游戏）
// 游戏里的"交互/搜索"键（F）的虚拟键码：按住它的时候不要自动截图，会打断捡物/搜包。
// 早先是靠全局键盘钩子实时跟踪按没按住 —— 那要求一个全系统的键盘低级钩子一直挂着，
// 为了这一个判断不值（见 bindInputHook 的注释）。现在改成"要按之前问一句"，
// 频率是每 intervalSec 一次，代价可以忽略。
const HOLD_BLOCK_VK = 0x46; // 'F'

/** 局内吗：认出过地图 + 当前会话里出现过进图行 */
let inRaidWhyLogged = null;   // 上一次记过的"为什么不算局内"，只在变化时写日志
// 上一次算出来的原因，留给自动截图写进跳过日志（用户 2026-12-02）：
// 原来跳过只写 `inRaid=false dirOk=true`，看不出到底是"没进图"还是"日志目录选错了"。
let lastInRaidWhy = '';

function inRaidNow() {
  // 逐条列出不满足的原因，方便排查"功能开了但就是不按"（用户 2026-11-27）
  // 第一条最重要：一个会话都没读到 = 日志目录选错了（游戏根目录 / build 目录），
  // 这时后面所有判断都没有意义，必须单独报出来（用户 2026-12-02 的实际症状）。
  const why = !raidSession ? 'no-log-session'
    : !state.mapId ? 'no-map'
      : (!raidSeen || !countdownSeen) ? (raidSeen ? 'no-countdown' : 'no-raid-seen')
        : (raidSeenAt && Date.now() - raidSeenAt < AUTOSHOT_START_DELAY_MS) ? 'too-early'
          : (!enteredMap && (!raidSeenAt || Date.now() - raidSeenAt < ENTERED_MAP_FALLBACK_MS)) ? 'not-entered'
            : null;
  lastInRaidWhy = why || '';
  if (why !== inRaidWhyLogged) {
    inRaidWhyLogged = why;
    const whyCn = { 'no-log-session': '没读到游戏日志会话', 'no-map': '还没认出地图', 'no-countdown': '还没开始倒计时', 'no-raid-seen': '日志里还没出现进局', 'too-early': '刚进局，稍等', 'not-entered': '还没真正进场' }[why] || why;
    if (why) appLog(`[自动截图] 当前不算局内（${whyCn}）：地图 ${state.mapId || '未知'}，已见进局 ${raidSeen ? '是' : '否'}，倒计时 ${countdownSeen ? '是' : '否'}，已进场 ${enteredMap ? '是' : '否'}，会话 ${raidSession || '无'}`);
    else appLog('[自动截图] 判定为局内，可以按键');
  }
  return !why;
}

function ensureAutoShot() {
  if (autoShotRunner) return autoShotRunner;
  autoShotRunner = new AutoShotRunner({
    dryRun: dryRunRequested(),
    log: (msg) => appLog(`[自动截图] ${msg}`),
    onStatus: (st) => {
      scheduleAutoShotBroadcast();
      // 自动截图连续无效果被暂停，且从没收到过截图 → 多半截图目录选错了（用户 2026-12-23）
      try {
        if (st && st.paused && st.pauseReason === 'no-effect' && !shotEverReceived) {
          triggerShotPathHint('auto-shot', { noEffect: st.noEffect });
        }
      } catch {}
    },
    press: ({ key }) => {
      // 助手死过就重建（被系统杀掉后 dead=true，不重建就永远按不出去）
      if (autoShotHelper && !autoShotHelper.alive()) {
        try { autoShotHelper.stop(); } catch {}
        autoShotHelper = null;
        appLog('[自动截图] 助手已失效，重建后再按');
      }
      if (!autoShotHelper) {
        autoShotHelper = createKeyPressHelper({
          log: (msg) => appLog(`[自动截图] ${msg}`),
        });
      }
      // 按之前先问一句"F 现在按着吗"：按着就不按（游戏里正在捡物/搜包）。
      // 问不到（助手没起来/超时）就当没按着 —— 宁可多按一次，也别把功能整个卡住。
      return autoShotHelper.keyDown(HOLD_BLOCK_VK).then((down) => {
        if (down === true) return 'skip:hold';
        return autoShotHelper.press(key);
      });
    },
  });
  return autoShotRunner;
}

/** 状态广播节流：正常最多 5 秒一次（避免 1Hz 全量 state 广播 + state.json 频繁落盘） */
function scheduleAutoShotBroadcast(force = false) {
  if (!autoShotRunner) return;
  const now = Date.now();
  const elapsed = now - autoShotLastBroadcast;
  if (!force && elapsed < 5000) {
    if (!autoShotBroadcastTimer) {
      autoShotBroadcastTimer = setTimeout(() => {
        autoShotBroadcastTimer = null;
        scheduleAutoShotBroadcast(true);
      }, 5000 - elapsed);
    }
    return;
  }
  autoShotLastBroadcast = now;
  broadcast({ autoShotStatus: autoShotRunner.stats() });
}

/** 把配置/上下文推给 runner（配置变、换图、换会话、截图目录变化时都调） */
function syncAutoShotContext() {
  if (!autoShotRunner && !settings.autoShot.enabled) return;
  const runner = ensureAutoShot();
  runner.setContext({
    inRaid: inRaidNow(),
    // "为什么不算局内"一起喂下去：自动截图的跳过日志会带上 why=no-log-session，
    // 一眼能看出是"日志目录选错"而不是"没进图"（用户 2026-12-02）。
    inRaidWhy: lastInRaidWhy,
    // 目录不存在就**建出来**（用户 2026-11-27：有人自动截图完全不按 ——
    // 游戏装在别的盘、或从没在游戏里按过截图键时，这个目录压根不存在，
    // 原来直接 dirOk=false 就静默跳过，日志里一个字都没有）。
    dirOk: (() => {
      try {
        if (fs.existsSync(settings.screenshotsPath)) return true;
        fs.mkdirSync(settings.screenshotsPath, { recursive: true });
        appLog(`[自动截图] 截图目录不存在，已创建：${settings.screenshotsPath}`);
        return true;
      } catch (e) {
        appLog(`[自动截图] 截图目录不可用：${settings.screenshotsPath} · ${e.message}`);
        return false;
      }
    })(),
  });
}

function syncAutoShot() {
  const runner = ensureAutoShot();
  if (!settings.autoShot.enabled) {
    runner.applyConfig(settings.autoShot);
    if (autoShotHelper) {
      autoShotHelper.stop();
      autoShotHelper = null;
    }
    scheduleAutoShotBroadcast(true);
    return runner;
  }
  runner.applyConfig(settings.autoShot);
  syncAutoShotContext();
  scheduleAutoShotBroadcast(true);
  return runner;
}

function stopAutoShot() {
  if (autoShotBroadcastTimer) {
    clearTimeout(autoShotBroadcastTimer);
    autoShotBroadcastTimer = null;
  }
  if (autoShotRunner) autoShotRunner.stop();
  if (autoShotHelper) {
    autoShotHelper.stop();
    autoShotHelper = null;
  }
}

// ---------------------------------------------------------------------------
// 房间联机（v2.0，默认关）
// ---------------------------------------------------------------------------
let room = null;

/** 房间配置变了才动手：没开就不连；开了且地址/房间号/昵称变了才重连 */
function syncRoom() {
  if (!room) {
    room = new RoomClient({
      onState: () => broadcast({ roomAt: Date.now() }),
      onLog: (msg) => appLog(`[房间] ${msg}`),
      onOnline: () => {
        // 刚进房（含重连）：把"我在哪张图"和最近一次定位补一遍，队友不用等下一次换图/截图。
        // 标注的补发在渲染层做（见 renderer/map.js 的 pushMyAnnosToRoom）：主进程手里那份
        // 要等渲染层 600ms 防抖，正好在这窗口里进房就会漏掉最新那一笔。
        room.setMap(state.mapId);
        pushPosition();
        // 勾选任务也补一遍（整份覆盖，几 KB；服务端没有这个能力时会自己跳过）
        pushQuests();
      },
    });
  }
  const on = room.applyConfig({ ...settings.room, ver: app.getVersion() });
  // 日志里写**解析后的** host:port：地址栏允许直接写 `host:端口`，那时再拼一遍 room.port
  // 就会出现 `frp-dog.com:26676:25565` 这种看不懂的串（排查时最容易被它带偏）
  appLog(`[房间] ${on ? `已联机：${roomTargetText(settings.room)}` : '未联机（房间功能已关闭）'}`);
  broadcast({ roomAt: Date.now() });
  return on;
}

/** 配置里的房间地址 -> 一行看得懂的 `host:port`（地址无效时原样说明） */
function roomTargetText(cfg) {
  const c = cfg || {};
  const p = parseServer(c.url, Number(c.port) || undefined);
  if (!p) return '（没填服务器地址）';
  return `${p.secure ? 'wss' : 'ws'}://${p.host}:${p.port}`;
}

/**
 * 启动时按配置决定要不要自己开房（设置页那个「启动服务端」按钮走的是 IPC，不经过这里）。
 *
 * 只做自动启动：**不**在配置关掉时去停服务端 —— 用户可能是手动点开的，
 * 改个无关设置就把他的服务端掐掉会很难理解。停只有两个入口：设置页按钮、退出应用。
 */
function syncLocalServer() {
  if (!settings.serverAutoStart) return;
  localServer.start({ port: settings.serverPort, host: listenHost(settings.serverListen) })
    .then((res) => {
      if (!res.ok) appLog(`[联机] 开机自动开房失败：${res.error}`);
      else appLog(`[联机] 开机自动开房成功，监听端口 ${res.state.port}`);
      try { broadcast({ server: res.state }); } catch {}
    })
    .catch((e) => appLog(`[联机] 开机自动开房异常：${(e && e.message) || e}`));
}

/** 换端口：先停干净再按新端口起（close() 是异步的，不等它会让新监听撞 EADDRINUSE） */
async function restartLocalServer() {
  await localServer.stop();
  const res = await localServer.start({ port: settings.serverPort, host: listenHost(settings.serverListen) });
  appLog(`[local] 按新端口重起服务端 -> ${res.ok ? `:${res.state.port}` : `失败 ${res.error}`}`);
  try { broadcast({ server: res.state }); } catch {}
  return res;
}

/** 把当前定位（含轨迹尾巴）推给房间；没有定位时什么也不做 */
function pushPosition() {
  if (!room || !state.mapId || !state.position) return;
  room.setPosition({
    map: state.mapId,
    x: state.position.x,
    y: state.position.y,
    z: state.position.z,
    hdg: state.headingDeg,
    ts: state.positionAt || Date.now(),
    trail: (state.trail || []).map((p) => ({ x: p.x, z: p.z })),
  });
}

/**
 * 把"我勾选的任务"推给房间（整份覆盖）。
 * 勾选状态存在 settings.quests.byMode[模式].checked 里，渲染层每次改动都会 config:set 回来，
 * 所以这里只负责转发；服务端没声明 quests 能力时会静默跳过。
 * **只推当前模式那一份**：队友看到的应该是"我此刻在玩的这个模式"的进度。
 */
function pushQuests() {
  if (!room || !settings) return;
  room.sendQuests(questSlice(settings, currentGameMode()).checked);
}

// ---------------------------------------------------------------------------
// 大地图「每次重建 vs 一直常驻」实测（开发者工具）
//
// 用户 2026-12-01 问："F7 可以一直隐藏，而不是按下再渲染窗口，对吧？"
// 现在每次按 F7 都是 `createBigMapWindow()`：新建 BrowserWindow → 加载 map.html →
// 重新 fetch/parse 6MB 的 maps-dump → 重建 SVG。要判断"常驻"值不值，先得知道
// 这一次重建到底多贵、常驻又占多少内存 —— 这个函数就是量这两件事的。
//
// 用法：npm start -- --bigmap-bench（跑 3 轮，打完就退出）
// ---------------------------------------------------------------------------
async function runBigmapBench(rounds = 3) {
  const memOf = (type) => {
    try {
      const rows = app.getAppMetrics().filter((m) => m.type === type);
      return rows.reduce((s, m) => s + ((m.memory && m.memory.workingSetSize) || 0), 0) / 1024;
    } catch { return 0; }
  };
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const baseMem = memOf('Tab');
  console.log(`[bench] 基准：渲染进程 ${baseMem.toFixed(0)}MB`);
  const out = [];
  for (let i = 1; i <= rounds; i += 1) {
    const t0 = Date.now();
    const win = createBigMapWindow();
    let tVisible = 0;
    let tLoaded = 0;
    await new Promise((res) => {
      const hit = () => res();
      win.once('ready-to-show', () => { tVisible = Date.now() - t0; });
      win.webContents.once('did-finish-load', () => { tLoaded = Date.now() - t0; hit(); });
      setTimeout(hit, 20000);
    });
    // 页面加载完还要等地图数据落地 + 画一帧。
    // 判据要够严：`.world` 一有就为真（空壳也算），那样测出来是"骨架出现"不是"地图可用"。
    // 真正的可用 = 视图已经有 detail（切过图），并且 world 里确实有内容（标记或图元）。
    let drawn = null;
    let tDrawn = 0;
    for (let k = 0; k < 60; k += 1) {
      await wait(100);
      try {
        drawn = await win.webContents.executeJavaScript(`(() => {
          const world = document.querySelector('.world');
          return {
            world: !!world,
            kids: world ? world.children.length : 0,
            markers: document.querySelectorAll('.map-marker').length,
            svg: document.querySelectorAll('svg').length,
            mapKey: (window.__view && window.__view.detail && window.__view.detail.key) || '',
          };
        })()`);
      } catch { drawn = null; }
      if (drawn && drawn.world && drawn.mapKey && (drawn.markers > 0 || drawn.kids > 3)) {
        tDrawn = Date.now() - t0;
        break;
      }
    }
    const mem = memOf('Tab') - baseMem;
    out.push({ round: i, tVisible, tLoaded, tDrawn, mem, drawn });
    console.log(`[bench] 第 ${i} 轮（每次重建）：可显示 ${tVisible}ms / 加载完成 ${tLoaded}ms / 地图可用 ${tDrawn}ms / 渲染进程 +${mem.toFixed(0)}MB / ${JSON.stringify(drawn)}`);
    try { win.close(); } catch {}
    await wait(1200);
  }
  const avgOf = (k) => (out.reduce((s, r) => s + r[k], 0) / (out.length || 1)).toFixed(0);
  console.log(`[bench] 重建平均：可显示 ${avgOf('tVisible')}ms / 加载完成 ${avgOf('tLoaded')}ms / 地图可用 ${avgOf('tDrawn')}ms / 内存 +${avgOf('mem')}MB`);

  // ── 常驻模式的对照：走**真正的**开关（settings.bigmapResident），不是模拟 ──────
  console.log('[bench] --- 常驻模式对照（settings.bigmapResident = true）---');
  if (settings) settings.bigmapResident = true;
  bigmapNoAutoClose = true;   // hide() 会触发 blur，bench 里别让它跟 dismissBigMap 打架
  const keep = createBigMapWindow();
  await new Promise((res) => { keep.webContents.once('did-finish-load', res); setTimeout(res, 20000); });
  await wait(1500);   // 等地图数据画完
  const showTimes = [];
  for (let i = 0; i < 3; i += 1) {
    // 走**真实**的收起路径（不是 bench 自己调 hide）：常驻时它必须是 hide 而不是 close
    dismissBigMap('基准：收起');
    await wait(400);
    if (!bigmapAlive()) { console.log('[bench] ✗ 常驻模式把窗口关掉了（应该只是隐藏）'); break; }
    const t = Date.now();
    keep.show();
    keep.focus();
    // show() 是同步的，真正"看到内容"要等一次合成；用 requestAnimationFrame 之后的时间点近似
    await keep.webContents.executeJavaScript('new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))');
    showTimes.push(Date.now() - t);
    await wait(400);
  }
  console.log(`[bench] 常驻路径校验：dismissBigMap 后窗口仍存活 = ${bigmapAlive()}（常驻模式应为 true）`);
  // 内存要在**窗口还活着**的时候量（下面空闲校验会把它关掉）
  const memKeep = memOf('Tab') - baseMem;
  console.log(`[bench] 常驻 show() 耗时：${showTimes.join('ms / ')}ms（平均 ${(showTimes.reduce((a, b) => a + b, 0) / showTimes.length).toFixed(0)}ms）`);
  console.log(`[bench] 常驻时渲染进程 +${memKeep.toFixed(0)}MB`);

  // ── 空闲释放校验：藏起来等超时，窗口必须真的关掉（否则那 200MB 就永久占着）──
  console.log(`[bench] --- 空闲释放校验（${bigmapIdleHuman()}）---`);
  dismissBigMap('基准：空闲校验');
  const tIdle = Date.now();
  await wait(BIGMAP_IDLE_CLOSE_MS + 1500);
  console.log(`[bench] 藏起 ${Date.now() - tIdle}ms 后窗口存活 = ${bigmapAlive()}（期望 false）`);
  // **必须走 app.quit() 而不是 app.exit(0)**：exit 会跳过 before-quit，
  // `running.flag` 留在盘上，下次启动就被当成"上次异常退出" → 清缓存 + 自动重启，
  // 实测第二次跑基准直接被那个分支接管、一条 [bench] 都不打。
  app.quit();
}

// ---------------------------------------------------------------------------
// 可视化自检（开发者工具）
// ---------------------------------------------------------------------------
async function runVisualTest() {
  // 截图输出目录可用 TAKOV_VISUAL_OUT 覆盖（自检时不污染 test-artifacts 里已有的工件）
  const outDir = process.env.TAKOV_VISUAL_OUT || path.join(REPO_ROOT, 'test-artifacts');
  if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });
  const errors = [];
  mainWin.webContents.on('console-message', (event, level, message) => {
    const lvl = typeof level === 'object' ? level.level : level; // 兼容新旧签名
    if (lvl === 3 || lvl === 'error') errors.push(message);
  });
  mainWin.webContents.on('did-fail-load', (_e, code, desc, url) => {
    console.error('[visual] did-fail-load', code, desc, url);
  });

  // 3 秒后注入工厂位置（模拟"日志识图 + 截图定位"完成态）
  setTimeout(() => {
    const factory = mapsData.getByKey('factory');
    if (factory) broadcast({ mapId: factory.id, mapKey: factory.key, floor: 'auto', lastMapSource: 'logs' });
    applyPosition({
      x: 58.02, y: 1.75, z: 49.47,
      quaternion: [0.01518, 0.90924, -0.03197, 0.41476],
      at: Date.now(), file: 'sim.png',
    });
    console.log('[visual] state injected');
  }, 3000);

  setTimeout(async () => {
    try {
      // 截图1: 主窗口（已自动注入工厂位置）
      const info = await mainWin.webContents.executeJavaScript(`({
        worldTransform: document.querySelector('.world')?.getAttribute('transform'),
        markers: document.querySelectorAll('.map-marker').length,
        player: !!document.querySelector('.mapstage-overlay svg g g'),
        legendRows: document.querySelectorAll('.legend-item').length,
        statusText: document.querySelector('.statusbar')?.innerText.slice(0, 200),
        pillTexts: Array.from(document.querySelectorAll('.map-marker text')).slice(0, 8).map(t => t.textContent),
        // 地名文字样式：白色内色 + 深色外框 + paint-order=stroke（平滑）
        placeLabels: Array.from(document.querySelectorAll('.map-marker text'))
          .filter((t) => t.getAttribute('paint-order') === 'stroke')
          .slice(0, 4)
          .map((t) => ({ text: t.textContent, fs: t.getAttribute('font-size'), fill: t.getAttribute('fill'), stroke: t.getAttribute('stroke'), sw: t.getAttribute('stroke-width') })),
        labelScale: window.__view.labelScale,
        markerHtml: Array.from(document.querySelectorAll('.map-marker')).slice(0, 2).map(m => m.outerHTML.slice(0, 1400)),
        dbg: document.querySelector('.mapstage') ? window.__viewDebug : null,
      })`);
      console.log('[visual] MAIN:', JSON.stringify(info));
      const img = await mainWin.webContents.capturePage();
      fs.writeFileSync(path.join(outDir, 'main.png'), img.toPNG());
      console.log('[visual] main.png saved');
      // 用"真实滚轮事件"缩放（走 onwheel 处理器路径，验证标记同步）
      const wheelRes = await mainWin.webContents.executeJavaScript(`(() => {
        const el = document.querySelector('.mapstage');
        const r = el.getBoundingClientRect();
        const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
        const s0 = window.__view.view.scale;
        for (let i = 0; i < 4; i++) {
          el.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, clientX: cx, clientY: cy, bubbles: true, cancelable: true }));
        }
        const s1 = window.__view.view.scale;
        for (let i = 0; i < 7; i++) {
          el.dispatchEvent(new WheelEvent('wheel', { deltaY: 120, clientX: cx, clientY: cy, bubbles: true, cancelable: true }));
        }
        const s2 = window.__view.view.scale;
        return { before: s0, zoomIn: s1, zoomBack: s2 };
      })()`);
      console.log('[visual] WHEEL:', JSON.stringify(wheelRes));
      // 放大后截图（图标应变大且仍与地图对齐）
      const imgIn = await mainWin.webContents.capturePage();
      fs.writeFileSync(path.join(outDir, 'wheel-zoom-in.png'), imgIn.toPNG());
      console.log('[visual] wheel-zoom-in.png saved');
      // 缩小到整图视图（走滚轮路径）
      await mainWin.webContents.executeJavaScript(`(() => {
        const el = document.querySelector('.mapstage');
        const r = el.getBoundingClientRect();
        const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
        for (let i = 0; i < 10; i++) {
          el.dispatchEvent(new WheelEvent('wheel', { deltaY: 120, clientX: cx, clientY: cy, bubbles: true, cancelable: true }));
        }
        return true;
      })()`);
      await new Promise((r2) => setTimeout(r2, 300));
      const imgOut = await mainWin.webContents.capturePage();
      fs.writeFileSync(path.join(outDir, 'wheel-zoom-out.png'), imgOut.toPNG());
      console.log('[visual] wheel-zoom-out.png saved');
      // 真实鼠标拖拽事件（验证标记跟随地图移动；rAF 节流渲染，需等一帧再断言）
      await mainWin.webContents.executeJavaScript(`(() => {
        const el = document.querySelector('.mapstage');
        const r = el.getBoundingClientRect();
        const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
        el.dispatchEvent(new MouseEvent('mousedown', { button: 0, clientX: cx, clientY: cy, bubbles: true, cancelable: true }));
        for (let i = 1; i <= 5; i++) {
          window.dispatchEvent(new MouseEvent('mousemove', { clientX: cx - i * 60, clientY: cy - i * 30, bubbles: true, cancelable: true }));
        }
        window.dispatchEvent(new MouseEvent('mouseup', { clientX: cx - 300, clientY: cy - 150, bubbles: true, cancelable: true }));
        return true;
      })()`);
      await new Promise((r2) => setTimeout(r2, 350));
      const dragRes = await mainWin.webContents.executeJavaScript(`(() => {
        const grab = (sel) => document.querySelector(sel)?.getAttribute('transform');
        return { world: grab('.world'), m0: grab('.map-marker') };
      })()`);
      console.log('[visual] DRAG after:', JSON.stringify(dragRes));
      const imgDrag = await mainWin.webContents.capturePage();
      fs.writeFileSync(path.join(outDir, 'drag.png'), imgDrag.toPNG());
      console.log('[visual] drag.png saved');
      // 尺子测距（真实点击路径）
      await mainWin.webContents.executeJavaScript(`window.__view.setMeasureMode(true); true`);
      await mainWin.webContents.executeJavaScript(`(() => {
        const el = document.querySelector('.mapstage');
        const r = el.getBoundingClientRect();
        const click = (x, y) => {
          el.dispatchEvent(new MouseEvent('mousedown', { button: 0, clientX: x, clientY: y, bubbles: true, cancelable: true }));
          window.dispatchEvent(new MouseEvent('mouseup', { clientX: x, clientY: y, bubbles: true, cancelable: true }));
        };
        click(r.left + r.width * 0.35, r.top + r.height * 0.45);
        click(r.left + r.width * 0.6, r.top + r.height * 0.55);
        return true;
      })()`);
      await new Promise((r2) => setTimeout(r2, 300));
      const imgMeasure = await mainWin.webContents.capturePage();
      fs.writeFileSync(path.join(outDir, 'measure.png'), imgMeasure.toPNG());
      console.log('[visual] measure.png saved');
      await mainWin.webContents.executeJavaScript(`window.__view.setMeasureMode(false); true`);
      // 恢复到默认视图避免影响后续场景
      await mainWin.webContents.executeJavaScript(`
        window.__view.view.scale = window.__view.refScale * 1.6;
        window.__view.setViewport(window.__view.getViewport());
        true`);
    } catch (e) { console.error('[visual] main capture failed', e); }
  }, 6500);

  setTimeout(async () => {
    try {
      // 截图2: 打开高级设置对话框
      await mainWin.webContents.executeJavaScript(`document.getElementById('btn-settings').click(); true`);
      await new Promise((r) => setTimeout(r, 400));
      const img = await mainWin.webContents.capturePage();
      fs.writeFileSync(path.join(outDir, 'settings.png'), img.toPNG());
      console.log('[visual] settings.png saved');
    } catch (e) { console.error('[visual] settings capture failed', e); }
  }, 8200);

  setTimeout(async () => {
    try {
      // 截图3: 关闭图例全部图钉 → 验证图钉配置生效
      await mainWin.webContents.executeJavaScript(`
        document.getElementById('settings-close').click();
        document.getElementById('legend-panel').classList.remove('collapsed');
        document.getElementById('legend-none').click();
        true`);
      await new Promise((r) => setTimeout(r, 400));
      const img = await mainWin.webContents.capturePage();
      fs.writeFileSync(path.join(outDir, 'legend-none.png'), img.toPNG());
      console.log('[visual] legend-none.png saved (markers=' +
        (await mainWin.webContents.executeJavaScript(`document.querySelectorAll('.map-marker').length`)) + ')');
      // 恢复全部图钉，避免配置持久化影响下一次演示
      await mainWin.webContents.executeJavaScript(`document.getElementById('legend-all').click(); true`);
    } catch (e) { console.error('[visual] legend-none capture failed', e); }
    // 看门狗只在配置为"开启"时工作，这里显式打开（与用户实际用法一致）
    settings.miniVisible = true;
    saveSettings();
    createMiniWindow('visual-test');
    broadcastMiniStatus();
  }, 9500);



  // 小地图"消失"自愈验证：把用户遇到的三类触发方式真跑一遍
  setTimeout(async () => {
    const health = {};
    try {
      // 0) 初始状态
      health.initial = miniStatus();

      // 1) 被系统隐藏/最小化（Win+D、被游戏盖住后 hide）-> 看门狗应自动 show
      if (miniAlive()) miniWin.hide();
      const hideSamples = [];
      for (let i = 0; i < 7; i++) {
        await new Promise((r) => setTimeout(r, 500));
        hideSamples.push(miniAlive() ? miniWin.isVisible() : 'gone');
      }
      health.hideSamples = hideSamples;
      health.afterHide = miniStatus();

      // 2) 渲染进程崩溃（透明窗口 OOM/GPU 掉线）-> 应自动 reload 并恢复
      if (miniAlive()) miniWin.webContents.forcefullyCrashRenderer();
      await new Promise((r) => setTimeout(r, 2500));
      const reloaded = miniAlive() ? await miniWin.webContents.executeJavaScript('document.readyState').catch(() => 'load-failed') : 'no-window';
      health.afterCrash = { ...miniStatus(), readyState: reloaded };

      // 3) 窗口被直接销毁 + 配置仍为开启 -> 主界面点一次按钮应"恢复"而不是"关闭"
      if (miniAlive()) miniWin.destroy();
      await new Promise((r) => setTimeout(r, 600));
      health.afterDestroy = miniStatus();
      const clicked = await mainWin.webContents.executeJavaScript(`(() => {
        document.getElementById('btn-mini').click();
        return true;
      })()`);
      await new Promise((r) => setTimeout(r, 1200));
      health.afterOneClick = { clicked, ...miniStatus() };

      // 4) 顶栏按钮点击后不应残留键盘焦点（防止随后空格/回车再次切换）
      health.buttonHasFocus = await mainWin.webContents.executeJavaScript(
        `document.activeElement && document.activeElement.id === 'btn-mini'`
      );
      health.buttonActive = await mainWin.webContents.executeJavaScript(
        `document.getElementById('btn-mini').classList.contains('active')`
      );
      console.log('[visual] MINI-HEALTH:', JSON.stringify(health));

      // 5) mini.log 记录
      try {
        const log = fs.readFileSync(path.join(app.getPath('userData'), 'mini.log'), 'utf8').trim().split('\n');
        console.log('[visual] mini.log tail:', JSON.stringify(log.slice(-8)));
      } catch (e) { console.log('[visual] mini.log 缺失:', e.message); }

      // 6) 用户主动关闭雷达：必须保持关闭（看门狗/reassert 都不许把它弄回来）
      await mainWin.webContents.executeJavaScript(`document.getElementById('btn-mini').click(); true`);
      const offSamples = [];
      for (let i = 0; i < 6; i++) {
        await new Promise((r) => setTimeout(r, 600));
        offSamples.push(miniAlive() ? miniWin.isVisible() : 'gone');
      }
      health.afterUserOff = { samples: offSamples, status: miniStatus() };
      // 再点一次按钮应重新打开
      await mainWin.webContents.executeJavaScript(`document.getElementById('btn-mini').click(); true`);
      await new Promise((r) => setTimeout(r, 1200));
      health.afterUserOn = miniStatus();
      console.log('[visual] MINI-HEALTH-2:', JSON.stringify({ afterUserOff: health.afterUserOff, afterUserOn: health.afterUserOn }));

      // 6.5) 拖动与焦点：真实 PointerEvent 走一遍"按下圆盘 -> 主进程拖动会话 -> 松手记忆位置"
      if (miniAlive()) {
        health.focusable = typeof miniWin.isFocusable === 'function' ? miniWin.isFocusable() : null;
        const before = miniWin.getBounds();
        // 雷达上不再有任何按钮；按在"解锁"小块上不许触发拖动
        health.hudPointerDown = await miniWin.webContents.executeJavaScript(`(() => {
          const b = document.getElementById('mini-unlock');
          b.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true }));
          return document.body.classList.contains('dragging');
        })()`);
        health.mapPointerDown = await miniWin.webContents.executeJavaScript(`(() => {
          const el = document.querySelector('.mapstage');
          const r = el.getBoundingClientRect();
          el.dispatchEvent(new PointerEvent('pointerdown', { button: 0, clientX: r.width / 2, clientY: r.height / 2, bubbles: true, cancelable: true }));
          return document.body.classList.contains('dragging');
        })()`);
        await new Promise((r) => setTimeout(r, 300));
        health.duringDrag = { dragging: !!miniDrag, bounds: miniWin.getBounds() };
        health.pointerUp = await miniWin.webContents.executeJavaScript(`(() => {
          window.dispatchEvent(new PointerEvent('pointerup', { button: 0, bubbles: true }));
          return document.body.classList.contains('dragging');
        })()`);
        await new Promise((r) => setTimeout(r, 300));
        health.afterDrag = {
          dragging: !!miniDrag,
          movedBy: { x: miniWin.getBounds().x - before.x, y: miniWin.getBounds().y - before.y },
          size: miniWin.getBounds().width + 'x' + miniWin.getBounds().height,
          savedMiniPos: settings.miniPos,
        };
        // 没有按钮可 Tab 聚焦；圆盘裁剪在 #mini-root
        health.hudTabIndex = await miniWin.webContents.executeJavaScript(
          `document.getElementById('mini-unlock').tabIndex`
        );
        health.bodyClip = await miniWin.webContents.executeJavaScript(
          `({ body: getComputedStyle(document.body).clipPath, root: getComputedStyle(document.getElementById('mini-root')).clipPath })`
        );
        health.rotFixed = await miniWin.webContents.executeJavaScript(
          `({ rotate: window.__view.rotate, rot: window.__view.view.rot })`
        );
        health.iconSizes = await miniWin.webContents.executeJavaScript(
          `Array.from(document.querySelectorAll('.map-marker image')).map((i) => Number(i.getAttribute('width'))).slice(0, 12)`
        );
        health.badgeShapes = await miniWin.webContents.executeJavaScript(`(() => {
          const out = {};
          for (const g of document.querySelectorAll('.map-marker')) {
            const f = g.firstElementChild;
            if (!f || f.tagName === 'title') continue;
            const key = f.tagName === 'polygon' ? 'polygon' : f.tagName;
            out[key] = (out[key] || 0) + 1;
          }
          return out;
        })()`);
        // 点击穿透：开 -> 主进程 ignoreMouseEvents=true 且小块出现；关 -> 恢复
        health.clickThrough = {};
        await mainWin.webContents.executeJavaScript(`window.api.setConfig({ miniClickThrough: true })`);
        await new Promise((r) => setTimeout(r, 600));
        health.clickThrough.on = {
          status: miniStatus().ignoreMouseEvents,
          lockShown: await miniWin.webContents.executeJavaScript(`getComputedStyle(document.getElementById('mini-lock')).display !== 'none'`),
          unlockShown: await miniWin.webContents.executeJavaScript(`getComputedStyle(document.getElementById('mini-unlock')).display !== 'none'`),
          bodyLocked: await miniWin.webContents.executeJavaScript(`document.body.classList.contains('locked')`),
        };
        // 悬停"解锁"小块属于真实光标相关的行为，由 tools/verify-mini-input.js 用系统级输入验收；
        // 这里只验证点它就能关掉穿透（渲染层的 click 路径）
        await miniWin.webContents.executeJavaScript(`document.getElementById('mini-unlock').click(); true`);
        await new Promise((r) => setTimeout(r, 600));
        health.clickThrough.unlockByChip = { setting: !!settings.miniClickThrough, status: miniStatus().ignoreMouseEvents };
        console.log('[visual] MINI-DRAG:', JSON.stringify({
          focusable: health.focusable, hud: health.hudPointerDown, map: health.mapPointerDown,
          duringDrag: health.duringDrag, pointerUp: health.pointerUp, afterDrag: health.afterDrag,
          tabIndex: health.hudTabIndex, clip: health.bodyClip, rotFixed: health.rotFixed,
          iconSizes: health.iconSizes, badges: health.badgeShapes, clickThrough: health.clickThrough,
        }));
      }

      // 7) 恢复现场：确保小地图最终处于可见状态并截图
      if (!miniAlive()) createMiniWindow('visual-test-restore');
      await new Promise((r) => setTimeout(r, 1500));
      console.log('[visual] MINI final:', JSON.stringify(miniStatus()));
      if (miniAlive()) {
        const img2 = await miniWin.webContents.capturePage();
        fs.writeFileSync(path.join(outDir, 'mini-recovered.png'), img2.toPNG());
        console.log('[visual] mini-recovered.png saved');
      }
    } catch (e) { console.error('[visual] mini health test failed', e); }
    console.log('[visual] renderer errors:', errors.length ? JSON.stringify(errors, null, 2) : 'NONE');
    app.exit(0);
  }, 20000);
}
// ---- 慢 IPC 探针：每个 handler 包一层计时，超过 150ms 才写一行日志（平时完全静默）----
// 排查"点一下卡一秒"时，这一行直接指出**是哪个通道、卡了多久**，不用再靠猜。
// 必须放在任何 ipcMain.handle(...) 注册之前（注册都在 setupIpc() 里，由 whenReady 之后调用）。
const rawIpcHandle = ipcMain.handle.bind(ipcMain);
ipcMain.handle = (channel, fn) => rawIpcHandle(channel, async (...args) => {
  const t0 = Date.now();
  try {
    return await fn(...args);
  } finally {
    const ms = Date.now() - t0;
    if (ms >= 150) { try { appLog(`[卡顿] 处理 ${channel} 耗时 ${ms}ms`); } catch {} }
  }
});

app.whenReady().then(async () => {
  // 兼容模式：argv 里没有 --no-sandbox 就先带参数重启自己（appendSwitch 对渲染进程沙箱无效）。
  // 这一步在**建任何窗口之前**，所以用户不会看到闪一下的窗口。
  if (relaunchForSandbox) {
    crashLog('[沙箱] 兼容模式：argv 里没有 --no-sandbox，带参数重启自己'
      + '（Electron 33 上 appendSwitch 改不动渲染进程沙箱）');
    if (await relaunchApp({ sandbox: true })) return;
    crashLog('[沙箱] 自动重启失败，继续初始化；可手动带 --no-sandbox --disable-gpu-sandbox 启动');
  }
  // 启动分段计时（用户 2026-11-25 报「打开就黑」，日志里 [卡顿] 卡了 84 秒但看不出卡在哪）：
  // 每完成一步打一行耗时，下次直接定位。
  const __boot = Date.now();
  // 分段计时用 crashLog（同步直写）：appLog 是 200ms 缓冲 + 异步 append，
  // 一旦启动段冻死/崩掉，缓冲里的 [启动] 行就永远看不到（2026-12-15 白屏日志正是如此）。
  const LAP_CN = { recovery: '恢复检查', splash: '启动画面', loadSettings: '读取设置', 'mapsData.load': '加载地图数据', setupIpc: '注册窗口通信', createMainWindow: '创建主窗口' };
  const __lap = (label) => { try { crashLog(`[启动] 阶段「${LAP_CN[label] || label}」完成，累计 ${Date.now() - __boot}ms`); } catch {} };

  // **第一行必须是版本 + 构建时间**（2026-11-30 血的教训）：
  // package.json 的 version 一直没升，于是"今天编的包"和"11-26 编的包"都叫 2.6.6 ——
  // 用户报 bug 时拿着日志根本分不清跑的是哪份代码，白排查一轮。
  // 构建时间取 app.asar 的 mtime（打包后 app.getAppPath() 就是这个文件），源码运行时取 main.js。
  appLog(`[启动] 版本 ${app.getVersion()}，构建 ${buildStamp()}，Electron ${process.versions.electron}`
    + `，平台 ${process.platform}-${process.arch}，数据目录 ${USER_DATA_DIR}`);

  // 子进程日志落点的结论（见上面 isolateChildCwd 那段）：用户报"根目录冒数字文件"时，
  // 这两行就能说清是"已经修好了"还是"这台机器上目录不可用、还在漏"。
  for (const m of childLogMsgs.splice(0)) appLog(m);
  appLog(CHILD_LOG_SETUP.chdir
    ? `[日志] 子进程日志目录：${CHILD_LOG_SETUP.dir}（按进程号命名的文件都落在这里，不再污染软件目录）`
    : '[日志] 子进程日志目录未启用：按进程号命名的文件仍会落在当前工作目录');

  // 上次异常退出（崩了/被强杀）：Chromium 的缓存和 Local State 可能只写了一半，
  // 换回任何版本都会接着崩（用户 2026-11-25「黑屏之后所有版本都用不了」）。
  // 清掉再重启一次，**只清一次**（cache-cleared.flag），避免"清了还崩→再清"的死循环。
  if (crashedLastRun) {
    // 上次没正常退出：先把 Chromium 那边记的沙箱/断言原因摘出来（那一轮自己来不及读）
    dumpSandboxDiagFromLastRun();
    // 台账：上一轮是"没走到首帧就死了"。如果它自己没记原因（比如主进程直接 CHECK 退出、
    // 来不及写任何东西），这里补一条，否则下一轮完全不知道发生过崩溃。
    const prevState = readRecoveryState();
    if (!prevState || !prevState.reason) {
      noteRecoveryState({ reason: 'crash-before-first-frame', bump: true });
    }
  }
  // 主动重启（--relaunched-child）跳过"清缓存 + 再重启"：那不是崩溃，是我们在自救
  if (crashedLastRun && !RELAUNCHED_CHILD) {
    if (!cacheCleared) {
      cacheCleared = true;
      try { fs.writeFileSync(CACHE_CLEARED_FLAG, new Date().toISOString()); } catch {}
      appLog('[界面] 上次异常退出，已清理 Chromium 缓存并准备重启');
      clearChromiumCache();
      if (await relaunchApp()) return;
      appLog('[界面] 缓存恢复重启失败，继续初始化当前进程');
    }
    appLog('[界面] 上次异常退出，但缓存已经清过一次，不再重复清理');
    // 本次仍在运行，必须保留 running.flag；否则再崩一次也检测不到。
  }
  __lap('recovery');

  // GPU 诊断（用户 2026-11-25 黑屏）：把显卡/驱动/硬件加速状态记下来，崩溃时能直接判断
  // 是不是 GPU 层的问题，不用再猜。child-process-gone 专门抓 GPU 进程崩溃 —— 以前只监听
  // 渲染进程，GPU 进程崩了完全看不见（渲染进程只是被连累）。
  try {
    app.on('child-process-gone', (_e, details) => {
      const code = details && details.exitCode;
      const hex = Number.isFinite(code) ? '0x' + (code >>> 0).toString(16).toUpperCase() : '?';
      appLog(`[子进程] ${(details && details.type) || '未知'} 进程结束：原因 ${(details && details.reason) || '未知'}，退出码 ${code}（${hex}）`);
      // 只有 GPU 进程崩了才算 GPU 问题；渲染进程崩是沙箱/CHECK 问题
      if (details && details.type === 'GPU' && details.reason === 'crashed') {
        gpuProcessCrashed = true;
        // GPU 进程崩了 = 接下来只能软件合成：把结论直接钉死，别再等下一次 getGPUInfo
        gpuInfoSettled = true;
        gpuSoftwareRender = true;
        appLog('[显卡] GPU 进程崩溃，已改用软件渲染');
        if (gpuMonitorLast !== 'software') setGpuMonitorTransition('software', 'GPU 进程崩溃');
      }
      // GPU 进程崩了 → 之后是软件合成。**不需要重建浮窗**：实测软件合成下透明窗口
      // 照样正常显示（见 shouldUseOpaqueWindows 的说明），浮窗透不透明也不再由它决定。
    });
    const gfs = app.getGPUFeatureStatus(); appLog(`[显卡] 渲染功能：2D 画布 ${gpuFeatCn(gfs['2d_canvas'])}，GPU 合成 ${gpuFeatCn(gfs.gpu_compositing)}，光栅化 ${gpuFeatCn(gfs.rasterization)}，WebGL ${gpuFeatCn(gfs.webgl)}`);
    // 先把当前合成方式定下来，别等第一个浮窗建出来才现算
    shouldUseOpaqueWindows(true);
    // 首次 GPU 结论延后到进程就绪后（用户 2026-12-23）：whenReady 第一时间 GPU 进程还没
    // 初始化完，getGPUFeatureStatus 一律报 disabled_software，立刻 settle 会把硬件加速误钉成
    // 静默降级。等到 ~2s 后用 **basic** 定论：实测硬件加速下 complete 要 1091ms（枚举双显卡
    // 驱动/GL 扩展）、basic 仅 32ms，而判定只认 gpu_compositing、设备指纹 basic 也全有 ——
    // 用 complete 就是"开软件卡一秒、卡完才显示渲染模式"的元凶（用户 2026-12-23）。
    // 真实 GL 串只在用户手动点「刷新」时才用 complete 取（见 gpu:refresh）。
    setTimeout(() => {
      app.getGPUInfo('basic').then((info) => {
        settleGpuInfo(info);
      // 笔记本双显卡诊断（用户 2026-11-25 定位到的共同点：出问题的全是笔记本 GPU）：
      // Optimus 架构下 Chromium 常常一个 GPU 都激活不了（active 全 false），
      // GPU 进程初始化失败 → 沙箱 CHECK 崩（0x80000003）。台式机单卡不会有这问题。
      try {
        const devs = (info && info.gpuDevice) || [];
        const real = uniqueGpuDevices(devs); // 按 vendor/device/driver 去重，排除 Microsoft 基本显示适配器
        // basic 的 active 标志在 Optimus 双卡硬件加速下也可能全 false（实测 basic 报 0、complete 才报 1），
        // 不能拿它当"双卡都没激活"告警的依据；既然判定认 gpu_compositing，激活数也按合成状态推：
        // 硬件加速 = 至少 1 块在干活，软件合成 = 0 块。
        const activeCount = gpuSoftwareRender ? 0 : Math.max(1, real.filter((d) => d.active).length);
        const vendors = [...new Set(real.map((d) => d.vendorId))]
          .map((v) => ({ 0x10de: 'NVIDIA', 0x1002: 'AMD', 0x8086: 'Intel' }[v] || ('0x' + v.toString(16))));
        const laptop = real.length >= 2;
        appLog(`[显卡] 检测到 ${real.length} 块显卡（${vendors.join('、') || '未知'}），已激活 ${activeCount} 块${laptop ? '，疑似笔记本双显卡' : ''}`);
        // **软件合成时所有设备都 active:false，这是必然的，不是"高危场景"**（2026-11-30 修）。
        // 原来不看合成方式就报"双显卡一个都没激活"，于是每条软件模式的日志都在喊高危 ——
        // 纯噪声，排查时反而会把人往错误方向带。
        if (laptop && activeCount === 0 && !gpuSoftwareRender) {
          appLog('[显卡] 双显卡都没有激活，容易黑屏：请在显卡控制面板把本程序设为「高性能独显」');
        } else if (laptop && activeCount === 0) {
          appLog('[显卡] 双显卡都未激活，但当前是软件渲染，属正常现象');
        }
        // 记下显卡指纹：下次崩溃写沙箱标记时带进去，驱动一换标记就自动失效
        try {
          const sig = real.map((d) => `${(d.vendorId || 0).toString(16)}:${(d.deviceId || 0).toString(16)}@${d.driverVersion}`).join('|');
          if (sig) {
            const prev = lastKnownGpuSig();
            // 驱动/显卡和上次不一样，而兼容模式标记还在：当场作废，别让用户"更新完驱动还是黑屏"。
            // （模块加载时也能比，但那时拿到的是上一次运行的指纹，要等下一次启动才生效 ——
            //   用户会以为更新驱动没用，所以这里主动作废一次。）
            if (prev && prev !== sig && fs.existsSync(SANDBOX_FLAG)) {
              try { fs.unlinkSync(SANDBOX_FLAG); } catch {}
              appLog('[沙箱] 显卡或驱动有变化（' + prev + ' → ' + sig + '）：兼容模式标记已作废，下次启动会重新尝试正常沙箱');
            }
            fs.writeFileSync(GPU_DRIVER_FILE, JSON.stringify({ at: new Date().toISOString(), sig }));
          }
        } catch {}
      } catch {}
      // 静默降级留痕（GPU 起不来但进程没崩的那种）
      noteGpuDegradedIfNeeded(info);
      }).catch((e) => appLog('[显卡] 获取失败：' + ((e && e.message) || e)));
    }, 2000);
  } catch (e) {
    appLog('[显卡] 诊断信息收集失败：' + ((e && e.message) || e));
  }
  // 系统内存（软件渲染也崩时，V8 内存不足同样报 0x80000003，这条能排除 OOM）
  try {
    const gb = (n) => (n / 1073741824).toFixed(1);
    appLog(`[系统] 内存 ${gb(os.totalmem())} GB（空闲 ${gb(os.freemem())} GB），系统 ${os.release()}，${os.cpus().length} 核`);
  } catch {}
  // 软件渲染时明确告诉用户怎么恢复（更新驱动后标记还在，等于白更新）
  if (gpuSoftwareMode) {
    appLog(`[显卡] 当前是软件渲染（之前崩溃后自动切换的）。更新显卡驱动后，删掉 ${GPU_CRASH_FLAG} 再启动即可恢复硬件加速`);
  }
  // 沙箱状态（用户 2026-11-25 黑屏的真凶：沙箱初始化失败 → 0x80000003）
  // **按真实状态打印**（2026-11-30 修）：原来只要 argv 里没有 --enable-sandbox 就打印"已禁用"，
  // 沙箱明明开着也这么写 —— 排查时被这句话带偏过不止一次。
  appLog(`[沙箱] ${sandboxDisabled
    ? (safeMode ? '已禁用（安全模式）'
      : sandboxFromCrash ? '已禁用（崩溃兜底标记，7 天或换驱动后自动恢复）'
        : '已禁用（命令行 --no-sandbox）')
    : '已开启'}${sandboxDisabled ? ' --no-sandbox --disable-gpu-sandbox' : ''}`);
  // 显式 --sandbox-diag 才异步只读查 ACL；默认不阻塞首屏、不改变安装目录权限。
  ensureAppContainerAcl();
  // 缓存状态（诊断"升级用户旧缓存损坏"）：有缓存 + 首帧崩 = 高度可疑
  try {
    const parts = ['Cache', 'GPUCache', 'Code Cache'].map((d) => d + (fs.existsSync(path.join(USER_DATA_DIR, d)) ? '有' : '无'));
    appLog('[缓存] 缓存目录：' + parts.join('、'));
  } catch {}
  // 安全模式（上次连首帧都没画出来）：必须写进日志，否则用户只会觉得"这次怎么这么卡/这么丑"
  if (safeMode) {
    appLog('[安全模式] 上次启动没显示出窗口就退出了，本次改用软件渲染和不透明浮窗。'
      + '如果这次能正常打开，说明问题出在显卡渲染；正常退出后会自动解除');
  }
  // 静默验收实例：留一行证据，验收脚本/排查时能确认这次确实没抢用户焦点
  if (VERIFY_QUIET) appLog('[自检] 静默实例：窗口透明(0)、不可聚焦、鼠标穿透，不会干扰当前窗口');
  // app:// 的处理器必须**先于任何窗口创建**：启动图窗口一创建就 loadURL('app://…')，
  // 那时若还没有处理器，Chromium 不认这个自定义 scheme，会把这次顶层导航当**外部协议**
  // 甩给 Windows ShellExecute，弹出「获取打开此'app'链接的应用」——
  // 用户反馈的"每次启动一个弹窗"就是这个。**不要把这行挪到 createSplashWindow() 之后。**
  registerAppProtocol();
  // 启动图越早越好（紧跟着协议注册，放在其余初始化之前）：便携包的 NSIS 启动图在拉起
  // 应用前就销毁了，到主窗口画出来之间这一段只有这张应用内启动图能顶上。
  // registerAppProtocol() 只是登记一个处理器、不碰磁盘，所以它不会推迟启动图出现。
  createSplashWindow();
  __lap('splash');
  settings = loadSettings();
  __lap('loadSettings');
  // 把 loadSettings 里的一次性迁移（尤其 quests.filtersRev）立刻落盘：
  // 否则老存档每次启动都被 migrateQuestFilters 当成"还没搬过"，任务筛选会被反复重置。
  saveSettings();
  // 小地图形状**不再改用户设置**（2026-11-30 修）。
  // 原来兜底时把 settings.miniShape 直接改成 'square' 并记一个 miniShapeAutoSwitched：
  // 用户改回圆形 → 不透明窗口下圆外又露出底色 → 又黑；再改回方形 → 又丑。
  // 现在形状由"窗口透不透明"在运行时决定（payload.miniOpaque → 渲染层 applyMiniShape），
  // 用户设置原样保留，退出兼容模式后自动恢复圆形。
  if (settings && settings.miniShapeAutoSwitched) {
    // 老存档里那个一次性开关已经没用了，清掉免得下次又被当成"用户改过"
    delete settings.miniShapeAutoSwitched;
    saveSettings();
  }
  // 卡顿探针：从这一刻起，主进程被同步调用拖住超过 300ms 就会在 app.log 留一行
  startLagWatchdog();
  // 记下 load() 的返回值：下面要用它的 fetchedAt（以前是再读一遍 6.2MB 的文件取这一个字段）
  const mapsLoaded = mapsData.load(path.join(DATA_DIR, 'maps-dump.json'), { dataRoot: DATA_DIR });
  __lap('mapsData.load');
  // 人工补录点位（上游缺漏，见 data/manual-extracts.json）
  const manual = mapsData.manualStats();
  if (manual && manual.applied) appLog(`[数据] 人工补录点位：+${manual.applied} 个（${manual.maps.join('、')}）`);
  else if (manual && manual.skipped) appLog(`[数据] 人工补录点位：上游已补全，跳过 ${manual.skipped} 条`);
  // 撤离点条件标注（储备站 D-2 拉闸这类，见 data/extract-conditions.json）
  const cond = mapsData.conditionsStats();
  if (cond) appLog(`[数据] 撤离点条件：标注 ${cond.applied} 条（${(cond.maps || []).join('、') || '无'}）${cond.tableMissing ? '（条件表缺失）' : ''}`);
  // 手动标注（世界坐标，独立文件）
  annotations.load(ANNOTATIONS_FILE);
  const ast = annotations.stats(); appLog(`[数据] 手动标注已加载：${ast.maps} 张图，${ast.strokes} 笔手绘，${ast.points} 个标点`);
  // 不再为了取 fetchedAt 把 6.2MB 的 maps-dump 再读再解析一遍（load() 已经解析过了，
  // 现在从返回值里拿）。这一行以前在启动时白花两三百毫秒。
  // 启动就把查价索引踢到后台建（worker，不阻塞）：等用户第一次查价/看任务物资时它已经好了
  warmEconIndex();
  state.mapsVersion = (mapsLoaded && mapsLoaded.fetchedAt) || null;
  state.appVersion = app.getVersion();
  // 构建时间也发下去（关于弹窗里显示）：验证"自动更新到底有没有把文件换掉"时，
  // 光看版本号不够 —— 版本号是手写的，构建时间是文件本身的 mtime，骗不了人。
  state.buildStamp = buildStamp();

  // 启动地图（用户 2026-11-21）：「每次打开默认是上一次开启的地图，第一次打开就放中心区」。
  // 放在 createMainWindow() 之前：窗口一建好就会来拉一次 state，这里先摆好就不会先闪一下空图。
  {
    const last = settings.lastMapId ? mapsData.getById(settings.lastMapId) : null;
    const first = mapsData.listMaps()[0];
    const start = last || mapsData.getByKey('ground-zero') || (first && mapsData.getById(first.id)) || null;
    if (start) {
      broadcast({ mapId: start.id, mapKey: start.key, floor: 'auto', lastMapSource: 'startup' });
      appLog(`[主地图] 启动地图：${start.name}（${last ? '上次打开的' : '首次打开，默认中心区'}）`);
    }
  }

  Menu.setApplicationMenu(null); // app:// 的协议处理器已在 whenReady 第一句注册（见上面的说明）
  startKeyHelper(); // 常驻"Ctrl 是否按着"助手（雷达的 Ctrl 拖动用它判定）
  setupIpc();
  __lap('setupIpc');
  createMainWindow();
  __lap('createMainWindow');
  // 首帧之后再跑耗时的游戏目录探测（loadSettings 里只记标记，避免卡启动）
  if (pendingGameDirDetect) setTimeout(runDeferredGameDirDetect, 3000);
  // 走到这里 = 主进程活到了建窗。如果下次启动时 app.log 没有 `[启动] 主窗口首帧已显示`，
  // 就说明死在"建窗之后、首帧之前"——那是 safeMode 的判据。
  appLog('[启动] 主窗口已建，等待首帧');
  // startWatchers() 挪到主窗口 ready-to-show 之后（见 createMainWindow 里）：
  // LogWatcher 首次要同步扫几百个会话目录（readdirSync + 每个 statSync），慢盘上能卡
  // 几十秒（用户 2026-11-25 报「打开就黑」，日志里 [卡顿] 主进程卡了 84 秒）。
  // 卡在首屏之前，主进程不响应 IPC，前端拿不到数据 —— 表现就是黑屏。
  syncAutoShot(); // 定时自动截图（默认关：关闭时只是把状态推给界面）
  syncRoom(); // 房间功能（默认关：settings.room.enabled = false 时这里什么都不做）
  syncLocalServer(); // 本机服务端（默认关：勾了「开机自动开房」才会起）
  if (settings.miniVisible) createMiniWindow('startup');
  startMiniWatchdog();
  // 全局输入钩子：默认跟原来一样启动就装；勾了「仅在塔科夫启动时使用快捷键」才改成
  // 只在塔科夫运行期间装（见 syncInputHookForGame / applyHookOnlyWhenGameRunning）
  if (settings.hookOnlyWhenGameRunning) startInputHookGameWatch();
  else startInputHook();

  // OCR 查价（快捷键可在设置页改，默认 F3）：截取鼠标上方小区域识别物品名，查跳蚤价+商人价
  applyOcrHotkey(settings.ocrHotkey);
  // 自动截图开关（默认 F4，可在设置页改）：按一下开/关定时自动截图
  applyAutoShotHotkey(settings.autoShotHotkey);
  // 小地图雷达开关（默认 F6）：按一下等同顶栏「小地图雷达」按钮
  applyMiniHotkey(settings.miniHotkey);
  applyHotkey('bigMapHotkey', settings.bigMapHotkey, 'F7', (o) => { toggleBigMap(true, o); });
  // 大地图热键跟随「鼠标是否锁定」：锁着（正在操作角色）才占用，解锁立刻释放（用户 2026-12-07）。
  // 轮询 800ms：globalShortcut 是"先注册才拦得住"，间隔太大就会漏掉刚锁上那一下的按键。
  syncSystemHotkeysForLock(true).catch(() => {});
  if (!systemHotkeyTimer) {
    systemHotkeyTimer = setInterval(() => { syncSystemHotkeysForLock().catch(() => {}); }, 800);
  }
  // **启动就预热前台检测助手**（用户 2026-11-29：多人反馈"刚开始 F7 按不了、自动截图不生效，
  // 打两局后自己好了"）。根因是 PowerShell 助手首次 spawn 要好几秒，这期间
  // gameForegroundNow() 返回 null → 热键不注册、inRaidNow 判不了 —— 全是"等一下就好"的症状。
  // 这里提前拉起来，用户进第一局时助手已经热了。
  setTimeout(() => { gameForegroundNow().catch(() => {}); }, 1200);
  // 雷达大小快捷调节（用户 2026-11-23/24）：统一走 applyMiniSizeHotkeys（含开关）
  applyMiniSizeHotkeys();
  // 自动健身宏（默认关，默认 F9 双击）
  applyFitnessMacroHotkey(settings.fitnessMacroHotkey);

  // 后台自动更新资料库/任务数据（延迟 5 秒，超 24h 才联网刷新，不阻塞启动）
  startAutoUpdate();

  // OCR 引擎：**延后到首屏之后再启动**（用户 2026-11-25 连报两个「打开就黑」）。
  // 原来一打开就拉：onefile 解包 880MB + 清理 9000 个残留文件，慢盘上直接把磁盘 IO
  // 占满几十秒（日志里 [卡顿] 主进程卡 84 秒），主进程读数据、渲染进程加载资源全被拖死，
  // 最后渲染进程还崩了（0x80000003）。先让界面出来，OCR 晚 5 秒再慢慢加载。
  setTimeout(() => {
    (async () => {
      try { await cleanOcrTmpLeftovers(); } catch {}
      initPaddleOcr().catch(() => {});
    })();
  }, 5000);

  // 预热 OCR 浮窗（建好但不显示）：第一次按查价快捷键不再现建窗口，
  // 否则 Windows 建窗那一下会抢激活，把任务栏顶出来、塔科夫掉焦点。
  setTimeout(() => {
    appLog('[启动] 预热 OCR 浮窗');
    prewarmOcrOverlays();
    appLog('[启动] 预热完成');
  }, 1500);

  // 兜底自检：不改环境，直接触发"渲染进程 launch-failed"那条分支。
  //
  // 为什么需要它：真正的沙箱失效在正常机器上**复刻不出来**（实测把安装目录的 AppContainer
  // 权限全删了照样能启动 —— 那条 ACL 只对 GPU 进程的 LPAC 有效，管不到渲染进程）。
  // 想在正常机器上验证"崩了之后程序会不会正确自救"，只能直接把事件喂给处理函数。
  //   预期：写 no-sandbox.flag → 带 --no-sandbox 重启 → 新进程以「已禁用（命令行）」起来
  if (process.argv.includes('--simulate-launch-failed')) {
    setTimeout(() => {
      appLog('[测试] 模拟渲染进程启动失败（直接触发兜底分支，不改系统环境）');
      try {
        mainWin.webContents.emit('render-process-gone', {}, { reason: 'launch-failed', exitCode: 18 });
      } catch (e) { appLog('[测试] 触发失败：' + ((e && e.message) || e)); }
    }, 3000);
  }

  // html 冒烟自检： npm run smoke（3 秒后自动退出）
  if (process.argv.includes('--smoke-test')) {
    setTimeout(() => {
      console.log('[smoke] OK windows=' + BrowserWindow.getAllWindows().length);
      app.exit(0);
    }, 4000);
  }

  // 可视化自检： npm run visual-test
  // 自动截取主窗口与小地图窗口到 test-artifacts/，并收集渲染层报错
  if (process.argv.includes('--visual-test')) runVisualTest();

  // 大地图"重建 vs 常驻"实测： npm start -- --bigmap-bench
  if (process.argv.includes('--bigmap-bench')) {
    setTimeout(() => { runBigmapBench(3).catch((e) => { console.error('[bench] 失败', e); app.exit(1); }); }, 2500);
  }

  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createMainWindow(); });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', () => {
  reallyQuit = true;
  destroyAppTray();
  // 正常退出：删掉异常退出标记，下次启动就不会误清缓存
  try { fs.rmSync(RUNNING_FLAG, { force: true }); } catch {}
  // 同时删掉"首帧已显示"标记：正常退出 = 下次不需要安全模式
  try { fs.rmSync(SHOWN_FLAG, { force: true }); } catch {}
  try { fs.rmSync(CACHE_CLEARED_FLAG, { force: true }); } catch {} // 健康退出后下次独立故障重新计级
  flushSettingsSync(); // 配置是合并+异步写的，退出前把最后那点改动同步补上
  // 日志也是异步缓冲的：退出前把队列里最后那点同步落盘，否则最近 200ms 的诊断信息会丢
  try {
    if (appLogQueue.length) { fs.appendFileSync(path.join(app.getPath('userData'), 'app.log'), appLogQueue.join('')); appLogQueue = []; }
  } catch {}
  if (lagWatchdog) { clearInterval(lagWatchdog); lagWatchdog = null; }
  if (miniWatchdog) { clearInterval(miniWatchdog); miniWatchdog = null; }
  questShotCleanup(); // 截图添加任务的临时目录别留在 %TEMP% 里
  stopMiniDrag('quit');
  stopMiniPan('quit');
  try { restoreMouseAfterBigMap('程序退出'); } catch {}
  stopKeyHelper();
  stopAutoShot();
  stopFitnessMacro();
  // 闲置回收用的定时器全部停掉，否则退出后事件循环还会被它们拖着
  stopEconIdleWatch();
  cancelOverlayIdle();
  try { globalShortcut.unregisterAll(); } catch {}
  disarmBigmapCloseKeys();
  // 系统级键鼠钩子也要显式卸掉：留着的话进程退出阶段还可能回调进来，
  // 对着已经销毁的窗口发消息就是一条 "Object has been destroyed"（用户报的关闭报错之一）。
  if (inputHookGameTimer) { clearInterval(inputHookGameTimer); inputHookGameTimer = null; }
  stopInputHook('程序退出');
  if (ocrBoxWin && !ocrBoxWin.isDestroyed()) { try { ocrBoxWin.close(); } catch {} }
  if (ocrPriceWin && !ocrPriceWin.isDestroyed()) { try { ocrPriceWin.close(); } catch {} }
  // 常驻 OCR 进程要显式杀掉：Windows 上父进程退出不一定带走子进程，
  // 留一个 300MB 的 paddle_ocr.exe 在后台是最亏的内存泄漏。
  // （这是它**唯一**会被结束的时机 —— 平时不再有空闲回收，见 paddleProc 那段的说明）
  if (paddleProc) { try { paddleProc.stdin.write('quit\n'); } catch {} try { paddleProc.kill(); } catch {} paddleProc = null; paddleReady = false; }
  if (logWatcher) logWatcher.stop();
  if (questLogWatcher) questLogWatcher.stop();
  if (shotWatcher) shotWatcher.stop();
  if (room) room.destroy();
  // 本机服务端：不等它关完（before-quit 里不能 await），但要先把连接掐掉，
  // 否则 Windows 上会留一个监听端口的僵尸进程
  if (localServer.running()) {
    try { localServer.stop(); } catch {}
  }
});
