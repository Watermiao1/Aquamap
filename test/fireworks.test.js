'use strict';

/**
 * 烟花（renderer/common/fireworks.js）：只测纯数据那层（spawnBurst / advanceBurst）。
 *
 * 这里最容易错的是**时间单位**：粒子寿命写成帧数的话，窗口在后台被节流成 1fps 时
 * 一帧就"老死"，切回前台只看到闪一下。所以断言都按毫秒来：300ms 还该有粒子，
 * 1.5 秒必须收干净（否则画布永远不隐藏，白吃一份合成开销）。
 */
const test = require('node:test');
const assert = require('node:assert');

const load = () => import('../renderer/common/fireworks.js');

test('spawnBurst：粒子数 = 主体 + 6 颗中心闪光，环一个', async () => {
  const { spawnBurst } = await load();
  const b = spawnBurst(100, 200, { count: 30 });
  assert.strictEqual(b.parts.length, 36, '30 颗主体 + 6 颗中心闪光');
  assert.strictEqual(b.rings.length, 1);
  for (const p of b.parts) {
    assert.strictEqual(p.x, 100);
    assert.strictEqual(p.y, 200);
    assert.ok(p.life > 0, '粒子必须有寿命');
  }
});

test('寿命按毫秒算：300ms 还在飞，1.5 秒必须收干净', async () => {
  const { spawnBurst, advanceBurst } = await load();
  const b = spawnBurst(0, 0, { count: 44 });

  // 300ms ≈ 18 帧
  for (let i = 0; i < 18; i++) advanceBurst(b, 16.7);
  assert.ok(b.parts.length > 0, '300ms 就全没了 = 按帧数算寿命的老毛病又回来了');

  // 再跑 1.2 秒
  for (let i = 0; i < 72; i++) advanceBurst(b, 16.7);
  assert.strictEqual(b.parts.length, 0, '1.5 秒后粒子应该全消失');
  assert.strictEqual(b.rings.length, 0, '冲击波环也要消失');
  assert.strictEqual(advanceBurst(b, 16.7), false, '没有粒子时要返回 false（调用方据此停掉 rAF）');
});

test('掉帧不瞬移：一次 48ms 的大步长也不会把粒子甩出去', async () => {
  const { spawnBurst, advanceBurst } = await load();
  const b = spawnBurst(0, 0, { count: 20 });
  const before = b.parts[0].x;
  advanceBurst(b, 48);
  const moved = Math.abs(b.parts[0].x - before);
  assert.ok(moved < 40, `一步 48ms 飞了 ${moved.toFixed(1)}px，位移应该跟帧率无关`);
});

test('彩虹：色相按爆炸方向铺满一整圈，相邻两束不会撞色', async () => {
  const { spawnBurst } = await load();
  const b = spawnBurst(0, 0, { count: 36 });
  const body = b.parts.slice(0, 36); // 后 6 颗是中心白光，不参与彩虹

  // 颜色必须是 hsl(色相, 100%, 明度)，不再是固定色板的十六进制
  for (const p of body) {
    assert.match(p.color, /^hsl\(\d+(\.\d+)?, 100%, \d+(\.\d+)?%\)$/, `颜色格式不对：${p.color}`);
  }

  // 36 颗按角度均分 -> 相邻两束色相相差约 10°（±9° 的抖动，所以最多差 28°）。
  // 注意 0°/360° 是同一个颜色：必须用**圆周距离**比，否则第一颗抖动到 -9°（=351°）时
  // 直线差会算出 345° 的假失败。
  const hues = body.map((p) => Number(/^hsl\(([\d.]+)/.exec(p.color)[1]));
  for (let i = 1; i < hues.length; i++) {
    const raw = Math.abs(hues[i] - hues[i - 1]);
    const d = Math.min(raw, 360 - raw);
    assert.ok(d < 30, `第 ${i} 颗和第 ${i - 1} 颗色相跳了 ${d}°（应该沿圆周平滑过渡）`);
  }
  // 整圈都覆盖到了：色相的最大值和最小值应该拉开
  assert.ok(Math.max(...hues) - Math.min(...hues) > 200, '色相没有铺满一圈（还是原来的随机取色）');
  // 环也标成彩虹，绘制时按方位分段上色
  assert.strictEqual(b.rings[0].rainbow, true);

  // 显式传 colors 时退回指定色板（留的单色口子不能坏）
  const fixed = spawnBurst(0, 0, { count: 20, colors: ['#ff0000', '#00ff00'] });
  assert.ok(fixed.parts.slice(0, 20).every((p) => p.color === '#ff0000' || p.color === '#00ff00'));
  assert.strictEqual(fixed.rings[0].rainbow, false);
});

test('拖尾：每帧记一个位置，长度封顶，最新一个点就是当前坐标', async () => {
  const { spawnBurst, advanceBurst, TRAIL_LEN } = await load();
  const b = spawnBurst(0, 0, { count: 12 });
  const p = b.parts[0];
  assert.deepStrictEqual(p.trail, [], '刚炸开时没有历史位置');

  advanceBurst(b, 16.7);
  assert.strictEqual(p.trail.length, 1, '推进一帧就该记一个点');

  // 推 30 帧，尾巴不能无限长（不封顶就是内存泄漏）
  for (let i = 0; i < 30; i++) advanceBurst(b, 16.7);
  assert.ok(p.trail.length <= TRAIL_LEN, `拖尾长度没封顶：${p.trail.length}`);
  // 而且要真的拉长：短回 7 个点（≈120ms）就是用户说的"尾巴太短"的老样子
  assert.ok(p.trail.length >= Math.round(TRAIL_LEN * 0.6), `拖尾太短了：${p.trail.length} 个点`);

  const last = p.trail[p.trail.length - 1];
  assert.strictEqual(last.x, p.x, '尾巴最后一个点必须是当前位置');
  assert.strictEqual(last.y, p.y);
  // 尾巴上的点应该一路向后拉开距离（粒子在动），不是全挤在一个地方
  const first = p.trail[0];
  assert.ok(Math.hypot(last.x - first.x, last.y - first.y) > 1, '拖尾长度是 0，画出来看不见');
});

test('粒子和中心闪光都要够大（小了看着像噪点，不像烟花）', async () => {
  const { spawnBurst } = await load();
  const b = spawnBurst(0, 0, { count: 40 });
  const body = b.parts.slice(0, 40);
  const flash = b.parts.slice(40);

  for (const p of body) assert.ok(p.size >= 1.9, `主体粒子太小：${p.size.toFixed(2)}`);
  for (const p of flash) assert.ok(p.size >= 4.6, `中心闪光太小：${p.size.toFixed(2)}`);
  // 每颗尾巴的长短是随机的（60%~100% 上限），全一样长看着像栅栏
  const caps = new Set(body.map((p) => p.trailMax));
  assert.ok(caps.size > 1, '所有粒子的拖尾上限都一样，尾巴会是同一长度');
  for (const p of body) assert.ok(p.trailMax >= 4 && p.trailMax <= 18, `trailMax 越界：${p.trailMax}`);
});

test('两朵花叠在一起：各自独立衰减，互不影响', async () => {
  const { spawnBurst, advanceBurst } = await load();
  const a = spawnBurst(0, 0, { count: 20 });
  const c = spawnBurst(500, 500, { count: 20 });
  const cCount = c.parts.length;
  const cFirstX = c.parts[0].x;
  for (let i = 0; i < 18; i++) advanceBurst(a, 16.7);
  assert.strictEqual(c.parts.length, cCount, '推进 A 不该动到 B 的粒子');
  assert.strictEqual(c.parts[0].x, cFirstX, 'B 的粒子一步都不该动');
  assert.ok(a.parts.length > 0 && c.parts.length > 0);
});

test('尾巴逐段描边不能用圆头（否则 18 段会叠成一串珠子）', async () => {
  // 踩过的坑：拖尾是逐段 stroke 的，lineCap=round 时相邻两段的圆头在每个顶点重叠，
  // globalAlpha 叠加后每 8px 就有一个亮斑 —— 尾巴拉长到 18 段后整条线变成一串珠子。
  // 平头首尾正好对接，不叠；头部的火星单独用 fill 补，所以不缺"点"。
  const fs = require('node:fs');
  const path = require('node:path');
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'common', 'fireworks.js'), 'utf8');
  assert.match(src, /ctx\.lineCap = 'butt'/, '拖尾必须用平头');
  assert.ok(!/ctx\.lineCap = 'round'/.test(src), '拖尾改回圆头就会重新出现珠子');
  // 衰减要平：pow(t, 0.35) 让靠内那段也看得见，否则几何上尾巴再长、肉眼也只有一小截
  assert.match(src, /Math\.pow\(t, 0\.\d+\)/, '拖尾的衰减曲线不见了');
  const exp = Number(/Math\.pow\(t, ([0-9.]+)\)/.exec(src)[1]);
  assert.ok(exp <= 0.5, `衰减指数 ${exp} 太陡，尾巴前半段会黑掉`);
});
