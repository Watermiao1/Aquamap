'use strict';

/**
 * 方案 1（诊断证据保全）的行为测试。
 *
 * 思路：**不读 main.js 源码字符串**，直接调用 `src/diag-archive.js` 的真实函数，
 * 在临时目录里造一份"上次运行留下的现场"，断言归档结果。
 * 这样改注释、改写法都不会误报，改坏行为一定会红。
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const diag = require('../src/diag-archive');

/** 建一个临时工作区，返回 { root, cleanup } */
function workspace() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'diag-test-'));
  return {
    root,
    cleanup: () => { try { fs.rmSync(root, { recursive: true, force: true }); } catch {} },
  };
}

const CLEAN_LINE = '[90220:1201/084940.924:WARNING:viz_main_impl.cc(85)] VizNullHypothesis is disabled\n';
const CHECK_LINE = 'FATAL:gpu_process_host.cc(123)] Check failed: false. GPU process launch failed\n';

test('归档：app.log / Chromium / 有内容的 PID 日志都要进归档，0 字节的不要', () => {
  const w = workspace();
  try {
    const childDir = path.join(w.root, 'child');
    fs.mkdirSync(childDir, { recursive: true });
    const appLog = path.join(w.root, 'app.log');
    fs.writeFileSync(appLog, 'x'.repeat(4096) + '\n2026-12-01T02:00:00Z [renderer] 渲染进程结束：launch-failed exitCode=18 (0x12)\n');
    const chromium = path.join(w.root, 'chromium-debug.log');
    fs.writeFileSync(chromium, CLEAN_LINE + CHECK_LINE);
    fs.writeFileSync(path.join(childDir, '4321'), CHECK_LINE);
    fs.writeFileSync(path.join(childDir, '8765'), '');           // 空文件：子进程开了没写

    const r = diag.archiveRunEvidence({
      destRoot: path.join(w.root, 'diagnostics'),
      appLog,
      chromiumLog: chromium,
      childDir,
      log: () => {},
    });

    assert.strictEqual(r.ok, true, '应该归档成功');
    assert.ok(r.files.includes('app.log'));
    assert.ok(r.files.includes('chromium.log'));
    assert.ok(r.files.includes('summary.txt'), '摘要必须生成');
    assert.ok(r.files.includes('child-4321.log'), '有内容的子进程日志必须归档');
    assert.ok(!r.files.includes('child-8765.log'), '0 字节子进程日志不该占位置');
    assert.ok(fs.existsSync(path.join(r.dir, 'child-4321.log')));
  } finally { w.cleanup(); }
});

test('归档：summary.txt 必须把真正的 Check failed 摘出来（这是历史上一直没人读到的证据）', () => {
  const w = workspace();
  try {
    const childDir = path.join(w.root, 'child');
    fs.mkdirSync(childDir, { recursive: true });
    const appLog = path.join(w.root, 'app.log');
    fs.writeFileSync(appLog, 'a'.repeat(2048) + '\n');
    fs.writeFileSync(path.join(childDir, '9999'), CHECK_LINE);

    const r = diag.archiveRunEvidence({
      destRoot: path.join(w.root, 'diagnostics'),
      appLog,
      childDir,
      log: () => {},
    });
    const summary = fs.readFileSync(path.join(r.dir, 'summary.txt'), 'utf8');
    assert.match(summary, /子进程日志关键行（1）/, '子进程关键行区段应该存在且有 1 条');
    assert.match(summary, /child-9999\.log\] FATAL:gpu_process_host/);
    assert.match(summary, /Check failed/);
  } finally { w.cleanup(); }
});

test('归档：app.log 太小（干净启动）时不制造空目录', () => {
  const w = workspace();
  try {
    const appLog = path.join(w.root, 'app.log');
    fs.writeFileSync(appLog, 'hi\n');
    const r = diag.archiveRunEvidence({
      destRoot: path.join(w.root, 'diagnostics'),
      appLog,
      log: () => {},
    });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.dir, '', '没有可看的内容就不该建目录');
    assert.ok(!fs.existsSync(path.join(w.root, 'diagnostics')), '诊断根目录也不该被创建');
  } finally { w.cleanup(); }
});

test('归档：app.log 不存在也不抛异常', () => {
  const w = workspace();
  try {
    assert.doesNotThrow(() => diag.archiveRunEvidence({
      destRoot: path.join(w.root, 'diagnostics'),
      appLog: path.join(w.root, 'nope.log'),
      log: () => {},
    }));
  } finally { w.cleanup(); }
});

test('归档：大文件只留尾部，且不会从半行开始', () => {
  const w = workspace();
  try {
    const src = path.join(w.root, 'big.log');
    const lines = [];
    for (let i = 0; i < 500; i++) lines.push(`line-${String(i).padStart(4, '0')}-${'y'.repeat(40)}`);
    fs.writeFileSync(src, lines.join('\n'));
    const dest = path.join(w.root, 'tail.log');
    const n = diag.copyTail(src, dest, 1024);
    assert.ok(n > 0 && n <= 1024, '写入量必须落在上限内');
    const text = fs.readFileSync(dest, 'utf8');
    assert.match(text.split('\n')[0], /^line-\d{4}-/, '第一行必须是完整行，不能是半截');
    assert.match(text, /line-0499-/, '末尾必须保留最新的内容');
  } finally { w.cleanup(); }
});

test('归档：只保留最近 N 份，更早的直接删除', () => {
  const w = workspace();
  try {
    const destRoot = path.join(w.root, 'diagnostics');
    // 4 份归档 + 1 个不是归档形态的目录（那个一个都不能碰）
    for (const name of ['20261201-090000', '20261201-100000', '20261201-110000', '20261201-120000', 'not-an-archive']) {
      fs.mkdirSync(path.join(destRoot, name), { recursive: true });
    }
    const pruned = diag.pruneArchives(destRoot, 2);
    assert.deepStrictEqual(pruned, ['20261201-090000', '20261201-100000'], '保留最新 2 份，删掉更早的 2 份');
    assert.ok(fs.existsSync(path.join(destRoot, '20261201-120000')), '最新一份必须留着');
    assert.ok(fs.existsSync(path.join(destRoot, '20261201-110000')), '倒数第二份也必须留着');
    assert.ok(fs.existsSync(path.join(destRoot, 'not-an-archive')), '不是归档形态的目录一个都不能碰');
  } finally { w.cleanup(); }
});

test('归档：同一秒内连续归档不会互相覆盖（自动重启会连开两次）', () => {
  const w = workspace();
  try {
    const appLog = path.join(w.root, 'app.log');
    fs.writeFileSync(appLog, 'z'.repeat(1024));
    const destRoot = path.join(w.root, 'diagnostics');
    const fixed = () => new Date(2026, 11, 1, 10, 30, 0);
    const a = diag.archiveRunEvidence({ destRoot, appLog, log: () => {}, now: fixed });
    const b = diag.archiveRunEvidence({ destRoot, appLog, log: () => {}, now: fixed });
    assert.ok(a.dir && b.dir);
    assert.notStrictEqual(a.dir, b.dir, '两次归档必须是两个目录');
    assert.ok(fs.existsSync(a.dir) && fs.existsSync(b.dir));
  } finally { w.cleanup(); }
});

test('归档：目录不可写时只返回失败，绝不抛异常（不能因为诊断开不了软件）', () => {
  const w = workspace();
  try {
    const appLog = path.join(w.root, 'app.log');
    fs.writeFileSync(appLog, 'q'.repeat(1024));
    // 拿一个"文件"当根目录 → mkdir 必然失败
    const blocker = path.join(w.root, 'blocker');
    fs.writeFileSync(blocker, '');
    let r;
    assert.doesNotThrow(() => {
      r = diag.archiveRunEvidence({ destRoot: blocker, appLog, log: () => {} });
    });
    assert.strictEqual(r.ok, false);
  } finally { w.cleanup(); }
});

test('摘要只认关键行：普通 WARNING 不该混进摘要', () => {
  const w = workspace();
  try {
    const log = path.join(w.root, 'chromium-debug.log');
    fs.writeFileSync(log, CLEAN_LINE + CHECK_LINE + 'INFO:console.cc(1)] just noise\n');
    const hits = diag.pickInteresting(log);
    assert.strictEqual(hits.length, 1, '三条里只有 Check failed 那条该被摘出来');
    assert.match(hits[0], /Check failed/);
  } finally { w.cleanup(); }
});

test('collectEnv：不采集用户名/机器名这类隐私信息', () => {
  const env = diag.collectEnv({
    env: { PORTABLE_EXECUTABLE_FILE: 'D:/x.exe', USERNAME: 'someone', COMPUTERNAME: 'PC-1' },
    packaged: true,
    sandboxDisabled: true,
    osRelease: () => '10.0.22631',
    electronVersion: () => '33.4.11',
    chromeVersion: () => '130.0.0.0',
  });
  const text = JSON.stringify(env);
  assert.ok(!text.includes('someone'), '不能带用户名');
  assert.ok(!text.includes('PC-1'), '不能带机器名');
  assert.strictEqual(env.portable, '是');
  assert.match(env['兼容模式'], /开/);
});
