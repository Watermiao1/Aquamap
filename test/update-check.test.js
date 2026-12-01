// 自动更新的"判断"部分（用户 2026-12-01：用 GitHub 做自动更新）。
//
// 这里只测纯函数：版本比较、资产挑选、SHA256 提取、Release 归一化。
// 不测网络 —— 网络失败本来就被设计成"什么都不影响"，用真请求测只会引入不稳定。
//
// 为什么版本比较值得单测：本项目真实出现过 `2.6.6测试版` 这种 tag，
// 以及 `2.6.10` 与 `2.6.9` 这种"字符串比会反"的情况。这两类错都会直接影响
// "要不要提示用户升级" —— 判反了就是无限提示升级 / 永远不提示。
const test = require('node:test');
const assert = require('node:assert');

const uc = require('../src/update-check.js');

test('parseVersion：容忍 v 前缀、缺位补 0、中文"测试版"后缀', () => {
  assert.deepStrictEqual(
    (({ major, minor, patch, isPre }) => ({ major, minor, patch, isPre }))(uc.parseVersion('2.6.7')),
    { major: 2, minor: 6, patch: 7, isPre: false },
  );
  const v = uc.parseVersion('v2.6.7');
  assert.strictEqual(v.major, 2);
  assert.strictEqual(v.isPre, false);
  const short = uc.parseVersion('2.6');
  assert.strictEqual(short.patch, 0);
  // 中文后缀必须当成预发布：否则 "2.6.6测试版" 会被认为与 2.6.6 同级甚至更高
  const cn = uc.parseVersion('2.6.6测试版');
  assert.strictEqual(cn.patch, 6);
  assert.strictEqual(cn.isPre, true, '中文后缀要识别为预发布');
  assert.strictEqual(uc.parseVersion(''), null);
  assert.strictEqual(uc.parseVersion(null), null);
});

test('compareVersions：逐段按数字比，2.6.10 > 2.6.9', () => {
  assert.ok(uc.compareVersions('2.6.10', '2.6.9') > 0, '字符串直接比会得到相反的结论');
  assert.ok(uc.compareVersions('2.6.9', '2.6.10') < 0);
  assert.ok(uc.compareVersions('2.6.7', '2.6.7') === 0);
  assert.ok(uc.compareVersions('v2.7.0', '2.6.9') > 0);
  assert.ok(uc.compareVersions('3.0.0', '2.99.99') > 0);
});

test('compareVersions：预发布低于同号正式版', () => {
  assert.ok(uc.compareVersions('2.6.6-beta', '2.6.6') < 0);
  assert.ok(uc.compareVersions('2.6.6', '2.6.6-beta') > 0);
  // 中文"测试版"同理 —— 这正是本项目发版时的真实写法
  assert.ok(uc.compareVersions('2.6.6测试版', '2.6.6') < 0, '中文测试版不能高于正式版');
  assert.ok(uc.compareVersions('2.6.7测试版', '2.6.6') > 0, '但主版本更高就该算更新');
});

test('compareVersions：预发布之间按段比（数字段按数字）', () => {
  assert.ok(uc.compareVersions('2.6.6-beta.2', '2.6.6-beta.1') > 0);
  assert.ok(uc.compareVersions('2.6.6-beta.10', '2.6.6-beta.9') > 0);
  assert.ok(uc.compareVersions('2.6.6-beta', '2.6.6-beta.1') < 0, '段少的一方更低');
  // semver：数字标识优先级低于字母标识
  assert.ok(uc.compareVersions('1.0.0-1', '1.0.0-alpha') < 0);
});

test('compareVersions：解析失败时按"更旧"处理，不抛异常', () => {
  assert.strictEqual(uc.compareVersions('', ''), 0);
  assert.ok(uc.compareVersions('abc', '1.0.0') < 0);
  assert.ok(uc.compareVersions('1.0.0', 'abc') > 0);
});

test('pickWindowsAsset：优先 win-x64 的 zip', () => {
  const assets = [
    { name: 'SHA256SUMS.txt' },
    { name: 'latest.yml' },
    { name: 'tarkov-offline-map-2.6.7-win-x64.zip' },
    { name: 'src.zip' },
  ];
  const pick = uc.pickWindowsAsset(assets);
  assert.strictEqual(pick.name, 'tarkov-offline-map-2.6.7-win-x64.zip');
});

test('pickWindowsAsset：排除服务端/源码包，非 zip 一律不选', () => {
  const pick = uc.pickWindowsAsset([
    { name: 'aquamap-server-win-x64.zip' },
    { name: 'source-code.zip' },
    { name: 'tarkov-offline-map-2.6.7-win-x64.zip' },
    { name: 'aquamap.exe' },
  ]);
  assert.strictEqual(pick.name, 'tarkov-offline-map-2.6.7-win-x64.zip');
  assert.strictEqual(uc.pickWindowsAsset([{ name: 'a.exe' }]), null);
  assert.strictEqual(uc.pickWindowsAsset([]), null);
  assert.strictEqual(uc.pickWindowsAsset(null), null);
});

test('pickWindowsAsset：只有一个不完美的 zip 时也要能用（宁可给，也比没有强）', () => {
  const pick = uc.pickWindowsAsset([{ name: '2.6.7测试版.zip' }]);
  assert.ok(pick, '历史上手工传过中文名 zip，不能因为名字不规矩就完全放弃');
  assert.strictEqual(pick.name, '2.6.7测试版.zip');
});

test('findSha256：支持"<hex>  文件名"与"文件名: <hex>"两种写法', () => {
  const h = 'a'.repeat(64);
  const name = 'tarkov-offline-map-2.6.7-win-x64.zip';
  assert.strictEqual(uc.findSha256(`${h}  ${name}`, name), h);
  assert.strictEqual(uc.findSha256(`${name}: ${h}`, name), h);
  // 大小写归一
  assert.strictEqual(uc.findSha256(`${h.toUpperCase()}  ${name}`, name), h);
  // 不能把别的文件的摘要当成自己的
  const other = 'b'.repeat(64);
  assert.strictEqual(uc.findSha256(`${other}  another.zip\n${h}  ${name}`, name), h);
  assert.strictEqual(uc.findSha256('没有任何摘要', name), null);
  // 长度不对的 hex 不认
  assert.strictEqual(uc.findSha256(`${'c'.repeat(40)}  ${name}`, name), null);
});

test('normalizeRelease：当前已是最新 → hasUpdate=false', () => {
  const r = uc.normalizeRelease({
    tag_name: 'v2.6.7',
    body: '修了一些 bug',
    assets: [{ name: 'tarkov-offline-map-2.6.7-win-x64.zip', browser_download_url: 'https://github.com/x/y.zip', size: 100 }],
  }, '2.6.7');
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.latest, '2.6.7');
  assert.strictEqual(r.hasUpdate, false);
  assert.ok(r.asset, '即使不用更新，也应该带上资产信息');
});

test('normalizeRelease：有新版 → hasUpdate=true 并挑出资产', () => {
  const r = uc.normalizeRelease({
    tag_name: '2.6.8',
    body: `${'d'.repeat(64)}  tarkov-offline-map-2.6.8-win-x64.zip`,
    assets: [{ name: 'tarkov-offline-map-2.6.8-win-x64.zip', browser_download_url: 'https://github.com/x/y.zip', size: 2048 }],
  }, '2.6.7');
  assert.strictEqual(r.hasUpdate, true);
  assert.strictEqual(r.latest, '2.6.8');
  assert.strictEqual(r.sha256, 'd'.repeat(64));
  assert.strictEqual(r.asset.name, 'tarkov-offline-map-2.6.8-win-x64.zip');
});

test('normalizeRelease：用户没开预发布 → 预发布版本直接跳过', () => {
  const r = uc.normalizeRelease({
    tag_name: '2.7.0-beta.1',
    assets: [{ name: 'tarkov-offline-map-2.7.0-beta.1-win-x64.zip', browser_download_url: 'https://github.com/x/y.zip' }],
  }, '2.6.7');
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.hasUpdate, false, '普通用户不该被推测试版');
  assert.strictEqual(r.skipped, 'prerelease');
});

test('normalizeRelease：用户开了预发布 → 预发布也算更新', () => {
  const r = uc.normalizeRelease({
    tag_name: '2.7.0-beta.1',
    assets: [{ name: 'tarkov-offline-map-2.7.0-beta.1-win-x64.zip', browser_download_url: 'https://github.com/x/y.zip' }],
  }, '2.6.7', { allowPrerelease: true });
  assert.strictEqual(r.hasUpdate, true);
});

test('normalizeRelease：脏数据不抛异常', () => {
  assert.strictEqual(uc.normalizeRelease(null, '2.6.7').ok, false);
  assert.strictEqual(uc.normalizeRelease({}, '2.6.7').ok, false);
  assert.strictEqual(uc.normalizeRelease({ tag_name: '这不是版本号' }, '2.6.7').ok, false);
});

test('仓库地址只有一个来源，且能按环境变量覆盖（换仓库只改一处）', () => {
  assert.ok(uc.API_LATEST.includes(`/repos/${uc.OWNER}/${uc.REPO}/releases/latest`));
  assert.strictEqual(uc.RELEASES_PAGE, `https://github.com/${uc.OWNER}/${uc.REPO}/releases`);
  // main.js 的兜底链接必须来自这里 —— 否则换了仓库会出现"检查走新仓库、兜底链接还指老仓库"
  const fs = require('node:fs');
  const path = require('node:path');
  const MAIN = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  assert.ok(/const UPDATE_PAGE = updateCheck\.RELEASES_PAGE;/.test(MAIN),
    'main.js 的 UPDATE_PAGE 必须引用 update-check 里的 RELEASES_PAGE');
  assert.ok(!/const UPDATE_PAGE = 'https:\/\/github\.com/.test(MAIN),
    'main.js 里不该再写死第二份发布页地址');
});
