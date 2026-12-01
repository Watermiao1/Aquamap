'use strict';

/**
 * 根目录"4 个数字的文件"问题（用户 2026-12-01 报）。
 *
 * 现象：每次启动软件，根目录冒 6~7 个 `2096` / `5444` 这种纯数字文件，
 * 内容是一行 Chromium 子进程日志，文件名就是进程 PID。
 *
 * 根因：`--enable-logging=file` 只对浏览器进程认 `--log-file`，子进程拿不到路径，
 * 就退回"以 PID 为文件名"写进**当前工作目录**。三条实测证据写在
 * src/child-log-dir.js 的模块头注释里（chromium-debug.log 里 viz 行 0 条 /
 * 换 CWD 启动文件跟着跑 / 塞 argv 无效）。
 *
 * 这里钉住三件事：
 *   ① 只删"名字是 PID + 内容确实是 Chromium 日志"的文件，别的一概不动
 *   ② CWD 挪到纯 ASCII、不在用户目录下的位置
 *   ③ 目录不可用时不抛错、不阻断启动（宁可继续漏，也不能起不来）
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  isStrayName,
  looksLikeChildLog,
  pickChildLogDir,
  sweepStrayLogs,
  isolateChildCwd,
  CHROMIUM_LINE_RE,
} = require('../src/child-log-dir');

function tmpDir(tag) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), `aquamap-childlog-${tag}-`));
  return d;
}

// ── ① 判定：名字 ────────────────────────────────────────────────────────
test('PID 形态的文件名认得出来，普通文件名不误判', () => {
  for (const n of ['2096', '5444', '1234567', '100']) assert.ok(isStrayName(n), `${n} 应该算 PID 形态`);
  for (const n of ['main.js', 'data', 'README.md', '20', '12345678', 'abc', '2096.txt', '']) {
    assert.ok(!isStrayName(n), `${n} 不该被当成 PID 形态`);
  }
});

// ── ② 判定：内容 ────────────────────────────────────────────────────────
test('0 字节算子进程日志（子进程开了文件没写，最常见）', () => {
  const d = tmpDir('empty');
  const f = path.join(d, '2096');
  fs.writeFileSync(f, '');
  assert.ok(looksLikeChildLog(f));
});

test('首行是 Chromium 日志格式才算，普通文本不算', () => {
  const d = tmpDir('content');
  const good = path.join(d, '5444');
  fs.writeFileSync(good, '[90220:1201/084940.924:WARNING:viz_main_impl.cc(85)] VizNullHypothesis is disabled\n');
  assert.ok(looksLikeChildLog(good), 'Chromium 日志首行应该被认出来');
  assert.ok(CHROMIUM_LINE_RE.test('[1:0101/000000.000:INFO:foo.cc(1)] x'));

  const bad = path.join(d, '5445');
  fs.writeFileSync(bad, '这不是日志，是用户的东西\n');
  assert.ok(!looksLikeChildLog(bad), '普通文本不能被当成日志删掉');
});

test('目录 / 不存在 / 超大文件一律不动', () => {
  const d = tmpDir('guards');
  assert.ok(!looksLikeChildLog(d), '目录不能算');
  assert.ok(!looksLikeChildLog(path.join(d, 'nope')), '不存在的文件不能算');
  const big = path.join(d, '9999');
  fs.writeFileSync(big, 'x'.repeat(5 * 1024 * 1024));
  assert.ok(!looksLikeChildLog(big), '超大文件不碰');
});

// ── ③ 清理：只删该删的 ──────────────────────────────────────────────────
test('清理只动 PID 命名的 Chromium 日志，其它文件原样保留', () => {
  const d = tmpDir('sweep');
  fs.writeFileSync(path.join(d, '2096'), '');
  fs.writeFileSync(path.join(d, '5444'), '[1:0101/000000.000:INFO:x.cc(1)] hi\n');
  fs.writeFileSync(path.join(d, 'main.js'), 'console.log(1)\n');          // 真代码
  fs.writeFileSync(path.join(d, '1234.txt'), '1234.txt 不是 PID 命名');    // 有扩展名
  fs.writeFileSync(path.join(d, '2097'), '用户自己的纯数字文件，内容不是日志');  // 名字像但内容不像
  fs.mkdirSync(path.join(d, '3080'));                                     // 目录

  const r = sweepStrayLogs(d, { keepMs: 0 });
  assert.deepStrictEqual(r.removed.sort(), ['2096', '5444']);
  assert.ok(fs.existsSync(path.join(d, 'main.js')), 'main.js 被误删了');
  assert.ok(fs.existsSync(path.join(d, '1234.txt')), '1234.txt 被误删了');
  assert.ok(fs.existsSync(path.join(d, '2097')), '内容不是日志的文件被误删了');
  assert.ok(fs.existsSync(path.join(d, '3080')), '同名目录被误删了');
});

test('keepMs 之内的新文件留着（崩溃后还能翻 Check failed）', () => {
  const d = tmpDir('keep');
  fs.writeFileSync(path.join(d, '2096'), '');
  const r = sweepStrayLogs(d, { keepMs: 24 * 3600 * 1000 });
  assert.deepStrictEqual(r.removed, [], '刚写的文件不该被删');
  assert.ok(fs.existsSync(path.join(d, '2096')));
});

test('目录不存在时静默返回，不抛错', () => {
  const r = sweepStrayLogs(path.join(os.tmpdir(), 'aquamap-does-not-exist-xyz'), {});
  assert.deepStrictEqual(r, { removed: [], failed: [] });
});

// ── ④ 目录选择：纯 ASCII、不在 C:\Users 下 ──────────────────────────────
test('子进程日志目录必须是纯 ASCII 且不在用户目录下', () => {
  const d = pickChildLogDir({ ProgramData: 'C:\\ProgramData', TEMP: 'C:\\Users\\张三\\AppData\\Local\\Temp' });
  assert.match(d, /^[\x00-\x7F]+$/, `目录不是纯 ASCII：${d}`);
  assert.ok(!/^c:\\users\\/i.test(d), `目录落在用户目录下：${d}`);
  assert.match(d, /AquaMap/i, '首选 ProgramData\\AquaMap 下');
});

test('ProgramData 是非 ASCII 时退到 TEMP（也非 ASCII 就返回空串）', () => {
  const d = pickChildLogDir({ ProgramData: 'D:\\淼\\ProgramData', TEMP: 'C:\\Temp' });
  assert.strictEqual(d, 'C:\\Temp\\aquamap-child');
  const none = pickChildLogDir({ ProgramData: 'D:\\淼\\x', TEMP: 'C:\\Users\\张三\\Temp' });
  assert.strictEqual(none, '', '没有可用目录时应返回空串，交给调用方报错');
});

// ── ⑤ isolateChildCwd：会真的 chdir，所以要还原 ────────────────────────
test('isolateChildCwd 会清根目录残留、建目录并 chdir（失败也不抛）', () => {
  const root = tmpDir('root');
  const logs = tmpDir('logs');
  fs.writeFileSync(path.join(root, '2096'), '');
  fs.writeFileSync(path.join(root, '3224'), '[1:0101/000000.000:INFO:x.cc(1)] hi\n');
  fs.writeFileSync(path.join(root, 'main.js'), 'x\n');

  const prev = process.cwd();
  let r;
  try {
    r = isolateChildCwd({
      appRoot: root,
      dir: path.join(logs, 'AquaMap', 'chromium-child'),   // 单测注入（真实路径在 C:\Users 下，会被 ASCII 规则拒掉）
      log: () => {},
    });
    assert.deepStrictEqual(r.legacyRemoved.sort(), ['2096', '3224'], '根目录残留没清掉');
    assert.ok(fs.existsSync(path.join(root, 'main.js')), '根目录的真文件被误删');
    assert.ok(r.chdir, '没有切 CWD');
    assert.strictEqual(process.cwd(), r.dir, 'CWD 没切到日志目录');
  } finally {
    process.chdir(prev);
  }
});

test('目录完全不可用时 isolateChildCwd 返回 chdir=false，不阻断启动', () => {
  const root = tmpDir('root2');
  const prev = process.cwd();
  let r;
  try {
    r = isolateChildCwd({
      appRoot: root,
      env: { ProgramData: 'D:\\淼\\x', TEMP: 'C:\\Users\\张三\\Temp' },  // 全是非法候选
      log: () => {},
    });
    assert.strictEqual(r.chdir, false);
    assert.strictEqual(r.dir, '');
  } finally {
    process.chdir(prev);
  }
});

test('beforeSweep 钩子：必须在清扫之前执行（否则崩溃现场会被先删掉）', () => {
  const root = tmpDir('root3');
  const logs = tmpDir('logs3');
  const target = path.join(logs, 'AquaMap', 'chromium-child');
  fs.mkdirSync(target, { recursive: true });
  // 造一份"昨天崩溃留下的"子进程日志：内容是 Chromium 格式，mtime 设成 3 天前
  const stale = path.join(target, '4321');
  fs.writeFileSync(stale, '[1:1201/084940.924:FATAL:gpu.cc(1)] Check failed\n');
  const old = new Date(Date.now() - 3 * 24 * 3600 * 1000);
  fs.utimesSync(stale, old, old);

  const prev = process.cwd();
  const seen = [];
  try {
    isolateChildCwd({
      appRoot: root,
      dir: target,
      log: () => {},
      beforeSweep: () => { seen.push(fs.existsSync(stale)); },
    });
    assert.deepStrictEqual(seen, [true], '钩子跑的时候文件必须还在；钩子没跑或跑晚了都会被这里抓到');
    assert.ok(!fs.existsSync(stale), '钩子之后清扫仍应照常删掉过期日志');
  } finally {
    process.chdir(prev);
  }
});

test('beforeSweep 抛异常不影响清扫和切目录', () => {
  const root = tmpDir('root4');
  const logs = tmpDir('logs4');
  const target = path.join(logs, 'AquaMap', 'chromium-child');
  const prev = process.cwd();
  let r;
  try {
    r = isolateChildCwd({
      appRoot: root,
      dir: target,
      log: () => {},
      beforeSweep: () => { throw new Error('boom'); },
    });
    assert.strictEqual(r.chdir, true, '归档失败不能连清扫/切目录一起废掉');
    assert.strictEqual(process.cwd(), target);
  } finally {
    process.chdir(prev);
  }
});
