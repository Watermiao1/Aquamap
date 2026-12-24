'use strict';

/**
 * 房间联机的接线（静态检查）：界面元素、preload API、主进程挂钩、打包清单。
 * 这些点任何一处断了，功能就会"看着有按钮、点了一点反应都没有"，所以用测试钉住。
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf-8');

test('设置页里有完整的房间卡片，顶栏有状态胶囊', () => {
  const html = read('renderer/map.html');
  for (const id of [
    'room-chip', 'room-state', 'set-room-enabled', 'set-room-url', 'set-room-port',
    'set-room-id', 'set-room-pass', 'set-room-nick', 'set-room-pos', 'set-room-anno',
    'room-test', 'room-connect', 'room-disconnect', 'room-hint',
  ]) {
    assert.ok(html.includes(`id="${id}"`), `缺少 #${id}`);
  }
  // 房间卡片里的按钮必须在 form 里也不会误提交（设置弹窗是 method=dialog 的表单）
  for (const id of ['room-test', 'room-connect', 'room-disconnect']) {
    assert.match(html, new RegExp(`<button type="button" id="${id}"`), `#${id} 必须写明 type="button"`);
  }
  assert.ok(html.includes('默认关'), '卡片里要写清楚"默认关/不填就不联网"');
});

test('preload 暴露了房间 API', () => {
  const pre = read('preload.js');
  for (const k of ['roomTest', 'roomStatus', 'roomReconnect', 'roomLeave']) {
    assert.ok(pre.includes(`${k}:`), `preload 缺少 ${k}`);
    assert.ok(pre.includes(`'room:`), 'preload 里应该有 room: 开头的 IPC 通道');
  }
  assert.ok(pre.includes("'room:test'") && pre.includes("'room:leave'"));
});

test('主进程：配置变化重连、广播带房间状态、换图/定位上报、退出时收尾', () => {
  const main = read('main.js');
  // 只要求"从 roomClientModule 里解构出 RoomClient"，别把整串名单钉死
  // （加个 parseServer 之类的工具函数不该让这条测试红）
  assert.match(main, /const \{[^}]*\bRoomClient\b[^}]*\} = roomClientModule;/, 'main.js 没有从 room-client 取 RoomClient');
  assert.ok(main.includes('room: room ? room.snapshot() : null'), '广播里要带上房间快照');
  assert.ok(main.includes("if (room && Object.prototype.hasOwnProperty.call(patch, 'mapId')) room.setMap(state.mapId);"), '换图要上报');
  assert.ok(main.includes('pushPosition()'), '定位要上报');
  assert.ok(main.includes('if (roomChanged) syncRoom();'), '房间配置变了才重新握手');
  assert.ok(main.includes('if (room) room.destroy();'), '退出时要收尾（别留着定时器/连接）');
  assert.ok(main.includes("ipcMain.handle('room:test'"), '缺少 room:test');
  assert.ok(main.includes("ipcMain.handle('room:leave'"), '缺少 room:leave');
  // 默认必须是不联机：离线优先是产品的硬承诺
  assert.match(main, /room:\s*\{[\s\S]*?enabled: false,/, 'settings.room.enabled 默认必须是 false');
});

test('渲染层：设置读写、状态渲染、三个按钮都接上了', () => {
  const js = read('renderer/map.js');
  assert.match(js, /function roomFormPatch\(\)/, '缺少 roomFormPatch()');
  assert.match(js, /function renderRoomStatus\(room\)/, '缺少 renderRoomStatus()');
  // 房间卡片不再经过「保存」按钮（设置页改成即时生效）：文本字段走 LIVE_FIELDS 的 change，
  // 「加入房间」按钮仍然把整份表单一次性写下去
  assert.ok(js.includes('await api.setConfig({ room: patch })'), '「加入房间」要把表单里的房间配置写进配置');
  assert.match(read('renderer/common/settings-live.js'), /sel: '#set-room-url', path: 'room\.url'/,
    '房间地址要能即时生效');
  assert.ok(js.includes("$('#room-test').addEventListener"), '测试连接按钮没接');
  assert.ok(js.includes("$('#room-connect').addEventListener"), '加入房间按钮没接');
  assert.ok(js.includes("$('#room-disconnect').addEventListener"), '离开房间按钮没接');
  assert.ok(js.includes('renderRoomStatus(state.room)'), '主进程状态到了要刷新房间显示');
  // 客户端与主进程必须用同一个协议版本
  const rc = require('../src/room-client.js');
  const proto = require('../server/protocol.js');
  assert.strictEqual(rc.PROTO, proto.PROTO, '客户端/服务端协议版本必须一致');
});

test('打包清单里带上了共用的协议文件（否则打包版一进设置页就报错）', () => {
  const pkg = JSON.parse(read('package.json'));
  assert.ok(pkg.build.files.includes('server/protocol.js'), 'electron-builder 的 files 里必须包含 server/protocol.js');
  assert.ok(pkg.dependencies && pkg.dependencies.ws, 'ws 必须是运行时依赖（Electron 主进程没有全局 WebSocket）');
  // 服务端自己的依赖与镜像配置
  const sp = JSON.parse(read('server/package.json'));
  assert.ok(sp.dependencies.ws);
  assert.ok(fs.existsSync(path.join(ROOT, 'server', 'Dockerfile')));
  assert.ok(fs.existsSync(path.join(ROOT, 'server', 'docker-compose.yml')));
  assert.ok(fs.existsSync(path.join(ROOT, '.github', 'workflows', 'server.yml')));
});

test('创建/加入向导：入口、随机按钮、邀请卡、SakuraFrp 指南与监听范围都有真实控件', () => {
  const html = read('renderer/map.html');
  for (const id of [
    'room-mode-host', 'room-mode-join', 'room-quick-host', 'room-random-id', 'room-random-pass',
    'room-address-normalize', 'room-invite', 'room-invite-copy', 'room-invite-copy-pass',
    'room-invite-paste-input', 'room-invite-paste-join', 'room-manual-details',
    'room-sakura-open', 'room-diag', 'set-server-listen', 'set-server-public-url',
  ]) assert.ok(html.includes(`id="${id}"`), `缺少 #${id}`);
  assert.match(html, /data-room-pane="host"/, '缺少创建房间面板');
  assert.match(html, /data-room-pane="join"/, '缺少加入房间面板');
  assert.match(html, /仅本机（给 SakuraFrp 等穿透）/, '监听范围没有说明 loopback 用途');
  assert.match(html, /局域网 \/ EasyTier/, '全部网卡没有说明 EasyTier 用途');
  assert.match(html, /SakuraFrp 怎么填/, '缺少 SakuraFrp 使用提示');
  assert.match(html, /粘贴朋友发来的邀请/, '加入页缺少一键粘贴入口');
  const live = read('renderer/common/settings-live.js');
  assert.match(live, /#set-server-listen[\s\S]*?serverListen/, '监听范围没接即时配置');
  assert.match(live, /#set-server-public-url[\s\S]*?serverPublicUrl/, '朋友连接地址没接配置');
});

test('邀请与穿透链路：随机凭证/地址拆分/剪贴板/Sakura 文档全部跨层接通', () => {
  const pre = read('preload.js');
  const main = read('main.js');
  const js = read('renderer/map.js');
  assert.match(pre, /roomGenerate: \(\) => ipcRenderer\.invoke\('room:generate'\)/);
  assert.match(pre, /roomBuildInvite: \(data\) => ipcRenderer\.invoke\('room:build-invite'/);
  assert.match(pre, /roomParseInvite: \(text\) => ipcRenderer\.invoke\('room:parse-invite'/);
  assert.match(pre, /roomParseEndpoint: \(input, defaultPort\) => ipcRenderer\.invoke\('room:parse-endpoint'/);
  assert.match(pre, /copyText: \(text\) => ipcRenderer\.invoke\('clipboard:write'/);
  assert.match(pre, /readText: \(\) => ipcRenderer\.invoke\('clipboard:read-text'/);
  assert.match(main, /ipcMain\.handle\('room:generate'/);
  assert.match(main, /ipcMain\.handle\('room:parse-endpoint'/);
  assert.match(main, /clipboard\.writeText\(s\)/);
  assert.match(js, /function normalizeRoomEndpointField/, '缺少粘贴地址拆分');
  assert.match(js, /function joinFromInviteText/, '缺少整段邀请解析并加入');
  assert.match(js, /api\.readText\(\)/, '没有读取剪贴板里的整段邀请');
  assert.match(js, /api\.roomParseInvite\(raw\)/, '邀请文本没有交给主进程解析');
  assert.match(js, /room-invite-copy-pass[\s\S]{0,100}?copyRoomInvite\(true\)/, '含口令邀请没接线');
  assert.ok(js.includes('https://doc.natfrp.com/launcher/usage.html'), 'SakuraFrp 文档入口缺失');
  assert.match(js, /serverStart\(\{\s*port,[\s\S]{0,80}?listen/, '创建房间没把监听范围传给服务端');
});

test('监听范围写入配置并传给内嵌服务端：loopback 不再默认暴露到全部网卡', () => {
  const main = read('main.js');
  assert.match(main, /serverListen:\s*'all'/, '旧配置默认值不应突然改成仅本机');
  assert.match(main, /merged\.serverListen = merged\.serverListen === 'loopback'/, '脏配置没归一化');
  assert.match(main, /localServer\.start\(\{ port, host \}\)/, 'server:start 没传监听地址');
  assert.match(main, /localServer\.start\(\{ port: settings\.serverPort, host: listenHost\(settings\.serverListen\) \}\)/, '自动开房没传监听地址');
  assert.match(read('src/local-server.js'), /host: \(bound && bound\.address\)/, '服务端状态没回传实际监听地址');
});
