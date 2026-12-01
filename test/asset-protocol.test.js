'use strict';

/**
 * `app://` 协议处理器不许同步读盘。
 *
 * 用户反馈（2026-11-11）："缩小任务还是会卡死"、"点击之后整个鼠标键盘失灵 1 秒"。
 * 实测定位（app.log 的 [lag]/[slow] 探针）：
 *   - 滚 20 次滚轮 → `[lag] 主进程事件循环卡了 3007ms`，且**没有任何慢 IPC** —— 卡在协议处理器里；
 *   - 原因：地图瓦片/图标全走 `app://`，而处理器是 `fs.statSync` + `fs.readFileSync`，
 *     缩放时渲染层一口气请求几十上百张瓦片，主进程只能一张张同步读，事件循环被占满。
 *   - 还一律 `cache-control: no-store`：每次缩放都把瓦片重读一遍，雪上加霜。
 *
 * 改成异步读 + 图片缓存后，同一套操作 0 条 lag。这里把两条约束钉住。
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const main = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf-8');

/** 截出 `protocol.handle('app'` 那一整段（到下一个顶格 `});` 为止） */
function protocolHandler() {
  const at = main.indexOf("protocol.handle('app'");
  if (at < 0) return '';
  const end = main.indexOf('\n  });', at);
  return main.slice(at, end < 0 ? at + 3000 : end + 5);
}

test('app:// 静态资源必须异步读，不许 statSync / readFileSync', () => {
  // 只看代码：注释里为了留个来龙去脉会写出旧实现的名字（`fs.readFileSync`），
  // 直接对整个片段 includes 会被自己的注释绊倒。
  const h = protocolHandler().replace(/^\s*\/\/.*$/gm, '');
  assert.ok(h, '找不到 app:// 协议处理器');
  assert.ok(!/readFileSync/.test(h), '协议处理器还在 readFileSync —— 缩放时会同步读几十张瓦片，卡死主进程');
  assert.ok(!/statSync/.test(h), '协议处理器还在 statSync（同步 IO 一样会占住事件循环）');
  assert.match(h, /await fs\.promises\.readFile\(full\)/, '没有改成异步读');
});

test('瓦片/图标要给缓存，代码和页面每次校验', () => {
  const fn = main.slice(main.indexOf('function assetCacheControl'), main.indexOf('function assetCacheControl') + 400);
  assert.ok(fn, '没有 assetCacheControl');
  assert.match(fn, /png\|webp/, '图片后缀没覆盖');
  assert.match(fn, /max-age=/, '图片没给缓存窗口 —— 每次缩放都会重新读盘');
  assert.match(fn, /'no-cache'/, '代码/页面必须每次校验（否则改完不生效）');
  // 缓存窗口别太长：URL 里没有版本号，更新后可能看到旧瓦片
  const age = fn.match(/max-age=(\d+)/);
  assert.ok(age && Number(age[1]) <= 86400, `缓存窗口 ${age && age[1]}s 太长（URL 没版本号，更新后会显示旧图）`);
  // 协议处理器要用上它
  assert.match(protocolHandler(), /assetCacheControl\(rel\)/, '协议处理器没用 assetCacheControl');
  assert.ok(!/cache-control': 'no-store'[\s\S]{0,80}status: 200,\n      \}\);/.test(protocolHandler()), '静态资源还在 no-store');
});

test('卡顿探针：慢 IPC 要能指出通道名', () => {
  assert.match(main, /\[slow\] ipc \$\{channel\}/, '慢 IPC 没记通道名，出问题还是没法定位');
  // 必须在 setupIpc 之前就把 handle 包好（否则注册时拿到的是原函数）
  const wrapAt = main.indexOf('const rawIpcHandle = ipcMain.handle.bind(ipcMain)');
  const setupAt = main.indexOf('function setupIpc()');
  assert.ok(wrapAt > 0 && setupAt > 0, '找不到包装点或 setupIpc');
  assert.ok(wrapAt > setupAt, '包装点要在 setupIpc 定义之后、调用之前（现在是模块顶层，whenReady 前执行）');
});
