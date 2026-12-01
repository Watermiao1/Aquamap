'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const rows = require('../src/quest-shot-rows');
const { buildQuestIndex, matchQuestLines } = require('../src/quest-shot');

/** 造一张 BGRA 位图：bands = [{from,to,[r,g,b]}]，其余是近黑分隔线 */
function bitmap(W, H, bands) {
  const buf = Buffer.alloc(W * H * 4);
  for (let y = 0; y < H; y++) {
    const b = bands.find((x) => y >= x.from && y <= x.to);
    const c = b ? b.rgb : [2, 2, 2];
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) << 2;
      // 每 7 个像素塞一个"文字"噪点，验证中位数能滤掉文字/图标
      const noise = x % 7 === 0 && y % 5 === 0;
      buf[i] = noise ? 220 : c[2];
      buf[i + 1] = noise ? 220 : c[1];
      buf[i + 2] = noise ? 220 : c[0];
      buf[i + 3] = 255;
    }
  }
  return buf;
}

test('底色分类：1920x1080 实测的五种商人页行底色', () => {
  assert.equal(rows.classifyColor({ r: 158, g: 158, b: 148 }), rows.CLASS.selected);
  assert.equal(rows.classifyColor({ r: 32, g: 22, b: 10 }), rows.CLASS.active);
  assert.equal(rows.classifyColor({ r: 13, g: 23, b: 32 }), rows.CLASS.done);
  assert.equal(rows.classifyColor({ r: 18, g: 24, b: 29 }), rows.CLASS.done);
  assert.equal(rows.classifyColor({ r: 23, g: 25, b: 25 }), rows.CLASS.failed);
  assert.equal(rows.classifyColor({ r: 21, g: 23, b: 22 }), rows.CLASS.failed);
  // 用户 2026-11-13："只认纯黑，没解锁的不理他" —— 暗红带锁不能混进 failed
  assert.equal(rows.classifyColor({ r: 31, g: 13, b: 13 }), rows.CLASS.locked);
  assert.equal(rows.classifyColor({ r: 35, g: 11, b: 11 }), rows.CLASS.locked);
  assert.equal(rows.classifyColor({ r: 2, g: 2, b: 2 }), rows.CLASS.gap);
  assert.equal(rows.classifyColor({ r: 70, g: 70, b: 70 }), rows.CLASS.unknown);
});

test('按像素切行：分隔线切开、文字噪点不干扰、颜色与行一一对应', () => {
  const W = 1000, H = 1000;
  const buf = bitmap(W, H, [
    { from: 335, to: 395, rgb: [158, 158, 148] }, // 白：选中
    { from: 401, to: 461, rgb: [13, 23, 32] },    // 蓝：已完成
    { from: 467, to: 527, rgb: [32, 22, 10] },    // 棕：进行中
    { from: 533, to: 593, rgb: [23, 25, 25] },    // 纯黑：不想做/失败
    { from: 599, to: 659, rgb: [31, 13, 13] },    // 暗红带锁：未解锁，跳过
  ]);
  const bands = rows.detectRows(buf, W, H, rows.traderListBox(W, H));
  assert.deepEqual(bands.map((b) => b.cls), [
    rows.CLASS.selected, rows.CLASS.done, rows.CLASS.active, rows.CLASS.failed, rows.CLASS.locked,
  ]);
  assert.equal(bands[0].y, 335);
  assert.equal(bands[0].h, 61);
  // 每一行都能直接当 OCR 的裁剪框用
  for (const b of bands) assert.ok(b.w > 0 && b.h > 20 && b.y >= 0);
});

test('区域按屏幕比例算，不写死 1920x1080', () => {
  const a = rows.traderListBox(1920, 1080);
  const b = rows.traderListBox(2560, 1440);
  assert.ok(Math.abs(a.y / 1080 - b.y / 1440) < 0.01);
  assert.ok(Math.abs(a.w / 1920 - b.w / 2560) < 0.01);
  const s = rows.traderStatusBox(1920, 1080);
  assert.ok(s.x > 1500 && s.y < 300); // 右上角徽标那一小块
});

test('右上角徽标文字 -> 状态', () => {
  assert.equal(rows.statusFromBadge('任意地点 完成'), 'done');
  assert.equal(rows.statusFromBadge('已完成'), 'done');
  assert.equal(rows.statusFromBadge('进行中'), 'active');
  assert.equal(rows.statusFromBadge('失败'), 'failed');
  assert.equal(rows.statusFromBadge(''), '');
});

test('状态类 -> 应用状态（白色留给徽标，认不出的一律不动）', () => {
  assert.equal(rows.statusOfClass(rows.CLASS.active), 'active');
  assert.equal(rows.statusOfClass(rows.CLASS.done), 'done');
  assert.equal(rows.statusOfClass(rows.CLASS.failed), 'failed');
  assert.equal(rows.statusOfClass(rows.CLASS.selected), '');
  assert.equal(rows.statusOfClass(rows.CLASS.locked), '');
  assert.equal(rows.statusOfClass(rows.CLASS.unknown), '');
});

test('未解锁（暗红带锁）行连 OCR 都不做，纯黑行照旧标不想做/失败', () => {
  const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf-8');
  assert.match(main, /if \(band\.cls === CLASS\.locked\) \{ skippedLocked\+\+; continue; \}/,
    '带锁行没有在 OCR 之前被跳过');
  const rowsMod = fs.readFileSync(path.join(__dirname, '..', 'src', 'quest-shot-rows.js'), 'utf-8');
  assert.ok(!/暗红.*归到 failed|暗红：失败/.test(rowsMod), '暗红不该再算失败任务');
});

test('matchQuestLines 吃对象行时保留颜色给的状态；字符串行仍按行尾状态词', () => {
  const index = buildQuestIndex([
    { id: 'a', name: '武装郊游' },
    { id: 'b', name: '惩罚者-4' },
    { id: 'c', name: '惩罚者-2' },
  ]);
  const res = matchQuestLines([
    { line: '武装郊游', status: 'done' },
    { line: '惩罚者-4', status: 'active' },
    { line: '惩罚者-2', status: 'failed' },
  ], index);
  const by = Object.fromEntries(res.matched.map((m) => [m.id, m.status]));
  assert.equal(by.a, 'done');
  assert.equal(by.b, 'active');
  assert.equal(by.c, 'failed');
  // 字符串行（角色页）仍按行尾状态词走，没被这次改动带偏
  const r2 = matchQuestLines(['惩罚者-4 完成'], index);
  assert.equal(r2.matched[0].status, 'done');
  const r3 = matchQuestLines(['惩罚者-2 失败'], index);
  assert.equal(r3.matched[0].status, 'failed');
});

test('截图收集不再有张数上限（用户 2026-11-13）', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf-8');
  assert.ok(!src.includes('QUEST_SHOT_LIMIT'), '不该再有 12 张封顶的常量');
  assert.ok(!/questShot\.files\.length\s*>=\s*/.test(src), '不该再有"收满就丢图"的早退');
  const html = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'map.html'), 'utf-8');
  assert.ok(!html.includes('最多 12 张'));
});

test('商人页列表扫描区要覆盖到最底下一行（但不碰底栏）', () => {
  // 用户 2026-11-15 的截图里最后一行「本事不是喝出来的」在 0.94H 左右，
  // 而扫描区底部原来只到 0.90H —— 整行落在区域外，根本没被切出来。
  const { traderListBox } = require('../src/quest-shot-rows');
  const H = 1080;
  const box = traderListBox(1920, H);
  const bottom = (box.y + box.h) / H;
  assert.ok(bottom >= 0.95, `扫描区底部只到 ${bottom.toFixed(3)}H，最后一行会被裁掉`);
  assert.ok(bottom <= 0.98, `扫描区底部到 ${bottom.toFixed(3)}H，会把下面的快捷栏切进来`);
});
