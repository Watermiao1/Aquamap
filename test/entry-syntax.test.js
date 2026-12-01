'use strict';

/**
 * 入口文件的**真实语法检查**。
 *
 * 为什么要单独一条：这个项目的绝大多数测试是"读源码做静态断言"，
 * 它们不会 require 主进程入口。2026-11-12 改日志判定合并规则时，
 * `const mode = ...` 写了两遍 —— `npm test` 821 项全绿，但 `main.js` 一加载就抛
 * `SyntaxError: Identifier 'mode' has already been declared`，Electron 窗口根本起不来。
 * 是 UI 验收脚本（起真实例）才把它暴露出来的。
 *
 * 所以这里用 `node --check` 对入口做一次**编译**：纯语法、不执行、不依赖 Electron，
 * 几毫秒就能挡住"静态断言全绿但程序打不开"这类事故。
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');

const CJS_ENTRIES = [
  'main.js',
  'src/game-mode.js',
  'src/auto-show.js',
  'src/quests-data.js',
  'src/parsers.js',
  'src/log-watcher.js',
];
const ESM_ENTRIES = [
  'renderer/map.js',
  'renderer/library.js',
  'renderer/minimap.js',
  'renderer/common/quest-progress.js',
  'renderer/common/quest-filter.js',
];

test('主进程入口：每个都要能被 node 编译（挡住重复声明 / 括号错位）', () => {
  for (const rel of CJS_ENTRIES) {
    assert.ok(fs.existsSync(path.join(ROOT, rel)), `${rel} 不存在`);
    const r = spawnSync(process.execPath, ['--check', path.join(ROOT, rel)], { encoding: 'utf8' });
    assert.strictEqual(r.status, 0, `${rel} 语法错误：\n${r.stderr}`);
  }
});

test('渲染层入口：按 ESM 语法编译（.js 会被当成 CJS，先复制成 .mjs）', () => {
  const os = require('node:os');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'takov-syntax-'));
  try {
    for (const rel of ESM_ENTRIES) {
      const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      const out = path.join(tmp, path.basename(rel, '.js') + '-' + (rel.split('/').length) + '.mjs');
      fs.writeFileSync(out, src);
      const r = spawnSync(process.execPath, ['--check', out], { encoding: 'utf8' });
      assert.strictEqual(r.status, 0, `${rel} 语法错误：\n${r.stderr}`);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
