'use strict';

/**
 * 品牌名与"关于"页面（v2.0 用户明确要求的界面改动，用静态检查钉住，避免以后回退）：
 *   1) 标题去掉"离线" -> 塔科夫地图（之前误写成"塔可夫"，全库统一改回正确写法）；
 *      2026-11-11 起对外名再加后缀 -> 「淼图-Aqua Map」（用户指定，appId/文件夹不动）
 *   2) 左上角不再挂"纯本地"徽标（v2.0 起有可选的房间联机，"纯本地"不再准确）
 *   3) 新增"关于"弹窗：版本号 + GitHub 地址 + 功能简介
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf-8');

/** 用户可见的文本文件里一个"塔可夫"都不能再留（游戏叫「逃离塔科夫」） */
const TEXT_FILES = [
  'renderer/map.html', 'renderer/map.js', 'renderer/map.css', 'renderer/minimap.js',
  'main.js', 'preload.js', 'package.json', 'README.md',
  'server/README.md', 'server/package.json', 'server/docker-compose.yml', 'server/server.js',
  '.github/workflows/build.yml',
];

test('品牌名：一律写「塔科夫」，不再出现误写的「塔可夫」', () => {
  for (const f of TEXT_FILES) {
    assert.ok(!read(f).includes('塔可夫'), `${f} 里还有误写的「塔可夫」`);
  }
  const pkg = JSON.parse(read('package.json'));
  assert.strictEqual(pkg.productName, '淼图-Aqua Map');
  // 2026-12-01 起只发目录版 zip，产物名挂在 build.win.artifactName 上（portable 配置已删）。
  // 注意它**不再**以品牌名开头：zip 文件名要过命令行、下载器、CI 的 shell，
  // ASCII 名（tarkov-offline-map-<ver>-win-x64.zip）比中文名可靠得多；
  // 用户看到的中文名由窗口标题/关于页/Release 标题负责。这里只钉"不再叫离线"。
  const artifact = (pkg.build.win && pkg.build.win.artifactName) || '';
  assert.ok(/^tarkov-offline-map-/.test(artifact), `产物名格式异常：${artifact}`);
  assert.ok(!artifact.includes('离线'), '产物名不该带「离线」');
});

test('品牌名：标题里不再有"离线"，左上角不再有"纯本地"徽标', () => {
  const html = read('renderer/map.html');
  assert.ok(html.includes('<title>淼图-Aqua Map</title>'), '窗口标题应为「淼图-Aqua Map」');
  assert.ok(html.includes('<h1>淼图-Aqua Map</h1>'), '左上角标题应为「淼图-Aqua Map」');
  assert.ok(!html.includes('塔科夫离线地图'), 'map.html 里不该再有旧名字');
  assert.ok(!html.includes('纯本地'), '左上角「纯本地」徽标应已移除');

  const main = read('main.js');
  assert.ok(main.includes("const APP_TITLE = '淼图-Aqua Map';"), '窗口标题常量应改名为「淼图-Aqua Map」');
  assert.ok(!main.includes('塔科夫离线地图'), 'main.js 里不该再有旧名字');

  const pkg = JSON.parse(read('package.json'));
  assert.strictEqual(pkg.productName, '淼图-Aqua Map');
  assert.strictEqual(pkg.build.productName, '淼图-Aqua Map');
  assert.ok(!((pkg.build.win && pkg.build.win.artifactName) || '').includes('离线'), '产物名不再带「离线」');
  assert.ok(!pkg.description.includes('纯本地'), '包描述里不该再写「纯本地」');

  const yml = read('.github/workflows/build.yml');
  assert.ok(!yml.includes('塔科夫离线地图'), 'Release 标题不该再有旧名字');
  assert.ok(yml.includes('淼图-Aqua Map'), 'Release 标题应使用「淼图-Aqua Map」');
});

test('关于弹窗：版本号 / 本项目地址 / 原项目地址 / 功能简介齐全，入口也都接好了', () => {
  const html = read('renderer/map.html');
  for (const id of ['about-dialog', 'about-ver', 'about-repo', 'about-myrepo', 'btn-about', 'settings-about']) {
    assert.ok(html.includes(`id="${id}"`), `缺少 #${id}`);
  }
  // 「本项目地址」= 用户自己的发布仓库（自动更新的来源，也是下载页）。
  assert.match(
    html,
    /id="about-myrepo" href="https:\/\/github\.com\/haipengw18\/Aquamap"/,
    '关于页要给出本项目（自己的发布仓库）地址',
  );
  // 「原项目地址」= 上游 NepPure/tarkov-offline-map，属于署名，不能跟着改。
  assert.match(
    html,
    /id="about-repo" href="https:\/\/github\.com\/NepPure\/tarkov-offline-map"/,
    '关于页必须保留原项目地址（二次开发的署名）',
  );
  assert.ok(html.includes('原项目地址'), '关于页的链接标签应是「原项目地址」（不是「开源地址」）');
  assert.ok(!html.includes('开源地址'), '「开源地址」这个说法已经改成「原项目地址」');
  assert.ok(/二次开发得到/.test(html), '关于页的简介应写明是在 tarkov-offline-map 上二次开发');
  assert.ok(html.includes('1048014387'), '关于页要给出 QQ 群号');
  assert.ok(/最新的版本/.test(html) && /交流/.test(html), '关于页要说明 QQ 群是干什么的（最新版本 / 交流）');
  for (const kw of ['日志识图', '截图定位', '悬浮小地图', '标记与图例', '任务清单', '手动标注', '房间联机']) {
    assert.ok(html.includes(kw), `关于页缺少功能说明：${kw}`);
  }

  const js = read('renderer/map.js');
  assert.match(js, /function openAbout\(\)/, 'map.js 里应有 openAbout()');
  assert.ok(js.includes("$('#btn-about').addEventListener('click', openAbout)"), '顶栏「关于」按钮要接上');
  assert.ok(js.includes("$('#about-dialog').showModal()"), 'openAbout 要打开关于弹窗');
  assert.ok(js.includes("$('#settings-about')"), '设置弹窗里也要有「关于」入口');
  assert.ok(js.includes('api.openExternal'), '原项目地址应交给系统浏览器打开（渲染层不跳转）');
  assert.ok(js.includes('st.appVersion'), '版本号从主进程状态里取，不写死');

  const main = read('main.js');
  assert.ok(main.includes('state.appVersion = app.getVersion();'), '主进程应下发自己的版本号');
});

// 赞助入口（用户 2026-12-01）。三处必须一致：GitHub 的 FUNDING.yml、README、关于弹窗。
// 少一处不算错，但"程序里没有、README 里有"这种不一致最坑：用户从哪进的门不一样。
const IFDIAN_URL = 'https://ifdian.net/a/Water_miao';

test('爱发电入口：FUNDING.yml / README / 关于弹窗三处都有，且指向同一个主页', () => {
  const funding = read('.github/FUNDING.yml');
  // GitHub 官方平台列表里没有爱发电，只能走 custom；带 : 的 custom 链接必须加引号
  assert.ok(/^custom:\s*\["https:\/\/ifdian\.net\/a\/Water_miao"\]\s*$/m.test(funding),
    'FUNDING.yml 的 custom 没写对（带冒号的 URL 必须加引号）');
  assert.ok(!/^github:/m.test(funding), 'FUNDING.yml 不该指向原作者的 GitHub 账号');

  const readme = read('README.md');
  assert.ok(readme.includes(IFDIAN_URL), 'README 里没有爱发电链接');
  assert.ok(/爱发电/.test(readme), 'README 里要写明这是爱发电');

  const html = read('renderer/map.html');
  assert.ok(html.includes(IFDIAN_URL), '关于弹窗里没有爱发电链接');
  assert.ok(html.includes('赞助'), '关于弹窗要有一行「赞助」');

  // 关于页的外链统一交给系统浏览器打开，渲染层不跳转 —— 这条必须覆盖到爱发电链接
  const js = read('renderer/map.js');
  assert.ok(/#about-dialog a\[href\^="http"\]/.test(js),
    '关于页外链的统一处理器不见了，爱发电链接会变成页内跳转');
});

test('爱发电链接里不能出现用户自己的隐私信息（只放主页地址）', () => {
  for (const f of ['.github/FUNDING.yml', 'README.md', 'renderer/map.html']) {
    const t = read(f);
    // 注意要带 https:// 前缀一起匹配：只抓 ifdian.net/... 会漏掉前面的协议，
    // 反而看不出"链接被换成了别的主页"这种改动。
    const hits = t.match(/https?:\/\/ifdian\.net\/[^\s"')\]]+/g) || [];
    for (const h of hits) {
      assert.strictEqual(h, IFDIAN_URL, `${f} 里的爱发电链接应统一为 ${IFDIAN_URL}，实际 ${h}`);
    }
  }
});
