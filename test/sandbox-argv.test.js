'use strict';

/**
 * 沙箱兜底必须真的能生效（2026-12-01）。
 *
 * 背景：用户报告 + 实测确认了两件事，原来的兜底全是空转：
 *   1) Electron 33 上 `app.commandLine.appendSwitch('no-sandbox')` **改不动渲染进程沙箱**
 *      —— 只有命令行 argv 里的 `--no-sandbox` 才有效；
 *   2) `app.relaunch()` 后面接 `app.exit(0)` 会跳过新进程的 spawn，**新进程根本不会起来**。
 *      所以"崩溃 → 写标记 → 自动重启"从来没重启过。
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const MAIN = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf-8');

test('关沙箱走 argv：重启参数里必须带 --no-sandbox', () => {
  assert.match(MAIN, /const SANDBOX_ARGV = \['--no-sandbox', '--disable-gpu-sandbox'\];/, '没有统一的 argv 常量');
  const at = MAIN.indexOf('function relaunchApp(');
  const block = MAIN.slice(at, at + 2200);
  assert.match(block, /opts && opts\.sandbox \? SANDBOX_ARGV : \[\]/, '没把沙箱开关拼进 argv');
  assert.match(block, /const args = \[\.\.\.flags, '--relaunched-child'/, '重启参数没带实际恢复状态');
});

test('重启用独立 spawn，不用 app.relaunch（后者 + exit 不会拉起新进程）', () => {
  const at = MAIN.indexOf('function relaunchApp(');
  const block = MAIN.slice(at, at + 2200);
  assert.match(block, /require\('child_process'\)\.spawn\(/, '没有自己 spawn 新进程');
  assert.match(block, /detached: true/, '新进程没 detached，父进程一退就被带走');
  assert.match(block, /stdio: 'ignore'/, 'stdio 没断开（父进程退出后子进程写管道会 EPIPE）');
  // 注释里会提到 app.relaunch（解释为什么不用它），先去掉注释行再判
  const code = block.split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n');
  assert.ok(!/app\.relaunch\(/.test(code), '还在用 app.relaunch（实测拉不起新进程）');
});

test('重启只试一次，失败也不会让软件彻底打不开', () => {
  assert.match(MAIN, /const RELAUNCH_FLAG = path\.join\(USER_DATA_DIR, 'relaunch-attempt\.flag'\)/, '没有重启次数标记');
  assert.match(MAIN, /&& !relaunchTried;/, '重启判断没看标记（会无限重启）');
  assert.match(MAIN, /fs\.rmSync\(RELAUNCH_FLAG, \{ force: true \}\)/, '首帧成功后没清标记');
});

test('重启出来的子进程会重试抢单实例锁（父进程还没退干净）', () => {
  assert.match(MAIN, /RELAUNCHED_CHILD = process\.argv\.includes\('--relaunched-child'\)/, '没识别自己重启出来的子进程');
  assert.match(MAIN, /app\.releaseSingleInstanceLock\(\)/, '父进程没释放锁');
  const at = MAIN.indexOf('let gotLock = app.requestSingleInstanceLock();');
  assert.ok(at > 0, '找不到单实例锁逻辑');
  assert.match(MAIN.slice(at, at + 700), /while \(!gotLock && Date\.now\(\) < deadline\)/, '子进程没重试拿锁');
});

// 执行真实重启函数而不是只搜关键字；不启动 Electron、不改真实配置/权限。
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
function relaunchHarness(overrides = {}) {
  const calls = { exits: [], logs: [], spawns: [], writes: [], removed: [], locks: [] };
  const child = new EventEmitter();
  child.pid = 12345;
  child.unref = () => {};
  const ctx = {
    process: { execPath: 'C:/electron/electron.exe', argv: ['electron', '.', '--sandbox-diag'], env: {} },
    app: {
      isPackaged: false, getAppPath: () => ROOT,
      releaseSingleInstanceLock: () => calls.locks.push('release'),
      requestSingleInstanceLock: () => { calls.locks.push('acquire'); return true; },
      exit: (code) => calls.exits.push(code),
    },
    fs: {
      existsSync: () => true,
      rmSync: (file) => calls.removed.push(file),
      writeFileSync: (file, body) => calls.writes.push([file, body]),
    },
    path, __dirname: ROOT, SANDBOX_ARGV: ['--no-sandbox', '--disable-gpu-sandbox'],
    RUNNING_FLAG: 'running.flag', RELAUNCH_FLAG: 'relaunch-attempt.flag',
    sandboxDisabled: false, gpuSoftwareMode: false, safeMode: false, cacheCleared: false, reallyQuit: false,
    crashLog: (msg) => calls.logs.push(msg), flushSettingsSync: () => {},
    // 跨进程台账（recovery-state.json）：真实实现里 relaunchApp 失败也要留痕，这里只记录
    noteRecoveryState: (patch) => calls.writes.push(['<recovery-state>', patch]),
    require: (name) => {
      assert.strictEqual(name, 'child_process');
      return { spawn: (...args) => { calls.spawns.push(args); return child; } };
    },
    ...overrides,
  };
  vm.createContext(ctx);
  const at = MAIN.indexOf('function relaunchApp(');
  const end = MAIN.indexOf('\n}\n', at) + 3;
  vm.runInContext(MAIN.slice(at, end), ctx);
  return { ctx, calls, child, run: (opts) => ctx.relaunchApp(opts) };
}

test('重启的源码入口和 cwd 必须绝对化，隔离子进程日志 CWD 后仍能找到应用', () => {
  const h = relaunchHarness();
  h.run({ sandbox: true });
  const [, args, opts] = h.calls.spawns[0];
  assert.ok(args.includes(ROOT), '重启仍把相对 . 当入口，会去 chromium-child 找 package.json');
  assert.strictEqual(opts.cwd, ROOT);
});

test('缓存重启也保留实际兼容模式、安全模式和恢复阶段（标记写盘失败亦不循环）', () => {
  const h = relaunchHarness({ sandboxDisabled: true, safeMode: true, cacheCleared: true });
  h.run();
  const args = h.calls.spawns[0][1];
  for (const flag of ['--no-sandbox', '--disable-gpu-sandbox', '--software-render', '--recovery-cache-cleared']) {
    assert.ok(args.includes(flag), `恢复重启丢失 ${flag}`);
  }
});

test('portable 重启保留诊断参数，但不带临时应用路径、重复标记或矛盾沙箱开关', () => {
  const h = relaunchHarness({
    process: {
      execPath: 'C:/Temp/unpacked/app.exe',
      argv: ['app.exe', '--relaunched-child', '--no-sandbox', '--enable-sandbox', '--sandbox-diag', '--remote-debugging-port=9339'],
      env: { PORTABLE_EXECUTABLE_FILE: 'D:/淼图/AquaMap.exe' },
    },
    app: { isPackaged: true, getAppPath: () => 'C:/Temp/unpacked/resources/app.asar', releaseSingleInstanceLock() {}, exit() {} },
    sandboxDisabled: true,
  });
  h.run({ sandbox: true });
  const [exe, args, opts] = h.calls.spawns[0];
  assert.strictEqual(exe, 'D:/淼图/AquaMap.exe');
  assert.ok(args.includes('--sandbox-diag') && args.includes('--remote-debugging-port=9339'), 'portable 参数被全部丢掉了');
  assert.ok(!args.includes('--enable-sandbox'), '自救重启带相反开关，子进程又误判沙箱开启');
  assert.strictEqual(args.filter((x) => x === '--relaunched-child').length, 1);
  assert.strictEqual(opts.cwd, 'D:/淼图');
});

test('spawn 返回对象不代表成功：收到 spawn 事件后才退出父进程', () => {
  const h = relaunchHarness();
  h.run();
  assert.deepStrictEqual(h.calls.exits, [], 'spawn 尚未确认就退出，异步 ENOENT 会变成静默闪退');
  assert.strictEqual(h.child.listenerCount('error'), 1, '没有接住异步 spawn error');
  h.child.emit('spawn');
  assert.deepStrictEqual(h.calls.exits, [0]);
});

test('spawn 异步失败不退出父进程，恢复锁和运行标记并记录错误', () => {
  const h = relaunchHarness();
  h.run();
  assert.strictEqual(h.child.listenerCount('error'), 1);
  h.child.emit('error', new Error('ENOENT'));
  assert.deepStrictEqual(h.calls.exits, []);
  assert.ok(h.calls.locks.includes('acquire'), '失败后单实例锁丢了');
  assert.ok(h.calls.writes.some(([file]) => file === 'running.flag'), '失败后不再记录异常退出');
  // 自救失败必须进跨进程台账，否则下次启动无从判断"上次是自救没起来"（只能显示黑屏）
  assert.ok(h.calls.writes.some(([file, patch]) => file === '<recovery-state>'
    && patch && patch.reason === 'relaunch-failed'), '自救失败没写 recovery-state 台账');
  assert.ok(h.calls.logs.some((line) => line.includes('ENOENT')));
});

test('spawn 同步抛错也必须返回失败，不能退出保留单实例锁的父进程', async () => {
  const h = relaunchHarness({ require: () => ({ spawn: () => { throw new Error('EACCES'); } }) });
  assert.strictEqual(await h.run(), false);
  assert.deepStrictEqual(h.calls.exits, []);
  assert.ok(h.calls.logs.some((line) => line.includes('EACCES')));
});

test('失败后锁被另一实例取得，不得继续双实例运行', () => {
  const exits = [];
  const h = relaunchHarness({ app: {
    isPackaged: false, getAppPath: () => ROOT, releaseSingleInstanceLock() {},
    requestSingleInstanceLock: () => false, exit: (code) => exits.push(code),
  } });
  h.run();
  h.child.emit('error', new Error('ENOENT'));
  assert.deepStrictEqual(exits, [1]);
});

test('目录版重启不把 app.asar 当 Electron 应用路径传给已打包 exe', () => {
  const h = relaunchHarness({
    app: { isPackaged: true, getAppPath: () => 'D:/AquaMap/resources/app.asar', releaseSingleInstanceLock() {}, exit() {} },
    process: { execPath: 'D:/AquaMap/AquaMap.exe', argv: ['AquaMap.exe', '--autoshot-dry'], env: {} },
  });
  h.run();
  const [exe, args, opts] = h.calls.spawns[0];
  assert.strictEqual(exe, 'D:/AquaMap/AquaMap.exe');
  assert.ok(!args.some((a) => a.endsWith('app.asar')));
  assert.ok(args.includes('--autoshot-dry'), '重启不得丢掉干跑参数误发游戏按键');
  assert.strictEqual(opts.cwd, 'D:/AquaMap');
});

test('同时传开/关沙箱不能误报开启而建立不可见透明浮窗', () => {
  const at = MAIN.indexOf("if (process.argv.includes('--no-sandbox'))");
  const end = MAIN.indexOf('// 调试用', at);
  const ctx = {
    process: { argv: ['--no-sandbox', '--enable-sandbox'] },
    sandboxDisabled: false, sandboxFromCrash: false,
    fs: { unlinkSync: () => {} }, SANDBOX_FLAG: 'no-sandbox.flag',
  };
  vm.createContext(ctx);
  vm.runInContext(MAIN.slice(at, end), ctx);
  assert.strictEqual(ctx.sandboxDisabled, true);
});

test('沙箱诊断：--sandbox-diag 打开 verbose，崩溃后下次启动摘录原因', () => {
  assert.match(MAIN, /process\.argv\.includes\('--sandbox-diag'\)/, '没有诊断开关');
  assert.match(MAIN, /appendSwitch\('v', '1'\)/, '诊断没开 verbose');
  assert.match(MAIN, /function dumpSandboxDiagFromLastRun\(\)/, '没有摘录函数');
  assert.match(MAIN, /dumpSandboxDiagFromLastRun\(\);/, '崩溃后没调用摘录');
});
