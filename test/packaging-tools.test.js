'use strict';

/**
 * 打包后 tools/ 里的抓取脚本要被**主进程 spawn 的纯 node 子进程**执行。
 *
 * 2026-11-22 的坑：`tools/**` 解包了，但 `src/**` 留在 app.asar 里，
 * 于是 `fetch-economy.js` 的 `require('../src/game-mode')` 在子进程里加载不到 ——
 * 表现是 economy-dump 每 3 分钟"刷新失败"，89ms 就退出；而只用 fs/path 的
 * fetch-market.js 一切正常，看起来像"网络问题"，其实根本不是。
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const build = pkg.build || {};
const unpacked = build.asarUnpack || [];

test('主进程会 spawn 的抓取脚本，它们的 ../src 依赖必须在解包目录里', () => {
  const scripts = ['fetch-economy.js', 'fetch-market.js', 'fetch-quests.js', 'fetch-bosses.js']
    .filter((n) => fs.existsSync(path.join(ROOT, 'tools', n)));
  assert.ok(scripts.length >= 2, '没找到抓取脚本？');

  const needSrc = [];
  for (const n of scripts) {
    const code = fs.readFileSync(path.join(ROOT, 'tools', n), 'utf8');
    if (/require\(['"]\.\.\/src\//.test(code)) needSrc.push(n);
  }
  assert.ok(needSrc.includes('fetch-economy.js'), 'economy 居然不依赖 src 了？那这条测试可以删');

  // src 必须解包：子进程读不到 asar 归档
  assert.ok(unpacked.includes('src/**'), `tools 依赖 src，但 asarUnpack 里没有 src/**（${needSrc.join('、')} 会崩）`);
  assert.ok(unpacked.includes('tools/**'), 'tools 本身没解包');
});

test('这些脚本还在打包清单里（否则解包也没东西可解）', () => {
  const files = build.files || [];
  const joined = files.join('|');
  assert.ok(/src\/\*\*/.test(joined), 'files 里没有 src/**');
  // files 是逐个列的（不是 tools/** 通配），所以按名字查
  for (const n of ['tools/fetch-economy.js', 'tools/fetch-market.js']) {
    assert.ok(files.includes(n), );
  }
});

test('unpackedPath 会把脚本指到 .unpacked 下的真实路径', () => {
  const main = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
  assert.match(main, /unpackedPath\(path\.join\(REPO_ROOT, 'tools', script\), app\.isPackaged\)/,
    '没走 unpackedPath，打包后子进程读不到脚本');
  // 抓取失败时至少留一句"缺少脚本"的日志，别再静默
  assert.match(main, /缺少抓取脚本/, '脚本缺失时没有日志');
});
