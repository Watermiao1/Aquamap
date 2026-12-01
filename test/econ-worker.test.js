'use strict';

/**
 * 查价索引改到 worker 线程建（用户 2026-11-23）。
 *
 * 背景：economy-dump.json 11MB，原来主进程 `JSON.parse(readFileSync)` + 建表要 3~14 秒。
 * 用户日志实测：21.7 小时里主进程被冻 744 秒（每小时 34 秒），撞上拖动地图就是"整个电脑卡死"。
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { Worker } = require('node:worker_threads');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf-8');

test('worker 能建出索引并回一份内容哈希', async () => {
  const file = path.join(ROOT, 'data', 'economy-dump.json');
  if (!fs.existsSync(file)) return;   // 精简环境没有 dump 就跳过
  const msg = await new Promise((resolve, reject) => {
    const w = new Worker(path.join(ROOT, 'src', 'econ-worker.js'), { workerData: { file } });
    w.once('message', (m) => { w.terminate(); resolve(m); });
    w.once('error', reject);
  });
  assert.strictEqual(msg.ok, true, msg.error);
  assert.match(msg.hash, /^[0-9a-f]{64}$/, '哈希不对');
  assert.ok(msg.items > 1000, '物品数不对');
  assert.ok(msg.built.byText instanceof Map, 'byText 不是 Map（结构化克隆丢了类型？）');
  assert.ok(msg.built.byId instanceof Map, 'byId 不是 Map');
  assert.ok(msg.built.keyIds instanceof Set, 'keyIds 不是 Set');
  assert.ok(msg.built.byText.size > 1000, 'byText 条目太少');
  assert.ok(!('items' in msg.built), 'items 不该回传（白克隆 5498 个对象）');
});

test('主进程不再同步解析 11MB：ensureEconIndex 只踢后台任务', () => {
  const main = read('main.js');
  const at = main.indexOf('function ensureEconIndex()');
  const fn = main.slice(at, main.indexOf('\n}\n', at));
  assert.ok(!/readFileSync/.test(fn), 'ensureEconIndex 还在同步读文件');
  assert.ok(!/JSON\.parse/.test(fn), 'ensureEconIndex 还在同步解析');
  assert.match(fn, /warmEconIndex\(\)/, '没把后台建索引踢起来');
  assert.match(fn, /return false/, '没建好时应返回 false（调用方当"暂时没价格"）');
});

test('warmEconIndex：worker + 哈希比对 + 双缓冲', () => {
  const main = read('main.js');
  const at = main.indexOf('function warmEconIndex(');
  assert.ok(at > 0, '没有 warmEconIndex');
  const fn = main.slice(at, main.indexOf('\n}\n', at) + 3);
  assert.match(fn, /new Worker\(workerPath/, '没起 worker');
  assert.match(fn, /unpackedPath\(path\.join\(__dirname, 'src', 'econ-worker\.js'\)/, 'worker 路径没走 unpackedPath（打包后读不到）');
  assert.match(fn, /msg\.hash === econHash/, '没有"内容没变就沿用"的判断');
  assert.match(fn, /econLoading = true/, '没有防重入');
  assert.match(fn, /worker\.once\('error'/, '没有错误处理（worker 挂了会一直空）');
});

test('价格刷新改成后台重建，不再"清空后同步重建"', () => {
  const main = read('main.js');
  const at = main.indexOf('function resetPriceCaches()');
  const fn = main.slice(at, main.indexOf('\n}\n', at));
  assert.ok(!/clearEconIndexes\(\)/.test(fn), 'resetPriceCaches 还在整体清空索引（会造成空窗 + 同步重建）');
  assert.match(fn, /warmEconIndex\(true\)/, '没在后台重建');
});

test('启动就预热索引', () => {
  const main = read('main.js');
  const ready = main.slice(main.indexOf('app.whenReady().then('));
  // 用"建主窗口"当锚点，别写死字符数 —— whenReady 开头还在持续加东西（GPU 诊断、缓存恢复、
  // 沙箱判定……），写死 6000 的话只要往前面插一段代码，这条就假失败（2026-11-30 就踩了）。
  const warmAt = ready.indexOf('\n  warmEconIndex();');
  const winAt = ready.indexOf('\n  createMainWindow();');
  assert.ok(warmAt > 0, '启动没有预热，第一次查价会空');
  assert.ok(winAt > warmAt, '预热被挪到建窗口之后了（窗口一建好就来拉 state，查价会先空一下）');
});
