'use strict';

/**
 * 三狗追踪提醒（用户 2026-11-22）：
 * 玩家在 PVE（线上或本地）开始匹配四张图之一时，若 eftarkov 追踪网站**最近 3 条**上报里有这张图，
 * 就响一声温和的提示音 + 弹窗列出最新 7 条上报。**PVP / PVPS 不做**。
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf-8');
const {
  GOON_MAPS, GOON_MAP_KEYS, parseReports, parseAgoMinutes, pickGoonAlert, fetchGoonReports,
} = require('../src/goon-tracker');

const ROW = (map, env, who, ago) => `<div class="goon-report-row"><strong>${map}</strong><span>${env}</span><span>${who}</span><time>${ago}</time><div class="goon-report-actions"></div></div>`;
const PAGE = (rows) => `<html><body><div class="goon-report-list">${rows.join('')}</div></body></html>`;

test('四张图的中文名和 mapKey 对得上', () => {
  assert.deepStrictEqual(Object.keys(GOON_MAPS).sort(), ['森林', '灯塔', '海岸线', '海关'].sort());
  assert.deepStrictEqual(GOON_MAP_KEYS.sort(), ['customs', 'lighthouse', 'shoreline', 'woods'].sort());
});

test('解析上报行：地图/环境/上报人/相对时间', () => {
  const rows = parseReports(PAGE([
    ROW('灯塔', '本地', 'PassByξ', '1 分钟前'),
    ROW('海岸线', '本地', '彦辰', '2 分钟前'),
  ]), { label: '本地' });
  assert.strictEqual(rows.length, 2);
  assert.deepStrictEqual(rows[0], {
    map: '灯塔', mapKey: 'lighthouse', env: '本地', reporter: 'PassByξ',
    agoText: '1 分钟前', minutes: 1, scope: '本地',
  });
});

test('相对时间换算成分钟', () => {
  assert.strictEqual(parseAgoMinutes('刚刚'), 0);
  assert.strictEqual(parseAgoMinutes('2 分钟前'), 2);
  assert.strictEqual(parseAgoMinutes('3 小时前'), 180);
  assert.strictEqual(parseAgoMinutes('1 天前'), 1440);
  assert.strictEqual(parseAgoMinutes('胡说八道'), null);
});

test('判定：本图 60 分钟内有报告才提示（本地/线上都算）', () => {
  const reports = [
    ...parseReports(PAGE([ROW('海关', '线上', 'a', '30 分钟前'), ROW('海关', '线上', 'b', '40 分钟前')]), { label: '线上' }),
    ...parseReports(PAGE([ROW('海关', '本地', 'c', '1 分钟前'), ROW('海岸线', '本地', 'd', '2 分钟前'), ROW('灯塔', '本地', 'e', '3 分钟前')]), { label: '本地' }),
    ...parseReports(PAGE([ROW('海关', '本地', 'f', '5 分钟前'), ROW('森林', '本地', 'g', '6 分钟前'), ROW('海关', '本地', 'h', '7 分钟前'), ROW('海关', '本地', 'i', '8 分钟前')]), { label: '本地' }),
  ];
  const hit = pickGoonAlert(reports, 'customs');
  assert.strictEqual(hit.hit, true);
  // 2026-11-26：口径改成「本图 + 60 分钟」，不再只看最近 3 条
  assert.strictEqual(hit.localCount, 4, '60 分钟内海关的本地报告全算（1/5/7/8 分钟前）');
  assert.strictEqual(hit.onlineCount, 2, '线上 30/40 分钟前那两条都算');
  assert.strictEqual(hit.reason, 'both');
  assert.strictEqual(hit.list.length, 7, '弹窗要列最新 7 条');
  assert.strictEqual(hit.list[0].minutes, 1, '列表要按时间从新到旧');

  // 森林 6 分钟前也在 60 分钟窗口内 -> 命中（旧逻辑按"最近3条"会漏掉）
  assert.strictEqual(pickGoonAlert(reports, 'woods').hit, true, '森林 6 分钟前应在 60 分钟窗口内');

  // 超过 60 分钟就不算
  const stale = parseReports(PAGE([
    ROW('海关', '线上', 'x', '70 分钟前'),
    ROW('海关', '线上', 'y', '3 小时前'),
  ]), { label: '线上' });
  assert.strictEqual(pickGoonAlert(stale, 'customs').hit, false, '超过 60 分钟不该算');
  assert.strictEqual(pickGoonAlert(stale, 'customs').onlineCount, 0);

  // 边界：正好 60 分钟算命中
  const edge = parseReports(PAGE([ROW('海关', '线上', 'z', '60 分钟前')]), { label: '线上' });
  assert.strictEqual(pickGoonAlert(edge, 'customs').hit, true, '60 分钟整应该算');
});

test('只有线上命中时 reason 是 online（文案要说清依据）', () => {
  const reports = parseReports(PAGE([
    ROW('海关', '线上', 'x', '60 分钟前'),
    ROW('森林', '本地', 'y', '1 分钟前'),
    ROW('灯塔', '本地', 'z', '2 分钟前'),
    ROW('海岸线', '本地', 'w', '3 分钟前'),
  ]), { label: '线上' });
  const a = pickGoonAlert(reports, 'customs');
  assert.strictEqual(a.hit, true);
  assert.strictEqual(a.reason, 'online');
  assert.strictEqual(a.localCount, 0);
  assert.strictEqual(a.onlineCount, 1);
});

test('左右两栏：本地和线上各自最多 7 条，互不挤占', () => {
  const mk = (n, scope) => parseReports(PAGE(Array.from({ length: n }, (_, i) => ROW('海关', scope, 'u' + i, (i + 1) + ' 分钟前'))), { label: scope });
  const reports = [...mk(9, '本地'), ...mk(9, '线上')];
  const a = pickGoonAlert(reports, 'customs');
  assert.strictEqual(a.localList.length, 7, '左栏不是 7 条');
  assert.strictEqual(a.onlineList.length, 7, '右栏不是 7 条');
  assert.ok(a.localList.every((r) => r.scope === '本地'), '左栏混进线上');
  assert.ok(a.onlineList.every((r) => r.scope === '线上'), '右栏混进本地');
});

test('抓取：两页合并，一页挂了不影响另一页；全挂才抛', async () => {
  const okBody = PAGE([ROW('海关', '线上', 'x', '5 分钟前')]);
  const fake = (url) => Promise.resolve({
    ok: !url.includes('pve_local'),
    status: url.includes('pve_local') ? 500 : 200,
    text: async () => okBody,
  });
  const reports = await fetchGoonReports({ fetchImpl: fake });
  assert.strictEqual(reports.length, 1, '能用的那一页要保住');
  await assert.rejects(() => fetchGoonReports({
    fetchImpl: () => Promise.resolve({ ok: false, status: 503, text: async () => '' }),
  }), /HTTP/);
});

test('主进程：只在 PVE 提醒，一局一次，局末复位', () => {
  const main = read('main.js');
  assert.match(main, /goonAlert: true/, '默认配置没有 goonAlert');
  const at = main.indexOf('function maybeGoonAlert(');
  assert.ok(at > 0, '没有 maybeGoonAlert');
  const block = main.slice(at, at + 900);
  assert.match(block, /state\.gameMode !== 'pve'/, '没拦 PVP/PVPS');
  assert.match(block, /GOON_MAP_KEYS\.includes\(mapKey\)/, '没限定四张图');
  assert.match(block, /goonAlertedRaid \|\| goonBusy/, '一局会重复提醒');
  assert.match(main, /goonAlertedRaid = false;   \/\/ 下一局可以再提醒一次/, '局末没复位');
  // 只在进图（scene-preset，地图确定）时判；匹配阶段不拿"当前显示的图"瞎猜
  // （2026-11-22 实测猜错：显示海岸线、实际进的是灯塔）
  assert.match(main, /maybeGoonAlert\(detail\.key, detail\.name, ev\.ts\);/, '进图时没判或没带事件时间');
  // 连续开同一张图不重复弹（用户 2026-11-22）
  assert.match(main, /if \(goonLastMapKey === mapKey\) \{/, '连续打同一张图会重复弹');
  assert.match(main, /if \(goonLastMapKey && goonLastMapKey !== mapKey\) goonLastMapKey = null;/, '换图后没重新允许提醒');
  assert.ok(!/if \(cur\) maybeGoonAlert/.test(main), '匹配阶段还在用当前图瞎猜');
  assert.match(main, /Date\.now\(\) - ts > 10 \* 60 \* 1000/, '回放的历史进图行没有守卫');
  assert.match(main, /goonAlertedRaid = false;\s*\n  }/, '匹配开始没复位提醒额度');
});

test('界面：温和提示音 + 弹窗列 7 条 + 不再提示能关掉功能', () => {
  const js = read('renderer/map.js');
  const html = read('renderer/map.html');
  assert.match(js, /goon: \{ notes: \[523, 659\]/, '没有三狗提示音');
  assert.match(js, /function showGoonAlert\(a\)/, '没有弹窗函数');
  // 必须挂在 applyMainState（状态推送的唯一入口）上，放进 applyPatchToViews 就只有改设置时才会走到
  const st = js.slice(js.indexOf('async function applyMainState'), js.indexOf('async function applyMainState') + 4000);
  assert.match(st, /s\.goonAlert && s\.goonAlert\.at/, '状态推送里没处理 goonAlert（弹窗永远不会出现）');
  assert.match(js, /beep\('goon'\)/, '弹窗没响');
  assert.match(html, /三狗可能在此处/, '标题文案不对');
  assert.match(js, /api\.setConfig\(\{ goonAlert: false \}\)/, '「不再提示」没关掉功能');
  // 上报人名字对判断三狗没用，用户 2026-11-22 要求去掉
  assert.ok(!/ga-who/.test(js), '还在显示上报人');
  assert.match(js, /goon-alert-cols/, '不是左右两栏布局');
  assert.match(js, /a\.localList \|\| \[\]/, '左栏没取本地列表');
  assert.match(js, /a\.onlineList \|\| \[\]/, '右栏没取线上列表');
  assert.match(html, /id="goon-alert"/, '没有弹窗节点');
  assert.match(html, /id="goon-alert-never">不再提示/, '没有「不再提示」');
  assert.match(html, /id="goon-alert-ok" class="primary">确认/, '没有「确认」');
  assert.match(html, /id="set-goon-alert"/, '设置页没有开关');
});

test('主界面「三狗报告」按钮：在小地图雷达左边，点开只查看不提示', () => {
  const html = read('renderer/map.html');
  const iGoon = html.indexOf('id="btn-goon"');
  const iMini = html.indexOf('id="btn-mini"');
  assert.ok(iGoon > 0, '没有「三狗报告」按钮');
  assert.ok(iMini > 0, '找不到「小地图雷达」按钮');
  assert.ok(iGoon < iMini, '「三狗报告」不在小地图雷达左边');
  assert.match(html.slice(iGoon, iGoon + 200), />三狗报告</, '按钮文字不对');
  assert.match(html, /id="goon-alert-refresh"/, '弹窗里没有「刷新」按钮');

  const js = read('renderer/map.js');
  assert.match(js, /async function openGoonReport\(\)/, '没有手动查看的入口');
  assert.match(js, /await api\.goonReports\(\)/, '没走强制拉取的接口');
  assert.match(js, /\$\('#btn-goon'\)\?\.addEventListener\('click'/, '按钮没接线');
  assert.match(js, /\$\('#goon-alert-refresh'\)\?\.addEventListener\('click'/, '刷新按钮没接线');
  // 手动模式：不响、藏「不再提示」、显示「刷新」、确认变「关闭」
  assert.match(js, /const manual = !!a\.manual;/, '没识别手动模式');
  assert.match(js, /if \(never\) never\.hidden = manual;/, '手动模式还显示「不再提示」');
  assert.match(js, /if \(refresh\) refresh\.hidden = !manual;/, '手动模式没显示「刷新」');
  assert.match(js, /if \(ok\) ok\.textContent = manual \? '关闭' : '确认';/, '按钮文案没切');
  assert.match(js, /if \(!manual && \(!state\.cfg \|\| state\.cfg\.sound !== false\)\) beep\('goon'\);/, '手动查看也响了');
});

test('手动拉取的 IPC 走强制刷新，并带上当前地图做命中判断', () => {
  const main = read('main.js');
  const at = main.indexOf("ipcMain.handle('goon:reports'");
  assert.ok(at > 0, '没有 goon:reports');
  const block = main.slice(at, at + 500);
  assert.match(block, /refreshGoon\(true\)/, '没强制刷新（会拿到 5 分钟前的缓存）');
  assert.match(block, /pickGoonAlert\(c\.reports, mapKey\)/, '没按当前地图算命中');
  const preload = read('preload.js');
  assert.match(preload, /goonReports: \(\) => ipcRenderer\.invoke\('goon:reports'\)/, 'preload 没暴露');
});

test('三狗提醒是一次性事件：广播后立刻从持久 state 摘掉（否则新开大地图会重弹）', () => {
  const main = read('main.js');
  const at = main.indexOf('function maybeGoonAlert(');
  const block = main.slice(at, at + 1600);
  assert.match(block, /broadcast\(\{ goonAlert:/, '没广播提醒');
  assert.match(block, /delete state\.goonAlert;/, '广播后没从 state 摘掉 —— 新窗口会收到旧 at 重弹一次');
  // 摘掉必须紧跟在广播后面（same then 分支），别放到别的时机
  const iBc = block.indexOf('broadcast({ goonAlert:');
  const iDel = block.indexOf('delete state.goonAlert;');
  assert.ok(iBc >= 0 && iDel > iBc, '摘除不在广播之后');
});

test('邪教徒据点：战士数从 escort 派生，不编坐标；夜间据点带限定夜间标记', async () => {
  const { resolveBossSpawns } = await import('../renderer/common/map-view.js');
  const detail = {
    bosses: [{
      boss: { id: 'sectantPriest', name: '邪教徒祭司', normalizedName: 'cultist-priest' },
      spawnChance: 0.5,
      spawnLocations: [
        { spawnKey: 'ZoneDen', name: 'Den', chance: 1 },
        { spawnKey: 'ZoneNight', name: '夜间仪式圈', chance: 1, nightOnly: true },
      ],
      escorts: [{ boss: { id: 'sectantWarrior', normalizedName: 'cultist-warrior' }, amount: [{ count: 4, chance: 1 }] }],
    }],
    spawns: [
      { zoneName: 'ZoneDen', position: { x: 10, y: 0, z: 20 }, categories: ['player'] },
      { zoneName: 'ZoneNight', position: { x: 30, y: 0, z: 40 }, categories: ['player'] },
    ],
  };
  const out = resolveBossSpawns(detail);
  assert.strictEqual(out.length, 2);
  assert.ok(out.every((x) => x.cultistWarriors === 4), '战士数要从 escort.amount 派生（祭司+N战士）');
  assert.strictEqual(out[0].nightOnly, false, '普通据点不该标夜间');
  assert.strictEqual(out[1].nightOnly, true, '夜间据点要标限定夜间');
  assert.ok(out[0].pos && out[1].pos, '坐标必须来自 spawns，不能是编的');
});

test('设置页三狗开关：打开设置时回填当前值，「不再提示」同步勾选框（用户 2026-11-25）', () => {
  const js = read('renderer/map.js');
  // 回填：openSettings 里必须把 goonAlert 写回勾选框，否则永远显示未勾选 = "开关无效"
  assert.match(js, /set-goon-alert'\)\.checked = c\.goonAlert !== false/,
    '设置页没回填三狗开关（打开时永远未勾选，看着像无效）');
  // 「不再提示」要同步勾选框
  assert.match(js, /goon-alert-never'\)\?\.addEventListener[\s\S]{0,300}?set-goon-alert'\)\.checked = false/,
    '「不再提示」没同步设置页勾选框');
  // 字段表里有这个开关（点击才能保存）
  const live = read('renderer/common/settings-live.js');
  assert.match(live, /set-goon-alert', path: 'goonAlert'/, '字段表没绑定三狗开关');
});
