'use strict';

/**
 * 内存优化（塔科夫本身吃内存，这软件能省则省）。
 *
 * 三处改动，每处都有明确理由：
 *  1) OCR 模型换 mobile：体积 22MB vs 166MB，常驻内存少一大截；实测还更快（13.1s vs 20.1s）
 *     且识别到的行更多（121 vs 90）。
 *  2) OCR 常驻进程**不自动退出**（2.5.4 起，用户要求）：冷启动要重新解包 880MB + 加载模型，
 *     比一直占 200~500MB 更烦人。以前的"空闲 10 分钟自动退出"已删除，只在 app 退出时结束。
 *  3) maps-dump.json 只 parse 一次：6MB 的文件每次切图都 fetch+parse，会反复分配几十 MB 临时对象。
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf-8');
const MAIN = read('main.js');
const PY = read('ocr-helper/paddle_ocr.py');

test('OCR 用 mobile 模型（体积 22MB vs 166MB，还更快）', () => {
  assert.match(PY, /text_detection_model_name="PP-OCRv5_mobile_det"/, '检测模型没换 mobile');
  assert.match(PY, /text_recognition_model_name="PP-OCRv5_mobile_rec"/, '识别模型没换 mobile');
  assert.match(PY, /cpu_threads=4/, '没限制线程数（会和游戏抢 CPU）');
  // mkldnn 必须还是 False —— paddle 3.3.1 的 oneDNN 在这模型上直接抛 NotImplementedError
  assert.match(PY, /enable_mkldnn=False/, 'enable_mkldnn 被打开会直接崩（onednn_instruction.cc）');
});

test('常驻 OCR 进程不自动退出（用户要求「别让 ocr 自动关闭」）', () => {
  // 以前的"空闲 10 分钟自动退掉"整套删了：冷启动要重新解包 880MB + 加载模型，
  // 十几秒起步，比一直占 200~500MB 更烦。只在 app 退出时才结束它。
  assert.ok(!/PADDLE_IDLE_MS/.test(MAIN), 'main.js 里还有空闲阈值（会自己杀进程）');
  assert.ok(!/startPaddleIdleWatch/.test(MAIN), 'main.js 里还有空闲监视');
  assert.ok(!/paddleIdleTimer/.test(MAIN), 'main.js 里还有空闲定时器');
  assert.ok(!/paddleBusy/.test(MAIN), 'main.js 里还留着只为空闲回收服务的 busy 计数');
  // 进程自己崩了/被外部杀掉时仍要能重新拉起：
  // 退出时把 initPromise 清掉，否则 initPaddleOcr 拿到已 resolve 的旧 promise，永远拉不起来
  const exit = /proc\.on\('exit'[\s\S]{0,700}\n      \}/.exec(MAIN);
  assert.ok(exit, '没找到 proc exit 处理');
  assert.match(exit[0], /paddleInitPromise = null/, '进程退出后没重置初始化状态，重启会失效');
  assert.match(MAIN, /if \(!paddleReady && \(!paddleInitTried \|\| Date\.now\(\) >= paddleRetryAt\)\)/, '未就绪时不会重新初始化');
});

test('程序退出时杀掉 OCR 子进程（否则后台留 300MB 僵尸）', () => {
  const q = /app\.on\('before-quit'[\s\S]*?\n\}\);/.exec(MAIN);
  assert.ok(q, '没找到 before-quit');
  assert.match(q[0], /paddleProc\.kill\(\)/, '退出时没杀 OCR 进程');
});

test('maps-dump.json 只加载一次（切图不再重复 parse 6MB）', () => {
  const map = read('renderer/map.js');
  const mini = read('renderer/minimap.js');
  for (const [name, src] of [['map.js', map], ['minimap.js', mini]]) {
    assert.match(src, /let mapsDumpPromise = null;/, `${name} 没有 dump 缓存`);
    assert.match(src, /function loadMapsDump\(\)/, `${name} 没有 loadMapsDump`);
    // 不允许再出现裸的"每次调用都 fetch 一遍"
    assert.ok(!/await \(await fetch\('app:\/\/data\/maps-dump\.json'\)\)\.json\(\)/.test(src), `${name} 还在每次 fetch 整个 dump`);
  }
  assert.match(map, /const json = await loadMapsDump\(\)/, 'map.js 切图没走缓存');
  assert.match(mini, /const json = await loadMapsDump\(\)/, 'minimap.js 没走缓存');
});
