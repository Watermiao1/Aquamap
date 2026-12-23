'use strict';

/**
 * 在本机开房（服务端内嵌跑在主进程里）。
 *
 * 背景：打包成 portable 之后既没有 node 也没有 npm，用户敲不了 `npm run room`，
 * 所以设置页加了个「启动服务端」按钮，由主进程 require server/server.js 起监听。
 * 这一组测试盯的是那条链路上最容易悄悄坏掉的几处：
 *   - 能不能真的起/停（端口 0 挑空闲端口，别占着 8787 影响别人）
 *   - 状态对象能不能过 IPC（含函数/循环引用的对象 structuredClone 会直接抛）
 *   - 端口被占用时是不是一句人话，而不是一串 errno
 *   - 界面/主进程/打包清单有没有接上（少一处按钮就是个摆设）
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const net = require('node:net');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf-8');
const localServer = require('../src/local-server.js');

/** GET /healthz（127.0.0.1，超时 2s；连不上就返回 null） */
function healthz(port) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/healthz', timeout: 2000 }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => {
        try { resolve({ code: res.statusCode, body: JSON.parse(body) }); } catch { resolve({ code: res.statusCode, body: null }); }
      });
    });
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.on('error', () => resolve(null));
  });
}

test('起服务端：拿到端口、/healthz 通、状态能过 IPC', async () => {
  const res = await localServer.start({ port: 0 });
  try {
    assert.strictEqual(res.ok, true, `启动失败：${res.error}`);
    assert.strictEqual(res.state.running, true);
    assert.ok(res.state.port > 0, '端口 0 应该由系统挑一个空闲端口回来');

    const h = await healthz(res.state.port);
    assert.ok(h, '起来之后 /healthz 应该连得上');
    assert.strictEqual(h.code, 200);
    assert.strictEqual(h.body.ok, true);
    assert.ok(h.body.ver, 'healthz 里要有服务端版本');

    // 状态要能直接塞进 IPC（structuredClone 不接受函数，所以 cfg 那种带 logger 的对象不能外传）
    const clone = structuredClone(localServer.state());
    assert.strictEqual(clone.running, true);
    assert.ok(Array.isArray(clone.lan), 'lan 是数组（设置页要拼"朋友填这个"）');
    assert.ok(Array.isArray(clone.log), '日志是字符串数组');
    assert.ok(clone.log.some((l) => /监听/.test(l)), `启动日志里应该有监听那一行：${clone.log.join(' | ')}`);
  } finally {
    await localServer.stop();
  }
  assert.strictEqual(localServer.state().running, false);
});

test('重复启动是幂等的（设置页连点两下不该报错，也不该换端口）', async () => {
  const a = await localServer.start({ port: 0 });
  try {
    const b = await localServer.start({ port: 0 });
    assert.strictEqual(b.ok, true);
    assert.strictEqual(b.state.port, a.state.port, '已经在跑就别再起一个');
  } finally {
    await localServer.stop();
  }
});

test('停止之后端口真的放开了（不能留僵尸监听）', async () => {
  const res = await localServer.start({ port: 0 });
  const port = res.state.port;
  await localServer.stop();
  // 停完再起一个同端口的：能起来就说明上一个真的关掉了
  const again = await localServer.start({ port });
  try {
    assert.strictEqual(again.ok, true, `端口 ${port} 没被释放：${again.error}`);
  } finally {
    await localServer.stop();
  }
});

test('端口被占用时给一句人话（不是 errno 堆栈）', async () => {
  const blocker = net.createServer();
  await new Promise((r) => blocker.listen(0, '0.0.0.0', r));
  const busy = blocker.address().port;
  try {
    const res = await localServer.start({ port: busy });
    assert.strictEqual(res.ok, false);
    assert.match(res.error, /已被占用/, `错误信息要能看懂：${res.error}`);
    assert.strictEqual(res.state.running, false);
    assert.strictEqual(res.state.error, res.error, '状态里也要带上这句，设置页才显示得出来');
    // 失败之后不能把模块卡死在"半启动"状态：换个端口还得能起
    const retry = await localServer.start({ port: 0 });
    assert.strictEqual(retry.ok, true, `失败后重试起不来：${retry.error}`);
    await localServer.stop();
  } finally {
    blocker.close();
  }
});

test('监听范围：loopback 只绑 127.0.0.1，状态回报系统实际绑定地址', async () => {
  const res = await localServer.start({ port: 0, host: '127.0.0.1' });
  try {
    assert.strictEqual(res.ok, true, res.error);
    assert.strictEqual(res.state.host, '127.0.0.1');
    assert.ok(await healthz(res.state.port), '回环地址上的健康检查应该正常');
  } finally {
    await localServer.stop();
  }
});

test('接线：设置页有按钮、主进程有 IPC、打包清单带上了服务端本体', () => {
  const html = read('renderer/map.html');
  assert.ok(/id="server-start"/.test(html), '设置页缺少「启动服务端」按钮');
  assert.ok(/id="server-stop"/.test(html), '设置页缺少「停止」按钮');
  assert.ok(/id="set-server-port"/.test(html), '设置页缺少服务端端口输入框');
  assert.ok(/id="set-server-auto"/.test(html), '设置页缺少「启动应用时自动开房」开关');
  assert.ok(/id="server-state"/.test(html), '设置页缺少状态行');
  assert.ok(/id="server-log"/.test(html), '设置页缺少日志框（双击启动的 exe 没控制台，日志只能看这里）');

  const main = read('main.js');
  assert.ok(/require\('\.\/src\/local-server'\)/.test(main), 'main.js 没有引入 src/local-server');
  assert.ok(/ipcMain\.handle\('server:start'/.test(main), 'main.js 没有 server:start');
  assert.ok(/ipcMain\.handle\('server:stop'/.test(main), 'main.js 没有 server:stop');
  assert.ok(/ipcMain\.handle\('server:status'/.test(main), 'main.js 没有 server:status');
  assert.ok(/serverAutoStart:\s*false/.test(main), 'main.js 的默认配置里没有 serverAutoStart');
  assert.ok(/serverPort:\s*8787/.test(main), 'main.js 的默认配置里没有 serverPort');
  assert.ok(/syncLocalServer\(\)/.test(main), '启动流程里没有 syncLocalServer（勾了自动开房也不会起）');
  assert.ok(/localServer\.stop\(\)/.test(main), '退出应用时没有停服务端（会留僵尸进程占端口）');

  const preload = read('preload.js');
  for (const fn of ['serverStatus', 'serverStart', 'serverStop']) {
    assert.ok(new RegExp(`${fn}:`).test(preload), `preload 没有暴露 ${fn}`);
  }

  const js = read('renderer/map.js');
  assert.ok(/function renderServerState/.test(js), 'map.js 没有 renderServerState');
  assert.ok(/refreshServerStatus/.test(js), 'map.js 没有 refreshServerStatus（状态行不会更新）');

  // 打包清单：服务端本体必须进包，否则打包后按钮点了只会报 MODULE_NOT_FOUND
  const pkg = JSON.parse(read('package.json'));
  const files = (pkg.build && pkg.build.files) || [];
  assert.ok(files.includes('server/server.js'), 'build.files 里没有 server/server.js（打包后开不了房）');
  assert.ok(files.includes('server/package.json'), 'build.files 里没有 server/package.json（server.js 要读版本号）');
});
