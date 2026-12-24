// 自动更新的"接线"检查（用户 2026-12-01）。
//
// 自动更新横跨四层：主进程逻辑 → IPC → preload → 渲染层 DOM。
// 这类功能最容易出的错**不是算法错**，而是某一层漏了：
//   主进程加了 IPC 但 preload 没暴露 → 渲染层调 api.xxx 是 undefined，点了没反应；
//   preload 暴露了但 map.html 没那个 id → 拿 null 去 addEventListener，直接 TypeError；
//   开了功能但打包时没带 updater.exe → 用户点了「下载并安装」，到最后一秒才报错。
// 这些都不会在纯逻辑单测里暴露，所以这里专门做静态接线检查。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const MAIN = read('main.js');
const PRELOAD = read('preload.js');
const HTML = read('renderer/map.html');
const RENDERER = read('renderer/map.js');
const PKG = JSON.parse(read('package.json'));

test('主进程：五个更新 IPC 都在 setupIpc 里注册', () => {
  for (const ch of ['update:check', 'update:download', 'update:apply', 'update:status', 'update:open-page']) {
    assert.ok(MAIN.includes(`ipcMain.handle('${ch}'`), `缺少 IPC: ${ch}`);
  }
});

test('preload：每个 IPC 都有对应桥接，且渲染层用的名字一致', () => {
  const map = {
    'update:check': 'checkUpdate',
    'update:download': 'downloadUpdate',
    'update:apply': 'applyUpdate',
    'update:status': 'getUpdateState',
    'update:open-page': 'openUpdatePage',
  };
  for (const [ch, fn] of Object.entries(map)) {
    assert.ok(new RegExp(`${fn}: *\\([^)]*\\) *=> *ipcRenderer\\.invoke\\('${ch}'`).test(PRELOAD),
      `preload 缺少 ${fn} -> ${ch}`);
    // 渲染层必须真的在用这个名字，否则桥接形同虚设
    assert.ok(RENDERER.includes(`api.${fn}(`), `渲染层没调用 api.${fn}`);
  }
  assert.ok(PRELOAD.includes("ipcRenderer.on('update:state'"), 'preload 缺少状态订阅');
  assert.ok(RENDERER.includes('api.onUpdateState('), '渲染层没订阅更新状态');
});

test('map.html：更新**一排**贴在设置页最下面（版本号 / 检查更新 / 打开发布页）', () => {
  const iBar = HTML.indexOf('class="settings-update-bar"');
  assert.ok(iBar > 0, '找不到更新条（.settings-update-bar）');
  const iGrid = HTML.indexOf('<div class="settings-grid">');
  const iFormEnd = HTML.indexOf('</form>', iGrid);
  const iHotkeys = HTML.indexOf('data-sec="hotkeys"');
  assert.ok(iBar > iGrid && iBar > iHotkeys, '更新条必须排在所有设置卡片之后');
  assert.ok(iBar < iFormEnd, '更新条必须还在设置表单里面，而且是最末尾那一条');

  // 一排：不再有「更新」小标题（有标题就成两行了）
  const bar = HTML.slice(iBar, HTML.indexOf('</div>', iBar));
  assert.ok(!/<h3/.test(bar), '更新条里不该再有小标题');
  for (const id of ['upd-current', 'upd-check', 'upd-page']) {
    assert.ok(bar.includes(`id="${id}"`), `更新条里缺少 #${id}`);
  }
  // 状态文字也在这排里（靠 flex 撑开，按钮才贴右端）
  assert.ok(bar.includes('id="upd-status"'), '状态行应留在这一排里');

  // 不能还套着卡片样式（那会重新变成一块方盒子）
  assert.ok(!HTML.includes('settings-update"'), '旧的 .settings-update 卡片样式还留着');
});

test('map.html：更新条的两个开关确实没了', () => {
  // 「启动时自动检查」「接收预发布」已从界面移除；配置项保留在 settings.json 里，主进程照读
  for (const gone of ['set-auto-update', 'set-auto-update-pre']) {
    assert.ok(!HTML.includes(`id="${gone}"`), `#${gone} 应该已经从设置页删掉`);
    assert.ok(!read('renderer/common/settings-live.js').includes(`#${gone}`), `#${gone} 还留在 LIVE_FIELDS 里`);
  }
});

test('主进程：设置默认值与"关掉就真不联网"', () => {
  assert.ok(/autoUpdateCheck: *true/.test(MAIN), '默认应该开着');
  assert.ok(/autoUpdatePrerelease: *false/.test(MAIN), '预发布默认关');
  // 后台定时检查必须看开关；手动点按钮才允许绕过
  assert.ok(/if \(!opts\.manual && settings\.autoUpdateCheck === false\) return updateState\(\);/.test(MAIN),
    '关掉开关后，后台检查必须直接返回、不发请求');
  assert.ok(/if \(settings\.autoUpdateCheck === false\) \{[\s\S]{0,220}?return;/.test(MAIN),
    'scheduleUpdateCheck 关掉时不该起定时器');
});

test('主进程：检查在首屏之后才排期（不抢启动时间）', () => {
  // 用相对位置判断，不用跨几百字符的正则：ready-to-show 块本身就有两百多行
  const iReady = MAIN.indexOf("mainWin.once('ready-to-show'");
  const iSched = MAIN.indexOf('scheduleUpdateCheck()');
  assert.ok(iReady > 0, '找不到主窗口 ready-to-show');
  assert.ok(iSched > iReady, 'scheduleUpdateCheck 必须在 ready-to-show 之后调用');
  // 且必须落在这个回调内部（下一个 mainWin.once 之前），不能跑到外面去
  const iNext = MAIN.indexOf('mainWin.once(', iReady + 10);
  assert.ok(iNext === -1 || iSched < iNext, 'scheduleUpdateCheck 跑出了 ready-to-show 回调');
  assert.ok(/setTimeout\(\(\) => \{\s*checkForUpdates\(\{ force: false \}\)/.test(MAIN),
    '检查应该延迟执行');
});

test('打包：更新器 exe 被带进安装包，且路径与 main.js 的查找一致', () => {
  const extra = (PKG.build && PKG.build.extraResources) || [];
  const hit = extra.find((e) => e && e.to === 'updater/aquamap-updater.exe');
  assert.ok(hit, 'package.json extraResources 里没有 aquamap-updater.exe');
  assert.strictEqual(hit.from, 'updater/out/aquamap-updater.exe');
  // main.js 按 process.resourcesPath/updater/aquamap-updater.exe 找，两处必须对上
  assert.ok(MAIN.includes("path.join(process.resourcesPath, 'updater', 'aquamap-updater.exe')"),
    'main.js 查找路径与 extraResources 的 to 不一致');
});

test('打包：目录版供自动更新，NSIS 安装程序供下载，旧 portable 配置已移除', () => {
  const targets = (PKG.build.win.target || []).map((t) => t.target);
  assert.deepStrictEqual(targets, ['dir'], '应该只打 dir，自动更新依赖目录结构');
  assert.ok(!PKG.build.portable, 'build.portable 配置不该还留着');
  assert.strictEqual(PKG.scripts['dist'], 'electron-builder --win dir --publish never');
  assert.ok(typeof PKG.scripts['dist:zip'] === 'string', '缺少 dist:zip 脚本');
  assert.ok(typeof PKG.scripts['dist:nsis'] === 'string', '缺少 dist:nsis 脚本');
  assert.ok(PKG.build.nsis && PKG.build.nsis.oneClick === false, '缺一次性安装程序配置');
  assert.match(PKG.build.nsis.artifactName, /Setup-win-x64/, '安装程序文件名没有与目录版区分');
  assert.ok(!PKG.scripts['dist:portable'], 'dist:portable 脚本可以留着做兼容，但不能是主要发布路径');
});

test('CI：先编更新器、再打 app、最后出 zip 与 SHA256', () => {
  const CI = read('.github/workflows/build.yml');
  assert.ok(CI.includes('dotnet publish updater/updater.csproj'), 'CI 没编更新器');
  const iUpd = CI.indexOf('dotnet publish updater/updater.csproj');
  const iApp = CI.indexOf('npm run dist');
  assert.ok(iUpd > 0 && iApp > iUpd, '更新器必须在 electron-builder 之前编好');
  assert.ok(CI.includes('node tools/make-release-zip.js'), 'CI 没出 zip');
  assert.ok(CI.includes('npm run dist:nsis'), 'CI 没构建 NSIS 安装程序');
  assert.ok(CI.includes('Setup-win-x64.exe" release/'), 'CI 没把安装程序复制进发布资产');
  assert.ok(CI.includes('sha256sum *.zip *.exe > SHA256SUMS.txt'), 'CI 没生成两个产物的 SHA256SUMS.txt');
  // SHA256 必须进 Release 正文 —— 自动更新的完整性校验靠它
  assert.ok(/SHA=\$\(sha256sum/.test(CI), 'Release 正文里没有写 SHA256');
  assert.ok(CI.includes('AQUAMAP_UPDATE_REPO'), 'CI 没给更新源传仓库名');
  assert.ok(!/dist\/\*\.exe/.test(CI), 'CI 里不该还在找 dist/*.exe（已经不发 exe 了）');
});

test('渲染层：安装前必须问一次（不能悄悄重启把用户正在看的图打断）', () => {
  assert.ok(/confirm\('现在重启并安装更新/.test(RENDERER), '点安装前应该 confirm');
});

test('渲染层：不可联网时不撒谎——关掉开关的提示要说明"手动查会联网"', () => {
  assert.ok(RENDERER.includes('手动查一次（会联网）') || RENDERER.includes('手动「检查更新」'),
    '关掉自动检查后的提示应说明手动检查仍会联网');
});

// 2026-12-01 上传到用户自己的仓库时补的守卫。
//
// 背景：这个项目是在 NepPure/tarkov-offline-map 上二次开发的，全仓库到处都有
// 指向原作者仓库的链接。其中**只有更新源必须是用户自己的**——指错了程序就会去问
// 别人的仓库有没有新版本，用户发了 Release 也不会有人收到更新，而且不报错，
// 静默失效。所以单独钉死这一处，顺便校验 README / package.json 这些"用户会点"的
// 链接没有漏改。
test('更新源指向用户自己的仓库（Watermiao1/Aquamap），不是上游', () => {
  const SRC = read('src/update-check.js');
  const m = /const DEFAULT_REPO = '([^']+)';/.exec(SRC);
  assert.ok(m, '找不到 DEFAULT_REPO 常量');
  assert.strictEqual(m[1], 'Watermiao1/Aquamap',
    '更新源必须指向用户自己的仓库；指到上游等于永远收不到自己发的更新');

  // 上游仓库只能作为「原项目地址/署名」出现，不能出现在任何功能性链接里
  assert.ok(!/DEFAULT_REPO = 'NepPure/.test(SRC), 'DEFAULT_REPO 又被改回上游了');
});

test('功能性链接指向用户自己的仓库（README / package.json / 关于页）', () => {
  const README = read('README.md');
  assert.ok(README.includes('github.com/liusu514/aquamap-ocr-room/actions/workflows/build.yml'),
    'Fork README 的 CI 徽章应指向本 Fork 的构建状态');
  assert.ok(README.includes('github.com/liusu514/aquamap-ocr-room/releases'),
    'Fork README 的下载链接应指向本 Fork 的 Releases');
  assert.ok(!/NepPure\/tarkov-offline-map\/releases\/latest/.test(README),
    'README 不该再让用户去上游下载（那边没有你的版本）');

  assert.strictEqual(PKG.repository.url, 'git+https://github.com/Watermiao1/Aquamap.git');
  assert.strictEqual(PKG.homepage, 'https://github.com/Watermiao1/Aquamap');
  assert.strictEqual(PKG.bugs.url, 'https://github.com/Watermiao1/Aquamap/issues');

  // 关于页两行都要有：本项目（自己的）+ 原项目（署名，不能删）
  assert.ok(HTML.includes('id="about-myrepo" href="https://github.com/Watermiao1/Aquamap"'),
    '关于页缺少「本项目地址」');
  assert.ok(HTML.includes('id="about-repo" href="https://github.com/NepPure/tarkov-offline-map"'),
    '关于页的「原项目地址」被删了（二次开发要保留署名）');
});

test('LICENSE 的版权行保持上游署名（不能改成自己的名字）', () => {
  const LICENSE = read('LICENSE');
  assert.ok(/Copyright \(c\) 20\d\d NepPure/.test(LICENSE),
    'MIT 协议要求保留原始版权声明，二次开发不能把它换成自己的名字');
});
