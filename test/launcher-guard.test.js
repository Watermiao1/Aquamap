'use strict';

/**
 * 方案 3（portable 外壳隔离）的**可自动验证部分**。
 *
 * 真正的外壳竞争发生在 electron-builder 生成的 stub 里，那是二进制，只能真机验。
 * 这里能锁死的是我们自己的防线：
 *   1. 启动器源码里必须有"等待上一代退出"的逻辑，而且**必须有超时**（不能把用户卡死）；
 *   2. 启动器不能因为等待失败就拒绝启动（只读等待，超时照常拉起）。
 *
 * 为什么用源码断言而不是行为测试：C# 启动器没法在 node 里跑。
 * 所以这里断言的是"逻辑还在不在"，措辞改一改没关系，删掉关键分支一定会红。
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const LAUNCHER = path.join(__dirname, '..', 'launcher', 'Program.cs');

function launcherSource() {
  return fs.readFileSync(LAUNCHER, 'utf8');
}

test('启动器：必须等上一代同名进程退出（防两代外壳同时解包/删目录）', () => {
  const src = launcherSource();
  assert.match(src, /GetProcessesByName/, '必须按进程名找上一代实例');
  assert.match(src, /Thread\.Sleep/, '必须有轮询等待');
  assert.match(src, /等待上一代进程退出/, '必须有等待留痕，出问题能查');
});

test('启动器：等待必须有上限，超时就照常启动（任何情况下不能把用户卡住）', () => {
  const src = launcherSource();
  const m = src.match(/waited\s*>=\s*(\d+)/);
  assert.ok(m, '必须有超时判断');
  const limit = Number(m[1]);
  assert.ok(limit > 0 && limit <= 15000, `超时上限应在 15 秒内，实际 ${limit}ms`);
  assert.match(src, /超时.*继续启动/, '超时后必须继续启动，而不是 return / 拒绝启动');
});

test('启动器：等待自身异常不能致命（GetProcessesByName 可能被权限拒绝）', () => {
  const src = launcherSource();
  assert.match(src, /catch \(Exception e\) \{ Log\("等待上一代进程时忽略异常/, '等待段的异常必须被吃掉并留痕');
});

test('启动器：启动前要校验 electron.exe 可读（解包被删一半时能留证据，而不是让 Chromium 去 CHECK）', () => {
  const src = launcherSource();
  assert.match(src, /File\.OpenRead\(electron\)/, '必须有可读性校验');
  assert.match(src, /大小为 0/, '必须提示 0 字节（典型解包未完成）');
});

test('启动器：保留原有行为 —— 移除 ELECTRON_RUN_AS_NODE，用 ArgumentList 传参', () => {
  const src = launcherSource();
  assert.match(src, /ELECTRON_RUN_AS_NODE/);
  assert.match(src, /ArgumentList\.Add\(appDir\)/);
  assert.match(src, /CreateNoWindow = true/, '不能弹黑框');
});
