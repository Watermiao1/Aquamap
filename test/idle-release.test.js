'use strict';

/**
 * 闲置回收（内存优化第三、四步）。
 *
 * 塔科夫本身吃内存，这软件的原则是：**用不到的东西不留在内存里**。
 *
 *  1) OCR 透明浮窗（查价卡 + 虚线框）隐藏 60 秒后销毁。
 *     每个隐藏的 BrowserWindow 仍是一个独立渲染进程，空窗口常驻 60~120MB；
 *     按 F3 才用一次，却整天养着两个空窗口是纯浪费。重建 <200ms，且发生在 OCR 的十几秒里，无感。
 *  2) economy-dump 索引闲置 10 分钟释放。
 *     8.2MB JSON → 常驻堆约 18MB（5498 物品 + 15959 条折叠索引）。
 *     只有按 F3 查价、资料库钥匙页会用到，重新 parse 约 0.4 秒。
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const MAIN = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf-8');

const bodyOf = (name) => {
  const m = new RegExp(`function ${name}\\([^)]*\\) \\{[\\s\\S]*?\\n\\}`).exec(MAIN);
  assert.ok(m, `没找到 ${name}`);
  return m[0];
};

test('浮窗隐藏后会定时销毁（省一个渲染进程）', () => {
  assert.match(MAIN, /const OVERLAY_IDLE_MS = 60 \* 1000/, '没有闲置阈值');
  assert.match(MAIN, /function scheduleOverlayIdle\(/, '没有销毁调度');
  assert.match(MAIN, /function cancelOverlayIdle\(/, '没有取消调度');

  const sched = bodyOf('scheduleOverlayIdle');
  // 只销毁"仍然隐藏"的窗口：用户可能刚又按了 F3，正在看的窗口不能杀
  assert.match(sched, /!ocrPriceWin\.isVisible\(\)/, '销毁前没检查查价窗是否已重新显示');
  assert.match(sched, /!ocrBoxWin\.isVisible\(\)/, '销毁前没检查虚线框是否已重新显示');
  assert.match(sched, /ocrPriceWin\.destroy\(\)/, '没有真正销毁查价窗');
  assert.match(sched, /ocrBoxWin\.destroy\(\)/, '没有真正销毁虚线框');
  // 定时器必须 unref：否则关窗后 app 还会被它拖住
  assert.match(sched, /ocrPriceIdleTimer\.unref/, '查价窗定时器没 unref');
  assert.match(sched, /ocrBoxIdleTimer\.unref/, '虚线框定时器没 unref');
});

test('显示前取消销毁、隐藏后开始计时', () => {
  assert.match(bodyOf('showOcrBox'), /cancelOverlayIdle\(\)/, '显示虚线框前没取消销毁');
  assert.match(bodyOf('showOcrPriceWin'), /cancelOverlayIdle\(\)/, '显示查价窗前没取消销毁');
  assert.match(bodyOf('hideOcrPriceWin'), /scheduleOverlayIdle\(\)/, '隐藏查价窗后没开始计时');
  // hideOcrBox 可能被单独调用（不走 hideOcrPriceWin），所以它自己也要排期
  assert.match(bodyOf('hideOcrBox'), /scheduleOverlayIdle\(\)/, '单独隐藏虚线框时不会被回收');
});

test('闲置释放 economy/需求索引，且状态能复位重载', () => {
  assert.match(MAIN, /const ECON_IDLE_MS = 10 \* 60 \* 1000/, '没有闲置阈值');
  assert.match(MAIN, /function releaseEconIndex\(/, '没有释放函数');
  // 真正的字段清理由 clearEconIndexes 负责（价格刷新也走它，避免两处漏改）
  assert.match(bodyOf('releaseEconIndex'), /clearEconIndexes\(\)/, '释放时没调用统一的清理函数');

  const rel = bodyOf('clearEconIndexes');
  for (const line of [
    'econByText = null',
    'econById = null',
    'econLoaded = false',      // 关键：不复位这个，ensureEconIndex 会以为还在，永远返回空
    'reqDump = null',
    'hideoutNeedIndex = null',
    'barterByReward = null',
    'needsLoaded = false',
  ]) {
    assert.ok(rel.includes(line), `释放时没清理 ${line}`);
  }

  // 2026-11-23 起：价格刷新**不再整体清空** econ 索引（清空后要同步重建 = 3~14 秒冻结）。
  // 改成双缓冲：旧索引继续用，worker 建好新的再原子替换（见 warmEconIndex）。
  assert.ok(!bodyOf('resetPriceCaches').includes('clearEconIndexes()'), '价格刷新又回去整体清空了');
  assert.match(bodyOf('resetPriceCaches'), /warmEconIndex\(true\)/, '价格刷新没在后台重建');

  // 释放后必须能重新加载：ensure 系列靠的就是这几个标志位
  assert.match(MAIN, /function ensureEconIndex\(\) \{\s*\n\s*if \(econLoaded\) return true;/, 'ensureEconIndex 的幂等判断被改了');
  assert.match(MAIN, /function ensureNeedsIndex\(\) \{\s*\n\s*if \(needsLoaded\) return true;/, 'ensureNeedsIndex 的幂等判断被改了');
});

test('每次真正用到索引都记一次使用时间', () => {
  assert.match(MAIN, /function noteEconUsed\(/, '没有记录使用时间');
  for (const fn of ['findItemsByText', 'needsOfItem', 'bartersFor', 'keyInfo']) {
    assert.match(bodyOf(fn), /noteEconUsed\(\)/, `${fn} 用了索引却没记账，会被误判闲置`);
  }
  // 监视器 60 秒检查一次，到点才释放（不能一装上就释放）
  const watch = bodyOf('startEconIdleWatch');
  assert.match(watch, /\}, 60 \* 1000\)/, '检查周期不对');
  assert.match(watch, /Date\.now\(\) - econLastUsedAt < ECON_IDLE_MS/, '没比较最近使用时间');
});

test('退出时停掉闲置定时器（别拖住进程退出）', () => {
  const q = /app\.on\('before-quit'[\s\S]*?\n\}\);/.exec(MAIN);
  assert.ok(q, '没找到 before-quit');
  assert.match(q[0], /stopEconIdleWatch\(\)/, '退出时没停经济索引监视');
  assert.match(q[0], /cancelOverlayIdle\(\)/, '退出时没停浮窗销毁定时器');
});
