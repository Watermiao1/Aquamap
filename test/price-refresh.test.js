'use strict';

/**
 * 跳蚤价格后台刷新（每 10 分钟）。
 *
 * 用户要求："改成每十分钟更新跳蚤"。
 *
 * 光把间隔从 30 分钟改成 10 分钟还不够，三件事必须一起对上，否则功能是假的：
 *   1. 定时器只刷 economy/market —— 不能顺手把任务/地图也重抓（5 分钟 + 整页 reload）；
 *   2. 刷新完要**作废内存里的旧价索引**，否则 OCR 浮窗、钥匙页、藏身处成本还在按旧价报数；
 *   3. 资料库窗口不能整页 reload（会丢页签/搜索/分页），改成原地重读 economy/market；
 *   4. 打包后 tools/** 必须解到 app.asar.unpacked，否则子进程根本跑不起来（见 paths.test.js）。
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf-8');

test('间隔是 10 分钟（和上游同步）', () => {
  const main = read('main.js');
  // 2026-11-23 实测：tarkov.dev 的 items[].updated 分批间隔约 10 分钟（05:28 一批、05:38 一批），
  // 3 分钟拉一次有 2/3 是重复劳动，而且每次都会触发索引重建。
  assert.match(main, /PRICE_UPDATE_INTERVAL = 10 \* 60 \* 1000/, '价格刷新间隔不是 10 分钟');
  assert.ok(!/PRICE_UPDATE_INTERVAL = 3 \* 60 \* 1000/.test(main), '还是 3 分钟');
});

test('定时器只刷价格（priceOnly），不碰任务/地图', () => {
  const main = read('main.js');
  assert.match(main, /maybeAutoUpdate\(\{ priceOnly: true \}\)/, '定时器没有走 priceOnly');
  // priceOnly 时必须只取 PRICE_FILES
  assert.match(main, /const files = \(priceOnly \? PRICE_FILES : \[\.\.\.PRICE_FILES, \.\.\.DAILY_FILES\]\)/,
    'priceOnly 没有限制刷新范围');
  // 价格两件套在 PRICE_FILES 里，任务/地图在 DAILY_FILES 里
  const priceBlock = main.slice(main.indexOf('const PRICE_FILES'), main.indexOf('const DAILY_FILES'));
  assert.match(priceBlock, /economy-dump\.json/);
  assert.match(priceBlock, /market-dump\.json/);
  assert.ok(!/quests-dump\.json/.test(priceBlock), '任务数据不该跟着价格定时刷');
});

test('刷新成功要作废旧价索引（否则浮窗还按旧价报数）', () => {
  const main = read('main.js');
  const fn = main.slice(main.indexOf('function resetPriceCaches'), main.indexOf('function sendPricesUpdated'));
  assert.ok(fn.length > 100, '找不到 resetPriceCaches');
  // 字段清理收敛在 clearEconIndexes（闲置回收也用它，避免两处各写一份、改一处漏一处），
  // 所以这里校验"resetPriceCaches 调了它" + "它把所有按 dump 建的索引都清了"。
  // 2026-11-23：不再清空（双缓冲），改成后台重建；清空会留出"查不到价格"的空窗
  assert.ok(!fn.includes('clearEconIndexes()'), 'resetPriceCaches 又整体清空了');
  assert.ok(fn.includes('warmEconIndex(true)'), 'resetPriceCaches 没在后台重建索引');
  const clear = /function clearEconIndexes\(\) \{[\s\S]*?\n\}/.exec(main);
  assert.ok(clear, '找不到 clearEconIndexes');
  for (const v of ['econLoaded', 'econByText', 'econById', 'econTraders', 'needsLoaded', 'reqDump', 'hideoutNeedIndex', 'barterByReward']) {
    assert.ok(clear[0].includes(v), `clearEconIndexes 没清 ${v}`);
  }
  // keyUsageIndex 只跟地图/钥匙有关，不随价格变，但仍要作废（它含商人售价）
  assert.ok(fn.includes('keyUsageIndex'), 'resetPriceCaches 没清 keyUsageIndex');
  // 只有真的刷成功才作废 + 通知
  assert.match(main, /if \(pricesUpdated\) \{\s*lastPriceUpdateAt[^}]*resetPriceCaches\(\);\s*sendPricesUpdated\(\);/s,
    '刷新成功后没有作废索引/通知窗口');
});

test('资料库不整页 reload，只发 prices:updated 原地刷新', () => {
  const main = read('main.js');
  assert.match(main, /const structural = mapsUpdated \|\| okFiles\.has\('quests-dump\.json'\)/,
    '没区分"结构数据变了"和"只是价格变了"');
  assert.match(main, /if \(structural && libraryWin/, '资料库 reload 条件不对');
  assert.match(main, /webContents\.send\('prices:updated'/, '没有发 prices:updated');
  // 四个端都要接上
  assert.match(read('preload.js'), /onPricesUpdated/, 'preload 没暴露 onPricesUpdated');
  assert.match(read('renderer/library.js'), /onPricesUpdated\(/, '资料库没订阅价格刷新');
  assert.match(read('renderer/library.js'), /function invalidatePriceDumps/, '资料库没作废旧数据');
  assert.match(read('renderer/map.js'), /onPricesUpdated\(/, '主窗口没作废 price-index');
});

test('打包清单带上抓取脚本并解包（子进程读不到 asar）', () => {
  const pkg = JSON.parse(read('package.json'));
  const files = pkg.build.files.join('\n');
  assert.match(files, /tools\/fetch-economy\.js/, '打包清单缺 fetch-economy.js');
  assert.match(files, /tools\/fetch-market\.js/, '打包清单缺 fetch-market.js');
  assert.match(pkg.build.asarUnpack.join('\n'), /tools\/\*\*/, 'tools 没进 asarUnpack，子进程跑不起来');
});

test('抓取脚本：缓存写不进去不算抓取失败', () => {
  for (const f of ['tools/fetch-economy.js', 'tools/fetch-market.js']) {
    const src = read(f);
    assert.match(src, /TARKOV_NO_CACHE/, `${f} 没认 TARKOV_NO_CACHE`);
    // 写缓存必须自己 try 住（fetch-market 原来写失败会被当成抓取失败重试 3 次）
    assert.match(src, /缓存写入失败（忽略）/, `${f} 缓存写入没有兜底`);
  }
});

test('输出文件原子写（后台重跑时资料库可能正在读）', () => {
  for (const f of ['tools/fetch-economy.js', 'tools/fetch-market.js']) {
    const src = read(f);
    assert.match(src, /function writeAtomic/, `${f} 没有原子写`);
    assert.ok(!/fs\.writeFileSync\(OUT, JSON\.stringify/.test(src),
      `${f} 还在直接覆盖 OUT（会读到半个 JSON）`);
    assert.match(src, /fs\.renameSync\(tmp, file\)/, `${f} 原子写没走 rename`);
  }
});
