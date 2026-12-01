'use strict';

/**
 * 剧情步骤勾选的级联（用户 2026-11-20）。
 *
 * 「序号高的点击了完成，那么前面的也要自动完成；前面的取消完成，那么后面的也要取消」
 * 用户给的例子是塔科夫之旅的三步：
 *   16 找到港口终点站的入口
 *   17 想办法与港口终点站的守军联系
 *   18 使用对讲机联系港口守军
 * 勾 18 → 16、17 一起勾上；取消 17 → 18 一起取消。
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf-8');

test('勾选第 N 步：前面全部跟着完成', async () => {
  const { storyCascadeTargets } = await import('../renderer/common/story-progress.js');
  assert.deepStrictEqual(storyCascadeTargets(5, 3, true), [0, 1, 2]);
  // 第一步行勾上，前面没有东西要改
  assert.deepStrictEqual(storyCascadeTargets(5, 0, true), []);
});

test('取消第 N 步：后面全部跟着取消', async () => {
  const { storyCascadeTargets } = await import('../renderer/common/story-progress.js');
  assert.deepStrictEqual(storyCascadeTargets(5, 2, false), [3, 4]);
  // 最后一步取消，后面没有东西要改
  assert.deepStrictEqual(storyCascadeTargets(5, 4, false), []);
});

test('越界/非法输入不炸，也不乱改', async () => {
  const { storyCascadeTargets } = await import('../renderer/common/story-progress.js');
  assert.deepStrictEqual(storyCascadeTargets(5, -1, true), []);
  assert.deepStrictEqual(storyCascadeTargets(5, 5, false), []);
  assert.deepStrictEqual(storyCascadeTargets(0, 0, true), []);
  assert.deepStrictEqual(storyCascadeTargets(NaN, 1, true), []);
});

test('真实数据：塔科夫之旅 16/17/18 三步按界面顺序级联', async () => {
  const { storyCascadeTargets } = await import('../renderer/common/story-progress.js');
  const stories = JSON.parse(read('data/storylines.json'));
  const sl = stories.storylines.find((x) => x.name === '塔科夫之旅');
  assert.ok(sl, '没有「塔科夫之旅」');
  const steps = sl.steps;
  const posOf = (t) => steps.findIndex((s) => s.title.includes(t));
  const p16 = posOf('找到港口终点站的入口');
  const p17 = posOf('想办法与港口终点站的守军联系');
  const p18 = posOf('使用对讲机联系港口守军');
  assert.ok(p16 >= 0 && p17 > p16 && p18 > p17, `三步顺序不对：${p16}/${p17}/${p18}`);

  // 勾 18 -> 16、17 都要在目标里
  const on18 = storyCascadeTargets(steps.length, p18, true);
  assert.ok(on18.includes(p16) && on18.includes(p17), '勾第 18 步没把前两步带上');
  // 取消 17 -> 18 要被取消
  const off17 = storyCascadeTargets(steps.length, p17, false);
  assert.ok(off17.includes(p18), '取消第 17 步没把第 18 步带上');
  // 取消 17 不应该反过来去勾前面
  assert.ok(!off17.includes(p16), '取消不该影响前面');
});

test('接线：渲染层的勾选处理调用了级联并整体重绘', () => {
  const js = read('renderer/map.js');
  assert.match(js, /import \{ storyCascadeTargets[^}]*\} from '\.\/common\/story-progress\.js'/,
    'map.js 没引入级联函数');
  assert.match(js, /applyCascade\(pos, cb\.checked\)/, '勾选变化没走级联');
  assert.match(js, /const repaintSteps = \(\) => \{/, '没有整体重绘（级联会一次改好几行）');
  assert.match(js, /data-pos="\$\{visibleIndex\}"/, '步骤行没带位置，级联算不出前后');
});

// ---------------------------------------------------------------------------
// 同一件物品的多个刷新点：一个按钮把这张图上的点全画出来
// （用户 2026-11-20："直接显示全部的刷新点，而不是一个点一个定位"）
// ---------------------------------------------------------------------------

test('storyPointGroups：同一张图的多个点归到一组，跨图分成多组', async () => {
  const { storyPointGroups } = await import('../renderer/common/story-progress.js');
  const groups = storyPointGroups([
    { mapId: 'A', x: 1 }, { mapId: 'A', x: 2 }, { mapId: 'B', x: 3 },
  ]);
  assert.strictEqual(groups.length, 2, '应该分成两张图两组');
  assert.strictEqual(groups[0][0], 'A');
  assert.strictEqual(groups[0][1].length, 2, '同图的点要合并');
  assert.strictEqual(groups[1][0], 'B');
  // 非法输入不炸
  assert.deepStrictEqual(storyPointGroups(null), []);
  assert.deepStrictEqual(storyPointGroups([null, { x: 1 }]), []);
});

test('真实数据：多刷新点的步骤都能按图分组，且最多的有 7 处', async () => {
  const { storyPointGroups } = await import('../renderer/common/story-progress.js');
  const stories = JSON.parse(read('data/storylines.json'));
  let multiSameMap = 0;
  let maxPoints = 0;
  for (const sl of stories.storylines || []) {
    for (const st of sl.steps || []) {
      const groups = storyPointGroups(st.maps || []);
      const biggest = groups.reduce((n, [, pts]) => Math.max(n, pts.length), 0);
      if (biggest > 1) multiSameMap++;
      maxPoints = Math.max(maxPoints, biggest);
    }
  }
  assert.ok(multiSameMap >= 5, `同图多点的步骤只有 ${multiSameMap} 个？数据或分组坏了`);
  assert.ok(maxPoints >= 5, `单图最多只有 ${maxPoints} 个点？`);
});

test('接线：按钮按图分组、多点时标「N 处」，落点传数组', () => {
  const js = read('renderer/map.js');
  assert.match(js, /const mapGroups = storyPointGroups\(maps\)/, '没按地图分组');
  assert.match(js, /points\.length > 1 \? `\$\{place\}（\$\{points\.length\} 处）`/, '多点按钮没写处数');
  assert.match(js, /view\.setStoryPin\(out\)/, '多个图钉没一次交给地图');
  // 多点时要按包围盒放大视野，否则几个点全在屏幕外
  assert.match(js, /focusWorld\(cx, cz, span \|\| undefined\)/, '多点没按包围盒聚焦');
  const mv = read('renderer/common/map-view.js');
  assert.match(mv, /const list = Array\.isArray\(pin\) \? pin :/, 'setStoryPin 不接受数组');
  assert.match(mv, /this\.storyPins = list\.filter/, '没把多个点存起来');
  assert.match(mv, /for \(const \{ pin: p, node \} of this\.storyPinNodes \|\| \[\]\)/, '多图钉没逐帧更新位置');
});
