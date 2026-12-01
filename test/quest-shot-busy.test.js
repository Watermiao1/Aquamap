/**
 * 截图任务识别期间必须禁用 OCR 查价。
 *
 * 为什么：PaddleOCR 是**单进程串行服务**，靠 stdin 一行请求、stdout 一段响应的
 * 管道通信。任务识别正在逐张跑的时候按 F3，两条请求会同时挂在同一个管道上，
 * 后发的响应可能被前一个请求的监听器吃掉（串包）—— 任务识别少行、查价认错东西。
 *
 * 要求：
 *  1. 识别期间 questShotBusy 为 true，查价入口直接拒绝（并且弹提示，不许静默）
 *  2. 异常也要复位（try/finally），否则一次报错就把查价永久锁死
 *  3. 识别期间不许 stop（会删掉正在读的临时文件）
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const main = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf-8');

/** 取某个函数体（从签名到下一个顶层 function 之前） */
function fnBody(name) {
  const start = main.indexOf(`function ${name}(`);
  assert.ok(start > 0, `main.js 里找不到 ${name}`);
  const next = main.indexOf('\nfunction ', start + 10);
  const nextAsync = main.indexOf('\nasync function ', start + 10);
  const ends = [next, nextAsync].filter((n) => n > 0);
  return main.slice(start, ends.length ? Math.min(...ends) : main.length);
}

test('有识别占用标志，且识别结束后一定复位', () => {
  assert.ok(/let questShotBusy = false;/.test(main), '没有 questShotBusy 状态');

  const body = fnBody('questShotRecognize');
  assert.ok(/questShotBusy = true;/.test(body), '识别开始时没有置占用');
  assert.ok(/finally\s*\{[^}]*questShotBusy = false;/.test(body),
    '没有在 finally 里复位 —— 识别抛异常会把查价永久锁死');
  // 置位必须在 try 之前（进 try 之后才置，异常时 finally 拿不到）
  assert.ok(body.indexOf('questShotBusy = true;') < body.indexOf('try {'), '占用标志应该在 try 之前置位');
});

test('查价入口在识别期间直接拒绝，并弹提示（不许静默）', () => {
  const body = fnBody('triggerOcrPrice');
  const guard = body.indexOf('if (questShotBusy)');
  assert.ok(guard > 0, '查价没有检查 questShotBusy');
  assert.ok(guard < body.indexOf('getCursorScreenPoint'), '检查必须在截图之前（否则已经截了一张）');
  assert.ok(/showOcrNotice\(/.test(body.slice(guard, guard + 200)), '拒绝时没有弹提示');
});

test('提示浮窗走独立分支：不渲染价格区，高度固定', () => {
  const h = fnBody('ocrPriceHeight');
  assert.ok(/if \(payload && payload\.notice\) return \d+;/.test(h), '提示浮窗没有固定高度');

  // render 里 notice 分支必须早退，别继续渲染 match 字段
  const renderStart = main.indexOf('function render(p){');
  assert.ok(renderStart > 0, '找不到浮窗 render');
  const renderBody = main.slice(renderStart, renderStart + 900);
  const noticeAt = renderBody.indexOf('if (p.notice)');
  assert.ok(noticeAt > 0, 'render 没有 notice 分支');
  assert.ok(noticeAt < renderBody.indexOf('var m=p.match'), 'notice 分支必须在渲染价格之前');
  assert.ok(/return;/.test(renderBody.slice(noticeAt, noticeAt + 400)), 'notice 分支没有早退');
});

test('识别期间不许 stop（否则正在读的临时文件被删）', () => {
  const body = fnBody('questShotStop');
  assert.ok(/if \(questShotBusy\) return questShotSnapshot\(\);/.test(body),
    'questShotStop 没有挡住识别中的调用');
  // 保护必须在 cleanup 之前
  assert.ok(body.indexOf('questShotBusy') < body.indexOf('questShotCleanup()'),
    'busy 检查必须在 questShotCleanup 之前');
});

test('前端也挡住：识别中确认/取消都不许再触发', () => {
  const js = fs.readFileSync(path.join(ROOT, 'renderer/map.js'), 'utf-8');
  for (const fn of ['qsConfirm', 'qsCancel']) {
    const start = js.indexOf(`async function ${fn}()`);
    assert.ok(start > 0, `找不到 ${fn}`);
    const head = js.slice(start, start + 120);
    assert.ok(/if \(questShot\.busy\) return;/.test(head), `${fn} 没有挡住识别中的调用`);
  }
});
