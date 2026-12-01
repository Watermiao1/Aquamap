'use strict';
/**
 * 藏身处数据「加载不出来」的两层防护（用户 2026-11-15 报：
 * 「藏身处数据没加载出来（data/market-dump.json 缺失或被改坏了）」）。
 *
 * 真实成因不是文件坏了，是**一次读失败被永久记住**：
 *   1. 主进程 `ensureNeedsIndex()` 开头就 `needsLoaded = true`，失败也标记；
 *      而索引只在「价格刷新成功」时复位 —— 网络连不上 tarkov.dev 的机器，
 *      某次读 market-dump 撞上 Windows 的原子 rename（EBUSY）就永久空着。
 *   2. 渲染层 `ensureHideoutFacilities()` 用 `if (hideoutUi.list)` 判断缓存，
 *      `[]` 是 truthy，于是空结果被永久缓存。
 *
 * 这两条都是"看起来像数据坏了、其实只是没重试"的坑，用静态断言钉住。
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf-8');

/** 取某个顶层函数的函数体（从 `function name(` 到行首 `}`） */
function fnBody(src, name) {
  const at = src.indexOf(`function ${name}(`);
  assert.ok(at > 0, `找不到 function ${name}`);
  const end = src.indexOf('\n}', at);
  return src.slice(at, end);
}

test('ensureNeedsIndex：失败不能永久锁死，成功才 needsLoaded = true', () => {
  const body = fnBody(read('main.js'), 'ensureNeedsIndex');
  assert.ok(
    !/needsLoaded = true; \/\/ 失败也标记/.test(body),
    '又回到「失败也标记」了 —— 一次读失败就会永久空，只能重启软件',
  );
  assert.match(body, /needsRetryAt/, '没有失败重试冷却');
  assert.match(
    body,
    /if \(ok\) \{ needsLoaded = true; needsRetryAt = 0; \}/,
    '不是「成功才锁死」',
  );
});

test('market-dump / requirements-dump 读取走 readJsonRetry（Windows EBUSY 重试）', () => {
  const src = read('main.js');
  const body = fnBody(src, 'ensureNeedsIndex');
  assert.match(body, /readJsonRetry\(reqFile\)/, 'requirements-dump 没走重试读');
  assert.match(body, /readJsonRetry\(mktFile\)/, 'market-dump 没走重试读');

  const helper = fnBody(src, 'readJsonRetry');
  assert.match(helper, /EBUSY\|EPERM\|EACCES/, '重试没覆盖 Windows 的占用错误码');
  assert.match(helper, /SyntaxError|JSON\.parse/, '没区分「文件真坏」和「暂时被占用」');
});

test('hideoutFacilityList：读失败（null）时强制重载一次', () => {
  const body = fnBody(read('main.js'), 'hideoutFacilityList');
  assert.match(body, /if \(!hideoutModules\) \{/, '没有「读失败就重载」的兜底');
  assert.match(body, /needsLoaded = false;/, '兜底没有复位 needsLoaded');
  // [] 不能也算进来：文件本来就没有 modules 时每次打开设置页重读 0.76MB 没意义
  assert.ok(
    !/if \(!hideoutModules \|\| !hideoutModules\.length\) \{/.test(body),
    '把 [] 也算成「需要重载」了，会每次打开设置页都重读文件',
  );
});

test('渲染层：藏身处设施列表的空结果不缓存', () => {
  const js = read('renderer/map.js');
  const body = fnBody(js, 'ensureHideoutFacilities');
  assert.match(
    body,
    /if \(hideoutUi\.list && hideoutUi\.list\.length\)/,
    '还在用 `if (hideoutUi.list)` —— 空数组会被永久缓存',
  );
  assert.match(body, /finally \{/, '没有 finally 清 loading');
  assert.match(body, /hideoutUi\.loading = null;/, '失败的 Promise 会被后续调用复用');

  // 文案要给出可操作的动作，而不是只说"坏了"
  assert.match(js, /读不到 data\/market-dump\.json/, '报错文案没变');
  assert.ok(
    !/data\/market-dump\.json 缺失或被改坏了/.test(js),
    '还是那句会误导人的「缺失或被改坏了」',
  );
});
