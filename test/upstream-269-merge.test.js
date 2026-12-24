'use strict';

/**
 * 上游 2.6.9 合入 Fork 的接缝检查。
 *
 * 上游 release 包里的代码把系统热键改成统一 uiohook、新增手机投影/收集/截图目录，
 * 并重排了主界面控件。这里只钉住合并时最容易静默丢掉的几处：版本与二维码依赖、
 * Raw Input 下 F3 的动态系统热键例外、手机投影尊重监听范围、候选点选与普通查价的
 * 时间口径一致。
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf-8');

test('版本与依赖：源码、lockfile 都是 2.6.9，手机投影二维码依赖已锁住', () => {
  const pkg = JSON.parse(read('package.json'));
  const lock = JSON.parse(read('package-lock.json'));
  assert.strictEqual(pkg.version, '2.6.9');
  assert.strictEqual(lock.version, '2.6.9');
  assert.strictEqual(lock.packages[''].version, '2.6.9');
  assert.strictEqual(pkg.dependencies.qrcode, '^1.5.4');
  assert.strictEqual(lock.packages[''].dependencies.qrcode, '^1.5.4');
  assert.ok(lock.packages['node_modules/qrcode'], 'lockfile 没有二维码包');
  assert.ok(pkg.build.files.includes('web/**/*'), '手机投影网页未打进 asar');
});

test('主进程与 preload 保留了 Fork 的 OCR / 房间接口，也接上上游 2.6.9 新接口', () => {
  const main = read('main.js');
  const preload = read('preload.js');
  const pkg = JSON.parse(read('package.json'));
  for (const fn of ['ocrPick', 'roomGenerate', 'roomBuildInvite', 'roomParseInvite', 'copyText', 'readText']) {
    assert.match(preload, new RegExp(`\\b${fn}:`), `preload 丢了 Fork 接口 ${fn}`);
  }
  for (const fn of ['mobileInfo', 'mobileUseLocal', 'collectList', 'collectSet', 'gotoQuestByName', 'gotoHideout']) {
    assert.match(preload, new RegExp(`\\b${fn}:`), `preload 丢了上游 2.6.9 接口 ${fn}`);
  }
  for (const ch of ['ocr:pick', 'room:build-invite', 'room:parse-invite', 'mobile:info', 'mobile:use-local', 'collect:set']) {
    assert.ok(main.includes(`'${ch}'`), `主进程没有接 ${ch}`);
  }
  for (const f of ['web/m/index.html', 'web/m/app.js', 'src/collect-groups.js', 'src/shot-path.js']) {
    assert.ok(fs.existsSync(path.join(ROOT, f)), `缺少上游 2.6.9 文件 ${f}`);
  }
  assert.ok(fs.readFileSync(path.join(ROOT, 'web/m/index.html'), 'utf-8').length > 200);
  assert.ok(pkg.build.files.includes('server/server.js'), '打包仍须包含内嵌房间服务端');
});

test('F3 Raw Input 例外：只有 hook 模式的 OCR 才在前台动态登记，组合键永久注册不被回收', () => {
  const main = read('main.js');
  const sync = main.slice(main.indexOf('async function syncSystemHotkeysForLock('), main.indexOf('async function toggleBigMap('));
  assert.match(sync, /if \(name === 'ocrHotkey'\) return HOTKEY_SLOTS\.ocrHotkey\.mode === 'hook'/);
  assert.match(sync, /if \(name === 'ocrHotkey' && slot\.mode !== 'hook'\) continue;/);
  assert.match(sync, /const forkOcrSystem = name === 'ocrHotkey';/);
  assert.match(sync, /if \(!forkOcrSystem && uiohook && letterAccelParts\(accel\)\)/);
  assert.match(main, /SYSTEM_HOTKEY_ACTIONS = \{[\s\S]{0,180}?ocrHotkey: \(\) => triggerOcrFromSystemHotkey\(\)/);
  const hook = main.slice(main.indexOf('function handleLetterHotkey('), main.indexOf('const inputHookReasons'));
  assert.match(hook, /entry\.name === 'ocrHotkey' && systemHotkeyLive\.get\('ocrHotkey'\)\) return;/,
    '同一次 F3 同时被系统热键和 uiohook 收到时会弹两次');
  const apply = main.slice(main.indexOf('function applyHotkey('), main.indexOf('function applyOcrHotkey('));
  assert.match(apply, /slot\.mode = 'hook'/);
  assert.match(apply, /slot\.mode = 'global'/);
});

test('手机投影：自动启动服务端时沿用 Fork 的监听范围，loopback 时明确提示而不是偷绑全部网卡', () => {
  const main = read('main.js');
  const from = main.indexOf('function mobileRoomKey()');
  const to = main.indexOf("ipcMain.handle('mobile:stop'", from);
  const block = main.slice(from, to);
  assert.match(block, /const MOBILE_NEEDS_LAN =/, 'loopback 没给手机投影可读提示');
  assert.strictEqual((block.match(/if \(settings\.serverListen === 'loopback'\) return \{ ok: false, error: MOBILE_NEEDS_LAN \};/g) || []).length, 2,
    '两个自动启动入口都应先检查监听范围');
  assert.strictEqual((block.match(/host: listenHost\(settings\.serverListen\)/g) || []).length, 2,
    '两个自动启动入口都应传监听地址');
  assert.match(block, /mobileBoundToLoopback\(st\)\) return \{ ok: false, error: MOBILE_NEEDS_LAN/);
  assert.ok(!/localServer\.start\(\{ port: settings\.serverPort \}\)/.test(block), '还有绕过监听范围的启动');
});

test('候选点选与普通查价使用同一价格时间口径', () => {
  const main = read('main.js');
  const pick = main.slice(main.indexOf("ipcMain.on('ocr:pick'"), main.indexOf("ipcMain.handle('server:status'"));
  assert.match(pick, /payload\.priceAt = econFetchedAt \|\| upAt \|\| null/);
  assert.match(pick, /payload\.priceClock = clockText\(payload\.priceAt\)/);
  assert.match(pick, /payload\.priceUpstreamAt = upAt/);
  assert.match(pick, /e\.sender !== ocrPriceWin\.webContents/, '候选点选没有校验发送窗口');
  assert.match(pick, /old\.candidates\.some/, '候选点选没有校验 id 属于本轮');
});

test('上游 2.6.9 没有修 F3 全局：小地图后台刷新保留，Fork 的 OCR 浮窗后台节流修复不能被合并掉', () => {
  const main = read('main.js');
  for (const [name, next] of [
    ['function createMiniWindow(', '// 资料库窗口'],
    ['function ensureOcrBoxWin(', 'function hideOcrBox('],
    ['function showOcrPriceWin(', 'function ocrPriceHtml('],
  ]) {
    const part = main.slice(main.indexOf(name), main.indexOf(next, main.indexOf(name)));
    assert.match(part, /backgroundThrottling: false/, `${name} 丢失后台不节流`);
  }
});
