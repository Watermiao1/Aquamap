'use strict';

/**
 * 打包配置的回归测试。
 *
 * 背景（踩过的真坑）：`main.js` 打包后从 `process.resourcesPath` 找 `paddle_ocr.exe` /
 * `ocr-helper.exe`，靠的是 package.json 里的 `extraResources`。但有一段时间这份配置
 * **根本不存在** —— 那些 exe 是被手工塞进 `dist/win-unpacked/resources/` 的，
 * 于是"上一次能跑"纯属侥幸：一旦 electron-builder 清掉 win-unpacked，打出来的包
 * 就没有高精度 OCR，运行时会静默退回 Windows 自带 OCR（用户只看到"精度突然变差"）。
 *
 * 所以这里把"配置必须列全 + 文件必须真的在"钉死。
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf-8'));
const build = pkg.build || {};

/** extraResources 支持字符串和 {from,to} 两种写法，统一取出 from */
function extraNames() {
  return (build.extraResources || []).map((it) => (typeof it === 'string' ? it : it && it.from)).filter(Boolean);
}

test('extraResources 只带 PaddleOCR 一个引擎', () => {
  const names = extraNames();
  assert.ok(names.length > 0, 'package.json 缺 build.extraResources（打包后 OCR 会不可用）');
  // 2026-11-15 起是 onedir 目录（{from:'ocr-helper/dist/paddle_ocr',to:'paddle_ocr'}），不再是单个 exe
  assert.ok(names.some((n) => /paddle_ocr/.test(n)), '缺 paddle_ocr（onedir 目录或旧 exe）：打包版没有 OCR 引擎');
});

test('不许再把 ocr-helper（Windows 自带 OCR）打进包', () => {
  // 那个引擎会把「惩罚者」认成「危、讠刂者」，整条功能已删。
  // 这 6 个文件加起来约 25MB，留着纯浪费体积。
  const names = extraNames();
  for (const f of [
    'ocr-helper.exe',
    'ocr-helper.dll',
    'ocr-helper.deps.json',
    'ocr-helper.runtimeconfig.json',
    'Microsoft.Windows.SDK.NET.dll',
    'WinRT.Runtime.dll',
  ]) {
    assert.ok(!names.includes(f), `extraResources 还带着 ${f}（Windows OCR 已经删了）`);
  }
});

test('build 配置里不许出现 "//" 注释键（electron-builder 的 schema 是严格的）', () => {
  // 2026-12-01 踩到：JSON 没有注释，于是用 `"//": "说明文字"` 这种约定俗成的写法
  // 在 extraResources 和 win 里各留了一条说明。npm test 完全查不出来，
  // 直到 CI 跑 `npm run dist` 才炸：
  //   - configuration.extraResources[2] has an unknown property '//'.
  //     These properties are valid: object { filter?, from?, to? }
  //   - configuration.win has an unknown property '//artifactName'.
  // 单测阶段就能拦住，别等打包。
  const bad = [];
  (function walk(node, at) {
    if (Array.isArray(node)) return node.forEach((v, i) => walk(v, `${at}[${i}]`));
    if (!node || typeof node !== 'object') return;
    for (const [k, v] of Object.entries(node)) {
      if (k.startsWith('//')) bad.push(`${at}.${k}`);
      walk(v, `${at}.${k}`);
    }
  })(build, 'build');
  assert.deepStrictEqual(bad, [],
    `这些注释键会被 electron-builder 拒绝：${bad.join(', ')}。说明写到注释里（如 docs/ 或 HANDOFF.md），别塞进 package.json`);
});

test('extraResources 的构建产物有硬失败守卫（electron-builder 缺源目录是静默跳过）', () => {
  // 2026-12-01 更正一个长期误解。
  //
  // 这条测试原来写的是"引用的文件必须真实存在，否则 electron-builder 直接失败"。
  // 实际上**不会失败**：app-builder-lib 的 appFileCopier.js 对不存在的 from 只有一行
  // `log.debug(..., 'skipped copying')`，构建照样成功退出，只是产物里没有那个目录。
  // 所以"文件存不存在"根本不该在单测阶段判断 —— CI 是干净 checkout，
  // ocr-helper/dist 和 updater/out 本来就还没产出。
  //
  // 真正要守的是：**打包链路上有硬失败守卫**，缺了就 exit 1，不能静默发残包。
  const zipTool = fs.readFileSync(path.join(ROOT, 'tools', 'make-release-zip.js'), 'utf-8');
  for (const needle of ['paddle_ocr.exe', 'aquamap-updater.exe']) {
    assert.ok(zipTool.includes(needle), `make-release-zip.js 没有校验 ${needle}，缺了会打出残包`);
  }
  assert.match(zipTool, /产物里缺少 OCR 运行时[\s\S]{0,500}?process\.exit\(1\)/,
    'OCR 缺失时没有硬失败 —— 会静默发出不带 OCR 的 zip，用户更新后丢识图功能');
  assert.match(zipTool, /产物里缺少更新器[\s\S]{0,300}?process\.exit\(1\)/,
    '更新器缺失时没有硬失败');

  const ci = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'build.yml'), 'utf-8');
  assert.ok(ci.includes('Verify OCR runtime'), 'CI 里没有 OCR 运行时校验步骤');
  assert.ok(ci.includes('Build OCR runtime (PyInstaller)'), 'CI 里没有重建 OCR 的步骤');

  // 模型是提交进仓库的（21MB），这条是真能查的：没有它 OCR 起来了也认不出字
  assert.ok(fs.existsSync(path.join(ROOT, 'ocr-helper', 'models')), 'ocr-helper/models 没提交进仓库');
});

test('main.js 用 RES_DIR 定位外部 exe（打包后才会落到 resources/）', () => {
  const src = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf-8');
  assert.match(src, /RES_DIR\s*=\s*app\.isPackaged\s*\?\s*process\.resourcesPath\s*:\s*__dirname/);
  assert.match(src, /PADDLE_OCR_EXE\s*=\s*path\.join\(RES_DIR,\s*'paddle_ocr\.exe'\)/);
  assert.ok(!/OCR_HELPER/.test(src), 'main.js 还引用 ocr-helper.exe（Windows OCR 已经删了）');
});

test('asar 里必须留下能用纯 node 读到的 tools/ 与 data/', () => {
  const unpacked = build.asarUnpack || [];
  assert.ok(unpacked.includes('tools/**'), 'tools/ 不在 asarUnpack：后台刷新价格会读不到脚本');
  assert.ok(unpacked.includes('data/**'), 'data/ 不在 asarUnpack：价格/任务数据读不到');
});

test('files 必须包含主进程与前端入口（缺了会打出一个空白包）', () => {
  const files = build.files || [];
  for (const f of ['main.js', 'preload.js', 'src/**/*', 'renderer/**/*', 'data/**/*']) {
    assert.ok(files.includes(f), `build.files 缺 ${f}`);
  }
});

test('npmRebuild 必须为 false（否则 uiohook-napi 触发本地 node-gyp 编译失败）', () => {
  assert.strictEqual(build.npmRebuild, false);
});
