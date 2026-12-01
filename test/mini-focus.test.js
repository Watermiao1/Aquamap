'use strict';

/**
 * 「不抢焦点」约束（用户反馈：截图/进局时输入法自己变成中文）。
 *
 * 机制：Windows 的输入法开/关状态是**按窗口**记的（默认开启「允许我为每个应用窗口
 * 设置不同的输入法」）。我们的窗口只要被激活一次，输入法就跟着切到这个窗口的语言；
 * 游戏（Unity）回到前台时不会自己切回去，于是玩家看到"输入法变中文了"。
 *
 * 所以规矩是硬的：**非用户主动打开的窗口，一律 showInactive()，建窗一律 show:false。**
 * 这条约束之前只写在 OCR 浮窗上（CHANGELOG 2.4.x「第一次按 OCR 快捷键会把任务栏顶出来」），
 * 小地图漏了 —— 这个文件把它钉住。
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const MAIN = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');

/** 按 `function xxx(` 取一段函数体（用下一行的缩进 `\n}` 收尾） */
function bodyOf(src, name) {
  const start = src.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `找不到 function ${name}`);
  const end = src.indexOf('\n}\n', start);
  assert.ok(end > start, `function ${name} 没有正常收尾`);
  return src.slice(start, end);
}

test('小地图建窗必须 show:false（默认的 show:true 会在建窗瞬间亮出来并抢一次焦点）', () => {
  const body = bodyOf(MAIN, 'createMiniWindow');
  assert.ok(/show:\s*false/.test(body), '小地图 BrowserWindow 必须带 show:false');
  assert.ok(/focusable:\s*false/.test(body), '小地图不该拿键盘焦点');
});

test('小地图任何显示都必须走 showInactive（不许出现会抢焦点的 show()）', () => {
  // 允许 showInactive()，但不允许裸 .show() —— 两个窗口对象都查
  const offenders = [];
  for (const win of ['miniWin', 'ocrBoxWin', 'ocrPriceWin']) {
    const re = new RegExp(`${win}\\.show\\(`, 'g');
    const hits = MAIN.match(re) || [];
    if (hits.length) offenders.push(`${win}.show() x${hits.length}`);
  }
  assert.deepStrictEqual(offenders, [], '这些窗口会抢焦点，应该用 showInactive()');
});

test('看门狗恢复小地图时用 showInactive，且只在配置允许时动手', () => {
  const body = bodyOf(MAIN, 'startMiniWatchdog');
  assert.ok(/miniWin\.showInactive\(\)/.test(body), '看门狗必须 showInactive');
  assert.ok(/settings\.miniVisible/.test(body), '小地图被关掉时看门狗不能把它弄回来');
});

test('createMiniWindow 复用已有窗口时也不抢焦点', () => {
  const body = bodyOf(MAIN, 'createMiniWindow');
  const reuse = body.slice(0, body.indexOf('const size = miniSize()'));
  assert.ok(/showInactive\(\)/.test(reuse), '复用路径要用 showInactive');
});

test('show:false 建窗必须有人负责"亮出来"（否则小地图永远不出现）', () => {
  const body = bodyOf(MAIN, 'createMiniWindow');
  assert.ok(/revealMini/.test(body), '要有 revealMini 负责显示');
  assert.ok(/ready-to-show/.test(body), 'ready-to-show 是首选时机');
  assert.ok(/did-finish-load/.test(body), '透明窗口不保证有 ready-to-show，did-finish-load 要兜住');
  // 兜底里也不能无视"用户主动关掉了"
  const reveal = body.slice(body.indexOf('const revealMini'));
  assert.ok(/settings\.miniVisible/.test(reveal), '用户关掉小地图后不能被自动亮回来');
});

test('主窗口有 [focus] 焦点痕迹（下次反馈时能直接定位是谁抢的焦点）', () => {
  assert.ok(/mainWin\.on\('focus'/.test(MAIN), '缺少主窗口 focus 日志');
  assert.ok(/\[focus\]/.test(MAIN), '日志要带 [focus] 便于过滤');
  assert.ok(/\[focus\] 小地图获得焦点/.test(MAIN), '小地图的 focus 也要同一套 tag');
});

test('文件是 LF 换行（按 \\n}\\n 切函数体的测试依赖它）', () => {
  assert.ok(!/\r\n/.test(MAIN), 'main.js 被改成了 CRLF，会让一批按行切分的测试失效');
});
