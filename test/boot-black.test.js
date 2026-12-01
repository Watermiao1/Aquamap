'use strict';

/**
 * 启动黑屏（用户 2026-11-25 报了两个）。
 * 根因：LogWatcher 首次同步扫会话目录，慢盘上卡几十秒（日志 [lag] 17s / 84s），
 * 主进程卡住 -> IPC 不响应 -> 前端拿不到数据 -> 纯黑窗口。
 * 修：日志监视挪到首屏之后 + 页面预置"正在加载…"兜底 + 启动分段计时。
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf-8');

test('日志监视必须在主窗口首屏之后才启动（别卡在首屏前）', () => {
  const main = read('main.js');
  const ready = main.indexOf("mainWin.once('ready-to-show'");
  assert.ok(ready > 0, '找不到 ready-to-show');
  // 按「处理器结束」切，别写死字符数（这段会继续长：重启标记、boot 日志都是后加的）
  const end = main.indexOf('\n  });', ready);
  const block = main.slice(ready, end > ready ? end : ready + 4000);
  assert.ok(block.includes('startWatchers()'), 'ready-to-show 里没有启动日志监视');
  // 同步链里不能再有裸的 startWatchers()（会卡在 createMainWindow 之后）
  const boot = main.slice(main.indexOf('app.whenReady()'), main.indexOf('app.whenReady()') + 6000);
  const bare = boot.split('\n').filter((l) => /^\s{2}startWatchers\(\);/.test(l));
  assert.strictEqual(bare.length, 0, '启动同步链里还有 startWatchers()，会卡住首屏');
});

test('页面要有"正在加载…"兜底，地图画出来后移除', () => {
  const html = read('renderer/map.html');
  const css = read('renderer/map.css');
  const js = read('renderer/map.js');
  assert.ok(html.includes('id="boot-hint"'), 'HTML 没有 boot-hint');
  assert.ok(css.includes('#boot-hint'), 'CSS 没有 boot-hint 样式');
  assert.ok(js.includes("document.getElementById('boot-hint')"), 'JS 没处理 boot-hint');
  // 地图画出来才撤（在 loadMapDetail 的 setMap 之后）
  const ld = js.slice(js.indexOf('async function loadMapDetail'), js.indexOf('function renderFloorPicker'));
  assert.ok(ld.includes('boot-hint'), 'loadMapDetail 没撤兜底提示');
  assert.ok(ld.includes('setMap('), '前提变了：loadMapDetail 里没 setMap');
});

test('启动要有分段计时日志（下次卡住能定位到哪一步）', () => {
  const main = read('main.js');
  assert.ok(main.includes('[startup]'), '没有 [startup] 分段计时');
  assert.ok(main.includes('__lap('), '没有 __lap 计时辅助');
  assert.ok(main.includes("__lap('mapsData.load')"), 'mapsData.load 没计时');
  assert.ok(main.includes("__lap('createMainWindow')"), 'createMainWindow 没计时');
});

test('OCR 初始化必须延后（onefile 解包 880MB，会抢磁盘把首屏拖死）', () => {
  const main = read('main.js');
  // initPaddleOcr 不能在启动同步链里裸调，必须包在 setTimeout 里
  // 用 lastIndexOf：config:set 里也有一个（用户主动开启识物，本来就该立即启动，不算启动链）
  const idx = main.lastIndexOf('initPaddleOcr().catch');
  assert.ok(idx > 0, '找不到 initPaddleOcr 调用');
  const around = main.slice(Math.max(0, idx - 600), idx);
  assert.ok(around.includes('setTimeout('), 'initPaddleOcr 没包在 setTimeout 里（会抢磁盘拖死首屏）');
});

test('渲染进程崩溃后要自动重载（不重载就一直黑）', () => {
  const main = read('main.js');
  const i = main.indexOf("mainWin.webContents.on('render-process-gone'");
  assert.ok(i > 0, '没有主窗口的 render-process-gone 监听');
  // 按"处理器结束"切，别写死字符数（这段会继续长：launch-failed 分支就是后加的）
  const end = main.indexOf('\n  });', i);
  const block = main.slice(i, end > i ? end : i + 4000);
  assert.ok(block.includes('reload()'), '崩溃后没自动重载');
  assert.ok(block.includes('rendererCrashes'), '没有防死循环计数');
});

test('渲染进程反复崩溃要切软件渲染（GPU 崩溃兜底，用户 2026-11-25）', () => {
  const main = read('main.js');
  assert.ok(main.includes('GPU_CRASH_FLAG'), '没有崩溃标记文件');
  assert.ok(main.includes('gpuSoftwareMode'), '没有软件渲染模式标记');
  assert.ok(main.includes('app.disableHardwareAcceleration()'), '没禁用硬件加速');
  assert.ok(main.includes("appendSwitch('disable-gpu')"), '没加 disable-gpu 开关');
  // 连崩两次要写标记 + 自动重启
  const i = main.indexOf("mainWin.webContents.on('render-process-gone'");
  const end = main.indexOf('\n  });', i);
  const block = main.slice(i, end > i ? end : i + 6000);
  assert.ok(block.includes('GPU_CRASH_FLAG'), '崩溃处理没写标记');
  // 2026-11-30：重启统一走 relaunchApp()（portable 包要回到外层 exe，不能用 %TEMP% 解包副本）
  assert.ok(block.includes('relaunchApp('), '没自动重启（用户得手动重开）');
  assert.ok(block.includes('!gpuSoftwareMode'), '软件渲染还崩时会无限重启（没有防死循环）');
  // 沙箱兜底：清缓存还崩 -> 关沙箱（用户 2026-11-25 实测有效）
  // 2026-11-30：写标记抽成了 writeSandboxFlag()（launch-failed 那条也要用）
  assert.ok(block.includes('writeSandboxFlag('), '崩溃处理没有关沙箱这一步');
  // GPU 进程"静默降级"（不触发 child-process-gone）也必须能退到软件渲染：
  // 原来要求 gpuProcessCrashed 为真，那条退路永远走不到（2026-11-30 修）
  assert.ok(!block.includes('&& gpuProcessCrashed'), '软件渲染兜底又被绑回"GPU 进程必须崩过"了');
});

test('崩溃兜底：兼容模式不是无期徒刑（7 天过期 / 换驱动失效 / 显式退出清标记）', () => {
  const main = read('main.js');
  assert.ok(main.includes('SANDBOX_FLAG_TTL_MS'), '沙箱标记没有过期时间');
  assert.ok(main.includes('sandboxFlagStillValid'), '没有"标记是否还有效"的判断');
  // 驱动/显卡指纹变了要让标记失效，否则"更新完驱动还是黑屏"
  assert.ok(main.includes('GPU_DRIVER_FILE'), '没记显卡指纹');
  const i = main.indexOf("process.argv.includes('--enable-sandbox')");
  const block = main.slice(i, i + 400);
  assert.ok(block.includes('unlinkSync(SANDBOX_FLAG)'), '--enable-sandbox 没清标记，下次启动又回兼容模式');
});

test('黑屏诊断日志：GPU 进程崩溃 / 显卡信息 / exitCode 十六进制 / 首帧 DOM', () => {
  const main = read('main.js');
  // GPU 进程崩溃（以前完全没监听，GPU 崩了看不见）
  assert.ok(main.includes("app.on('child-process-gone'"), '没有 GPU/子进程崩溃监听');
  assert.ok(main.includes('details.type'), '没记录崩的是哪个子进程');
  // 显卡与硬件加速状态
  assert.ok(main.includes('getGPUFeatureStatus'), '没记录 GPU 特性状态');
  assert.ok(main.includes("getGPUInfo('basic')"), '没记录显卡/驱动信息');
  // exitCode 十六进制
  assert.ok(main.includes("toString(16)"), 'exitCode 没转十六进制');
  // 首帧 DOM 规模
  assert.ok(main.includes('querySelectorAll'), '没统计 DOM 节点数');
  assert.ok(main.includes('首帧：DOM'), '没打首帧规模日志');
});


// ---------------------------------------------------------------------------
// 主进程级兜底（2026-11-30 用户报"一开就闪退"）
// 那份 app.log 停在首帧之前，之后一行都没有 —— 主进程被自己的未处理异常结束了。
// ---------------------------------------------------------------------------
test('未捕获异常 / 未处理的 Promise 不许把进程带走（否则就是"一开就闪退、日志干净"）', () => {
  const main = read('main.js');
  assert.match(main, /process\.on\('uncaughtException'/, '没装 uncaughtException 兜底');
  assert.match(main, /process\.on\('unhandledRejection'/, '没装 unhandledRejection 兜底');
  // 处理器里必须写日志，不然拦住了也白拦
  assert.match(main, /\[fatal\] 未捕获异常/, '拦住了但不留痕');
  assert.match(main, /\[fatal\] 未处理的 Promise 拒绝/, '拦住了但不留痕');
});

test('所有 loadURL 都有人接 reject', () => {
  const main = read('main.js');
  // 除启动图（它自己 .catch 了）之外，app:// 页面一律走 safeLoad
  for (const tag of ['主窗口', '小地图', '资料库', '查价浮窗', '大地图']) {
    assert.ok(main.includes(`safeLoad(`) && main.includes(`'${tag}'`), `没有用 safeLoad 加载${tag}`);
  }
  // 裸调用只允许剩启动图那一个（它自己 .catch 了）
  const appLoads = main.split(".loadURL('app://").length - 1;
  assert.strictEqual(appLoads, 1, `还有裸 app:// loadURL 没人 catch：共 ${appLoads} 处（应只剩启动图）`);
});

test('安全模式：上次没画出首帧就死 -> 这次退到软件渲染 + 不透明浮窗', () => {
  const main = read('main.js');
  assert.match(main, /const SHOWN_FLAG = path\.join\(USER_DATA_DIR, 'main-shown\.flag'\)/, '没有首帧标记');
  // 2026-12-01：主动重启出来的子进程不算"崩过"，判据里多了 !RELAUNCHED_CHILD
  assert.match(main, /safeMode = crashedLastRun && !RELAUNCHED_CHILD && !fs\.existsSync\(SHOWN_FLAG\)/,
    '安全模式判据不对');
  // 首帧显示时才写标记，正常退出时删掉
  const ready = main.indexOf("mainWin.once('ready-to-show'");
  assert.ok(main.slice(ready, ready + 800).includes('writeFileSync(SHOWN_FLAG'), '首帧显示后没记标记');
  const quit = main.indexOf("app.on('before-quit'");
  assert.ok(main.slice(quit, quit + 800).includes('rmSync(SHOWN_FLAG'), '正常退出没清标记（下次会误进安全模式）');
  // 安全模式必须真的影响窗口透明度和硬件加速
  assert.match(main, /opaqueWindowsCache = sandboxDisabled \|\| miniOpaqueForced \|\| safeMode/, '安全模式没让浮窗变不透明');
});

test('所有窗口的渲染进程崩溃都要留痕（不只主窗口）', () => {
  const main = read('main.js');
  assert.match(main, /app\.on\('web-contents-created'/, '没有全局的 web-contents-created');
  const at = main.indexOf("app.on('web-contents-created'");
  const block = main.slice(at, at + 900);
  assert.ok(block.includes("wc.on('render-process-gone'"), '全局渲染进程崩溃没监听');
  assert.ok(block.includes("wc.on('did-fail-load'"), '全局加载失败没监听');
});

// ---------------------------------------------------------------------------
// launch-failed（用户 2026-11-30 第二份日志）：
//   [renderer] 渲染进程结束：launch-failed exitCode=18 (0x12)
//   [load] 主窗口 加载失败：ERR_FAILED (-2)
// 渲染进程**根本没被创建**，reload / 清缓存都没用；软件渲染下照样失败 → 根因是沙箱。
// ---------------------------------------------------------------------------
test('launch-failed 直接跳"关沙箱"，不浪费 reload 和清缓存', () => {
  const main = read('main.js');
  const at = main.indexOf("mainWin.webContents.on('render-process-gone'");
  assert.ok(at > 0, '找不到崩溃处理');
  const block = main.slice(at, at + 4000);
  assert.match(block, /reason === 'launch-failed'/, '没区分 launch-failed');
  // 必须排在 reload 之前：launch-failed 时 reload 是纯浪费
  const lf = block.indexOf("reason === 'launch-failed'");
  const reload = block.indexOf('webContents.reload()');
  assert.ok(lf > 0 && reload > lf, 'launch-failed 的判断没排在 reload 之前');
  assert.match(block, /writeSandboxFlag\('launch-failed'\)/, 'launch-failed 没写关沙箱标记');
  // 关沙箱这一级必须**立刻**重启（主进程随时会撞 CHECK 整体退出，setTimeout 来不及）
  const lfEnd = block.indexOf('\n      return;', lf);
  const lfBranch = block.slice(lf, lfEnd > 0 ? lfEnd : lf + 1400);
  assert.match(lfBranch, /relaunchApp\(\{ sandbox: true \}\)/, 'launch-failed 后没带 --no-sandbox 立刻重启');
  assert.ok(!/setTimeout\(/.test(lfBranch), 'launch-failed 分支里用了延迟重启，主进程可能等不到');
  // 走到底的降级链（清缓存 / 软渲染）仍要有裸重启兜底，否则崩了就一直黑
  assert.match(block, /relaunchApp\(\)/, '崩溃降级链没自动重启');
  // 沙箱已经关了还失败 → 要说人话（杀软/组策略），别再重启刷屏
  assert.match(block, /安全软件或系统策略在拦进程创建/, '沙箱已关仍失败时没给出下一步提示');
});

test('安全模式连沙箱一起关（只关 GPU 治不好 launch-failed）', () => {
  const main = read('main.js');
  const at = main.indexOf('let safeMode = false;');
  assert.ok(at > 0, '找不到 safeMode');
  const block = main.slice(at, at + 900);
  assert.match(block, /sandboxDisabled = true/, '安全模式没关沙箱');
  assert.match(block, /appendSwitch\('no-sandbox'\)/, '安全模式没加 --no-sandbox');
  assert.match(block, /appendSwitch\('disable-gpu-sandbox'\)/, '安全模式没加 --disable-gpu-sandbox');
  // 日志要能看出是安全模式，别让人以为用户自己加了参数
  assert.match(main, /safeMode \? '已禁用（安全模式）'/, '沙箱状态日志没标安全模式');
});

// 两轮进程共享假文件系统，验证恢复状态真的跨重启推进，而不是正则看见 if 就算过。
test('连续崩溃跨重启只能清一次缓存，下一轮必须推进到沙箱兜底', () => {
  const vm = require('node:vm');
  const main = read('main.js');
  const flags = new Set();
  const actions = [];
  const initAt = main.indexOf('let cacheCleared =');
  const initEnd = main.indexOf('let rendererCrashes = 0;', initAt) + 'let rendererCrashes = 0;'.length;
  const at = main.indexOf("mainWin.webContents.on('render-process-gone'");
  const end = main.indexOf('\n  });', at) + '\n  });'.length;
  for (let round = 0; round < 2; round++) {
    let handler;
    const ctx = {
      fs: { existsSync: (f) => flags.has(f), writeFileSync: (f) => flags.add(f) },
      path, process: { argv: [] }, USER_DATA_DIR: 'profile', CACHE_CLEARED_FLAG: path.join('profile', 'cache-cleared.flag'),
      appLog: () => {}, clearChromiumCache: () => actions.push('cache'),
      flushSettingsSync: () => {}, relaunchApp: (o) => actions.push(o && o.sandbox ? 'sandbox' : 'restart'),
      writeSandboxFlag: () => actions.push('sandbox'), sandboxDisabled: false, sandboxFlagWritten: false,
      // 跨进程台账：真实实现要写 recovery-state.json，这里只看降级链顺序，记进 actions 便于排查
      noteRecoveryState: (p) => actions.push('note:' + (p && p.stage)),
      gpuSoftwareMode: false, gpuFlagWritten: false, GPU_CRASH_FLAG: 'gpu-crash.flag',
      setTimeout: () => {},
      mainWin: { webContents: { on: (_event, fn) => { handler = fn; } } },
    };
    vm.createContext(ctx);
    vm.runInContext(main.slice(initAt, initEnd), ctx);
    vm.runInContext(main.slice(at, end), ctx);
    handler({}, { reason: 'crashed', exitCode: -2147483645 });
    handler({}, { reason: 'crashed', exitCode: -2147483645 });
    if (round === 0) assert.deepStrictEqual(actions, ['cache', 'note:cache']);
  }
  assert.deepStrictEqual(actions, ['cache', 'note:cache', 'sandbox', 'note:sandbox'],
    '模块级 cacheCleared 在每次重启归零，永久反复清缓存');
  assert.ok(flags.has(path.join('profile', 'cache-cleared.flag')), '没有持久化本次恢复已清缓存状态');
});

test('启动时已清缓存仍要保留 running.flag，下一次异常退出才可检测', () => {
  const main = read('main.js');
  const at = main.indexOf("appLog('[renderer] 上次异常退出，但缓存已经清过一次");
  const end = main.indexOf('\n  }', at);
  assert.ok(!main.slice(at, end).includes('rmSync(RUNNING_FLAG'), '继续运行时把 running.flag 删了，后续崩溃无法检测');
  const quit = main.slice(main.indexOf("app.on('before-quit'"));
  assert.ok(quit.includes('rmSync(CACHE_CLEARED_FLAG'), '正常退出不重置恢复阶段，下次独立故障无法清缓存');
});

test('诊断 ACL 不可阻塞首屏或在默认启动中递归改安装目录权限', () => {
  const main = read('main.js');
  const at = main.indexOf('function ensureAppContainerAcl()');
  const end = main.indexOf('\n}\n', at) + 3;
  const block = main.slice(at, end);
  assert.ok(!block.includes('execFileSync'), '启动最早期最多同步卡 60+16 秒，还没开始 lag 探针');
  assert.ok(!block.includes("'/grant'"), '尚无受影响机器 CHECK/ACL 证据，却在启动默认扩展整个目录权限');
});

test('可选 uiohook 加载失败和配置迁移期间写日志不得触发 TDZ 中止启动', () => {
  const vm = require('node:vm');
  const main = read('main.js');
  const declarations = [...main.matchAll(/^(?:const LOG_\w+|let (?:appLog|miniLog)\w*) = [^\n]+/gm)];
  const hookAt = main.indexOf("try { uiohook = require('uiohook-napi')");
  const beforeHook = declarations.filter((m) => m.index < hookAt).map((m) => m[0]).join('\n');
  const afterHook = declarations.filter((m) => m.index >= hookAt).map((m) => m[0]).join('\n');
  const extract = (name) => {
    const at = main.indexOf(`function ${name}(`);
    return main.slice(at, main.indexOf('\n}\n', at) + 3);
  };
  const fn = ['miniLog', 'appLog', 'migrateUserData'].map(extract).join('\n');
  const hookLine = main.slice(hookAt, main.indexOf('\n', hookAt));
  const copied = [];
  const ctx = {
    require: () => { throw new Error('optional binding unavailable'); },
    consoleLog: () => {}, setTimeout: () => 1, flushMiniLog: () => {}, flushAppLog: () => {},
    fs: {
      existsSync: (file) => !file.startsWith('new'),
      copyFileSync: (...args) => copied.push(args),
    },
    path, USER_DATA_KEEP: ['settings.json'],
  };
  vm.createContext(ctx);
  assert.doesNotThrow(() => vm.runInContext(
    `${beforeHook}\nlet uiohook = null;\n${fn}\n${hookLine}\nmigrateUserData('old', 'new');\n${afterHook}`, ctx),
  '函数提升不代表队列已初始化：catch 里写日志又抛错会让整个模块停止执行');
  assert.strictEqual(copied.length, 1);
  assert.strictEqual(vm.runInContext('miniLogQueue.length', ctx), 1);
  assert.strictEqual(vm.runInContext('appLogQueue.length', ctx), 1);
});

test('启动的缓存/沙箱重启失败必须继续初始化，不得留下占锁的无窗口进程', async () => {
  const vm = require('node:vm');
  const main = read('main.js');
  const at = main.indexOf('  if (crashedLastRun && !RELAUNCHED_CHILD) {');
  const end = main.indexOf('\n  // GPU 诊断', at);
  const calls = [];
  const ctx = {
    crashedLastRun: true, RELAUNCHED_CHILD: false, cacheCleared: false,
    fs: { writeFileSync: () => {} }, CACHE_CLEARED_FLAG: 'cache-cleared.flag',
    appLog: () => {}, clearChromiumCache: () => calls.push('cache'),
    relaunchApp: async () => false,
  };
  vm.createContext(ctx);
  vm.runInContext(`async function boot() {${main.slice(at, end)}\n return 'continue'; }`, ctx);
  assert.strictEqual(await ctx.boot(), 'continue', '缓存重启失败直接 return，软件没有窗口也不退出');
  assert.deepStrictEqual(calls, ['cache']);
});

test('GPU 信息字段缺失不是软件渲染铁证，双卡告警要使用渲染状态而非透明度', () => {
  const main = read('main.js');
  const vm = require('node:vm');
  const at = main.indexOf('function settleGpuInfo(');
  const block = main.slice(at, main.indexOf('\n}\n', at) + 3);
  const ctx = {
    gpuInfoSettled: false, gpuSoftwareRender: false,
    app: { getGPUFeatureStatus: () => ({ gpu_compositing: 'enabled' }) },
    shouldUseOpaqueWindows: () => false, appLog: () => {},
  };
  vm.createContext(ctx);
  vm.runInContext(block, ctx);
  ctx.settleGpuInfo({ gpuDevice: [] });
  assert.strictEqual(ctx.gpuSoftwareRender, false, 'basic 响应缺 auxAttributes 不能直接判软件渲染');
  ctx.settleGpuInfo({ auxAttributes: { glImplementationParts: '(gl=none,angle=none)' } });
  assert.strictEqual(ctx.gpuSoftwareRender, true);
  assert.ok(main.includes('laptop && activeCount === 0 && !gpuSoftwareRender'));
});

test('启动第一行必须写版本 + 构建时间（版本号会被忘记升，靠它分辨是哪次构建）', () => {
  const main = read('main.js');
  const ready = main.indexOf('app.whenReady().then(');
  assert.ok(ready > 0, '找不到 whenReady');
  const head = main.slice(ready, ready + 1600);
  assert.match(head, /\[app\] 版本 \$\{app\.getVersion\(\)\} \| 构建 \$\{buildStamp\(\)\}/, '没写版本行');
  // 必须排在其它日志之前（不然还是分不清）
  const verAt = head.indexOf('[app] 版本');
  const gpuAt = head.indexOf('[gpu-status]');
  if (gpuAt > 0) assert.ok(verAt < gpuAt, '版本行跑到 GPU 状态后面去了');
  // buildStamp 要能读 asar（打包后 app.getAppPath() 是文件，不是目录）
  assert.match(main, /function buildStamp\(\)/, '没有 buildStamp');
  assert.match(main, /isDirectory\(\) \? path\.join\(p, 'main\.js'\) : p/, 'buildStamp 没区分打包/源码');
});
