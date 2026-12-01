'use strict';

/**
 * 后台建"查价索引"的 worker（用户 2026-11-23）。
 *
 * 为什么要有它：economy-dump.json 有 11MB，主进程里 `JSON.parse(readFileSync)` +
 * 建索引会把事件循环冻住 3~14 秒（用户日志实测：21.7 小时里主进程被冻 744 秒）。
 * 挪到这里之后，主进程只负责"收结果"，全程不阻塞。
 *
 * 同时算一份内容哈希：价格刷新时如果上游数据没变（很常见，上游 10 分钟才出一批），
 * 主进程可以直接沿用旧索引，连替换都不用做。
 *
 * 注意：**不要**在这里 require electron 的东西 —— 纯 node 环境。
 */

const { parentPort, workerData } = require('worker_threads');
const fs = require('fs');
const crypto = require('crypto');
const { buildEconIndex } = require('./econ-index');

try {
  const file = workerData && workerData.file;
  const t0 = Date.now();
  const buf = fs.readFileSync(file);
  const hash = crypto.createHash('sha256').update(buf).digest('hex');
  const dump = JSON.parse(buf.toString('utf8'));
  const built = buildEconIndex(dump);
  parentPort.postMessage({
    ok: true,
    hash,
    ms: Date.now() - t0,
    items: built.items.length,
    keysAdded: built.keysAdded,
    fetchedAt: (dump && dump.fetchedAt) || null,
    traders: (dump && dump.traders) || {},
    // 只回主进程真正用到的三样；`items` 不回（5498 个对象白克隆一遍）
    built: { byText: built.byText, byId: built.byId, keyIds: built.keyIds },
  });
} catch (e) {
  parentPort.postMessage({ ok: false, error: String((e && e.message) || e) });
}
