'use strict';

/**
 * 查价提速的接线（用户 2026-11-14 定稿："截图 ocr 识别一次然后逐级截取文字"）。
 *
 * 经过多轮澄清 + 两次翻车才定稿：
 *   "只截取一次，然后裁剪，1234"
 *   "按之前的逐段截取，首先取最大"
 *   "不要只针对我的屏幕做适配，别人也要用的"
 *   "依旧卡死，而且识别框乱飘"                  ← 抓整屏/缩略图那版被否掉
 *   "那之后就不正确了"                          ← 每档重新 OCR 也被否掉
 *
 * 结论：**只 runOcr 一次**（最宽框，物理像素 availW x OCR_H），之后每一级都从
 * 这同一份 rawText 里按 w/availW 截前缀（sliceOcrText）再匹配，0 次额外截屏、
 * 0 次额外 OCR。每档重新截屏识别时，框宽不同 PaddleOCR 会认出不同的字，
 * 探测再拿这个漂移的结果数决定下一档，越探越歪 —— 用户："那之后就不正确了"。
 *
 * **不要 desktopCapturer**：抓整屏/缩略图会钉住主进程（实测 getSources()
 * 468~788ms、整屏 toPNG() 88ms / 561KB）。
 *
 * 探测策略仍是爬坡 + 二分，只是探测对象从"框宽"换成"文字截取长度"。
 * 虚线框只画一次，按最大框（所见即所截），不会随级别乱跳。
 *
 * ②`lastOcrGoodWidth` ③4 秒结果缓存 ④`paddleChain` 串行队列都保留。
 * 方案 5「批量 predict / 改 Python 重编 exe」用户明确说以后再说。
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const main = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf-8');

// 按 \n 切函数体：mini-focus.test.js 另有一条测试钉住 main.js 必须是 LF。
const at = main.indexOf('async function triggerOcrPrice()');
assert.ok(at > 0, 'main.js 里找不到 triggerOcrPrice');
const price = main.slice(at, main.indexOf('\nfunction setupIpc()', at));

test('① 彻底不用 desktopCapturer：主进程不再抓整屏/缩略图', () => {
  assert.ok(!/desktopCapturer\.getSources/.test(main),
    '又调 desktopCapturer.getSources 了（会钉住主进程 468~788ms，按 F3 就卡）');
  assert.ok(!/\bdesktopCapturer\b\s*[,}]/.test(main),
    '还从 electron 里引入了 desktopCapturer');
  assert.ok(!/captureOcrBand/.test(main), 'captureOcrBand 还在');
  assert.ok(!/tarkov-ocr-band/.test(main), '还在往临时目录写整屏/小图 PNG');
});

test('① 只 OCR 一次（最宽框），之后逐级截取文字，不再逐档截屏识别', () => {
  // 2026-11-16 起多了一次"回退框"OCR（tooltip 跑到鼠标下方时用高框再试一次），
  // 但"逐档截取文字"这条不能破：探测循环里绝不能再截屏。
  assert.ok((price.match(/await runOcrPriceRegion\(/g) || []).length <= 2,
    '查价取字调了不止两次（首框一次 + 必要时回退框一次）');
  const probeLoop = price.slice(price.indexOf('while (!lineHit && (wPhys = probe.next())'), price.indexOf('if (probe.done)'));
  assert.ok(!/runOcrPriceRegion\(/.test(probeLoop), '逐级探测里还在重新截屏识别');
  assert.match(price, /const firstOcr = await runOcrPriceRegion\(x, y, availW, h\);\s*\n\s*let rawText = firstOcr\.text;/,
    '唯一一次 OCR 不是按最大可用宽度截的');
  assert.match(price, /const slice = sliceOcrText\(rawText, wPhys, availW\);/,
    '后面各级没有从同一份文字里截前缀');
  assert.match(price, /const f = slice \? findItemsByText\(slice\)/,
    '截取后的文字没有交给匹配器');
  assert.ok(!/runOcrFile\(band\.file/.test(price), '还在从整屏小图裁剪');
  assert.ok(!/bandPromise|bandReady/.test(price), '惰性截帧的残留还在');
});

test('① 起点是上次成功宽度（缺省 DEFAULT_W），不是每次都从最大档开烧', () => {
  assert.match(price, /createWidthProbe\(\{[\s\S]{0,260}?availW,[\s\S]{0,200}?start: reuseW \|\| m\.probeStart/,
    '探测器没有把「上次成功宽度（同屏高才复用）/ 这一屏的默认起点」当起点');
});

test('① 虚线框只画一次，按最大框（截取文字时不再动框）', () => {
  const loop = price.slice(price.indexOf('while (!lineHit && (wPhys = probe.next())'), price.indexOf('probe.feed('));
  assert.ok(!/showOcrBox\(/.test(loop), '循环里还在重画虚线框（框宽会来回跳=乱飘）');
  assert.strictEqual((price.match(/showOcrBox\(/g) || []).length, 1,
    '虚线框画了不止一次');
  assert.match(price, /showOcrBox\(physRectToDip\(x, y, availW, h\)\)/,
    '虚线框不是按最大框（= 唯一一次实际截取的区域）画的');
});

test('② 收敛后仍记住这一档宽度', () => {
  assert.match(price, /lastOcrGoodWidth = wPhys/, '收敛后没记住这一档宽度');
});

test('③ 同坐标短时复用：坐标 / 模式 / 价格快照 / 4 秒 缺一不可', () => {
  assert.match(main, /const OCR_REUSE_MS = 4000;/, '复用窗口不是 4 秒');
  const reuse = price.slice(price.indexOf('if (lastOcrHit'), price.indexOf('let ptPhys;'));
  assert.match(reuse, /Date\.now\(\) - lastOcrHit\.at < OCR_REUSE_MS/, '没判超时');
  assert.match(reuse, /Math\.abs\(lastOcrHit\.x - pt\.x\) <= 2/, '没判鼠标位置');
  assert.match(reuse, /lastOcrHit\.mode === modeNow/, '切了游戏模式还复用旧价，会给错价');
  // 2026-11-25：浮窗显示的时间改成上游 updated 后，复用判定改用 econFetchedAt
  // （它才代表"本地价格快照整体重载过没有"，变了就必须作废缓存）
  assert.match(reuse, /lastOcrHit\.econFetchedAt === econFetchedAt/, '价格刷新后还复用旧价');
  assert.match(reuse, /showOcrPopup\(pt, disp, lastOcrHit\.payload\);[\s\S]*?return;/, '命中缓存没有直接返回（还是会跑 OCR）');
  assert.match(price, /if \(payload\.name\) \{\s*\n\s*lastOcrHit = /, '没有把"未识别"排除在缓存外');
});

test('④ paddle 请求串行排队，失败也不能把队列卡死', () => {
  assert.match(main, /let paddleChain = Promise\.resolve\(\);/, '没有串行队列');
  assert.match(main, /const p = paddleChain\.then\(run, run\);/,
    '前一个请求 reject 时后续请求没接上（队列会永久卡死）');
  assert.match(main, /paddleChain = p\.then\(\(\) => \{\}, \(\) => \{\}\);/, '队列没有吞掉上一次的失败');
  assert.match(main, /function paddleRequest\(cmd, timeoutMs = 6000\)/, 'paddleRequest 没有转发超时');
});

// ── 2026-11-13 追加：连点取消 / 任意键收框 / 搜按钮收框 ──────────────
test('连点 F3：后一次顶掉前一次，旧一轮在 await 之后立刻退出', () => {
  assert.match(main, /let ocrRunSeq = 0;/, '没有作废令牌 ocrRunSeq');
  assert.match(price, /const runId = \+\+ocrRunSeq;/, '进入查价没有领号');
  assert.match(price, /const firstOcr = await runOcrPriceRegion\(x, y, availW, h\);[\s\S]{0,220}?if \(runId !== ocrRunSeq\) return;/,
    'OCR 返回后没检查是否已被新一次顶掉');
  assert.match(price, /if \(runId !== ocrRunSeq\) return;[\s\S]{0,80}?showOcrPopup\(pt, disp, payload\);/,
    '弹窗之前没再确认一次，旧一轮会把旧结果弹出来');
});

test('按任意键收框：不再只认 Tab，F1~F24 与 PrintScreen 除外', () => {
  assert.ok(!/e\.keycode === UiohookKey\.Tab\) hideOcrPriceWin\(\)/.test(main),
    '还在只认 Tab（用户要求任意键，含 Esc）');
  assert.match(main, /const KEEP_KEY = new Set\(\);/, '没有排除键集合');
  assert.match(main, /if \(KEEP_KEY\.has\(e\.keycode\)\) return;\s*\n\s*hideOcrPriceWin\(\);/, '任意键没有收框');
  assert.match(main, /KEEP_KEY\.add\(UiohookKey\.PrintScreen\)/, 'PrintScreen 没被排除');
  assert.match(main, /UiohookKey\['F' \+ i\]/, 'F1~F24（截图键 / 查价键）没被排除');
});

test('点「搜」先把识别框一起收掉', () => {
  assert.match(main, /ipcMain\.handle\('library:open'[\s\S]{0,140}?hideOcrPriceWin\(\)/,
    '点「搜」没有收识别框（用户："按下搜按钮并没有让识别框消失啊"）');
});

test('识别框一显示就挂钩子：识别那 1~2 秒里按键也能收', () => {
  const boxFn = main.slice(main.indexOf('function showOcrBox('), main.indexOf('function hideOcrBox('));
  assert.match(boxFn, /setInputHook\('ocr', true\)/, '框显示时没开钩子，识别过程中按键收不掉');
});

// ── 2026-11-14 追加：不同分辨率 / 显示缩放都自适应 ──────────────────
// 用户原话："目前截图和ocr识别都是针对于我电脑2k150%缩放，不同分辨率和缩放下都应该自适应"
// 根因：区域按 DIP 定义，而游戏画面按物理像素渲染 —— 100% 缩放只截到 2/3 的画面，
// 200% 又截太宽。现在区域按物理像素固定，只在画框时换算回 DIP。
// 2026-11-16：固定物理像素又被推翻了 —— 用户："ocr 识图是固定像素，在 1k 下范围会过大"
// / "4k 下又太小"。塔科夫 UI 按**分辨率**渲染，所以现在按屏物理高等比缩放（基准 1440p），
// 基准值搬到 src/ocr-metrics.js。这条只钉"尺寸仍然以物理像素为单位、且不跟 sf 相乘"。
test('截取尺寸以物理像素为单位，且不乘 scaleFactor', () => {
  const metrics = fs.readFileSync(path.join(ROOT, 'src', 'ocr-metrics.js'), 'utf-8');
  assert.match(metrics, /const OCR_W_REF = 450;/, '基准宽度不是 450 物理像素');
  assert.match(metrics, /const OCR_H_REF = 45;/, '基准高度不是 45 物理像素');
  assert.match(metrics, /const OCR_GAP_REF = 24;/, '基准间隔不是 24 物理像素');
  assert.match(metrics, /const OCR_UP_REF = 24;/, '基准上移不是 24 物理像素');
  assert.match(metrics, /const OCR_MIN_W_REF = 60;/, '基准贴边最小宽度不是 60 物理像素');
  assert.match(metrics, /const OCR_REF_H = 1440;/, '基准屏高不是 1440');
  // 关键：尺寸不能再跟 sf 相乘（乘一次就回到"只对某个显示缩放有效"）
  assert.ok(!/OCR_GAP \* sf/.test(main), 'OCR_GAP 还在乘 scaleFactor');
  assert.ok(!/OCR_H \* sf/.test(main), 'OCR_H 还在乘 scaleFactor');
  assert.ok(!/OCR_UP \+ OCR_H\) \* sf/.test(main), 'OCR_UP/OCR_H 还在乘 scaleFactor');
});

test('鼠标 DIP → 物理用 dipToScreenPoint（多屏混合 DPI 也不会错位）', () => {
  assert.match(main, /screen\.dipToScreenPoint\(\{ x: pt\.x, y: pt\.y \}\)/,
    '没用 Electron 的 dipToScreenPoint 换算鼠标坐标（pt.x * sf 在副屏上会错）');
  assert.match(main, /const x = ptPhys\.x \+ m\.gap;/, '左边缘不是物理像素直接加这一屏的 gap');
  assert.match(main, /const y = ptPhys\.y - \(m\.up \+ m\.h\);/, '上边缘换算不对');
  assert.match(main, /const h = m\.h;/, '截取高度还在按缩放算（应该是这一屏的物理像素高度）');
});

test('虚线框把物理矩形换算回 DIP 再画（按最大框）', () => {
  assert.match(main, /function physRectToDip\(/, '没有物理→DIP 的换算函数');
  assert.match(main, /screen\.screenToDipPoint\(\{ x, y \}\)/, '没按每块屏的缩放换算回 DIP');
  assert.match(price, /showOcrBox\(physRectToDip\(x, y, availW, h\)\)/,
    '虚线框不是按最大可用宽度换算成 DIP 画的');
});

test('可用宽度按显示器物理右边界收窄，不混用 DIP', () => {
  assert.match(price, /rightPhys = screen\.dipToScreenPoint\(\{ x: bounds\.x \+ bounds\.width, y: pt\.y \}\)\.x/,
    '右边界没换算成物理像素');
  assert.match(price, /availW = Math\.max\(m\.minW, Math\.min\(m\.w, rightPhys - x\)\)/,
    '可用宽度没有按物理右边界夹取');
});

test('浮窗间距是视觉量，用 DIP 常量而不是物理像素的 OCR_GAP', () => {
  assert.match(main, /const OCR_POPUP_GAP = 20;/, '没有 DIP 单位的浮窗间距常量');
  assert.ok(!/gap: OCR_GAP/.test(main), '浮窗间距还在用物理像素的 OCR_GAP');
});

test('Python 截屏要 all_screens=True（副屏 / 负坐标才截得到）', () => {
  const py = fs.readFileSync(path.join(ROOT, 'ocr-helper', 'paddle_ocr.py'), 'utf-8');
  assert.match(py, /ImageGrab\.grab\(bbox=\(x, y, x \+ w, y \+ h\), all_screens=True\)/,
    'ImageGrab 没开 all_screens，副屏（尤其是左侧负坐标）会截到一片黑');
});

// ── 2026-11-14 追加：识别逻辑（短片段不能直接收敛） ──────────────────
test('短片段即使命中 1 件也不算收敛（Ars → ARS 枪托）', () => {
  assert.match(price, /probe\.feed\(wPhys, n === 1 && !sliceIsSpecific\(slice\) \? 2 : n\);/,
    '短片段还能直接收敛，会把整件东西认成那把枪托');
  assert.match(price, /bestGuess = \{ count: n, found: f, len: slice\.length, text: slice \}/,
    '兜底没按「结果数最少、同数取更长片段」挑（或没记下兜底那段文字）');
  assert.match(main, /sliceOcrText, sliceIsSpecific/, 'main.js 没引入文字截取的两个纯函数');
});
