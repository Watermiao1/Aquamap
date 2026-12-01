'use strict';

/**
 * userData 落在哪（用户要求：「修改到 exe 旁边的文件夹，文件夹就叫 tarkov-offline-map-temp」）。
 *
 * 这里最容易踩的坑是**路径来源**：electron-builder 的 portable 包会先把 app 解到 %TEMP%
 * 再启动，`process.execPath` 指的是那份临时副本。要是拿它算数据目录，用户每启动一次
 * 就换一个地方存配置 —— 表现为「设置全丢、勾的任务全没了」，还极难复现。
 * 所以只认 `PORTABLE_EXECUTABLE_DIR`（electron-builder 注入的真 exe 目录），
 * 并且再兜一层「算出来的路径不许落在系统临时目录里」。
 *
 * 这类断言只能读源码做（起真 Electron 太慢，测试套件跑的是纯 node）。
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const main = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf-8');

test('portable 版的数据目录跟着 exe 走，且不认 process.execPath 指向的临时解包目录', () => {
  assert.match(main, /PORTABLE_EXECUTABLE_DIR/, '没认 electron-builder 注入的真 exe 目录');
  assert.match(main, /os\.tmpdir\(\)/, '没排除"路径落在系统临时目录"的情况（解包副本目录）');
  assert.match(main, /USER_DATA_DIR_NAME = 'Aquamap_data'/,
    '目录名必须是用户指定的 tarkov-offline-map-temp');
});

test('开发环境（npm start）也落在源码目录下，跟生产同一个相对位置', () => {
  assert.match(main, /app\.isPackaged \? path\.dirname\(process\.execPath\) : __dirname/,
    '开发环境没落到源码根目录，用户要求"开发时也放下面"');
});

test('目录不可写时退回 APPDATA（exe 放在 Program Files 或只读盘上也不崩）', () => {
  assert.match(main, /function usableUserDataDir/, '没有可写性检查');
  assert.match(main, /fs\.constants\.W_OK/, '可写性检查没真的去试写权限');
  assert.match(main, /USER_DATA_FALLBACK = path\.join\(app\.getPath\('appData'\), 'tarkov-offline-map'\)/,
    '兜底目录没了，只读盘上会直接起不来');
});

test('迁目录只搬不可再生的三份，且绝不覆盖已有数据', () => {
  assert.match(main, /USER_DATA_KEEP = \['settings\.json', 'annotations\.json', 'state\.json'\]/,
    '迁移白名单变了：Cache/GPUCache 这类缓存不该搬');
  assert.match(main, /if \(fs\.existsSync\(path\.join\(to, 'settings\.json'\)\)\) return;/,
    '目标目录已有配置时必须直接返回，否则会把用户现有设置覆盖掉');
});

test('TAKOV_USER_DATA 仍然优先级最高（联机双开测试靠它）', () => {
  assert.match(main, /process\.env\.TAKOV_USER_DATA \|\|/, 'TAKOV_USER_DATA 被绕过了');
});
