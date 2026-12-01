'use strict';

/**
 * 剧情点世界坐标（data/story-point-fixes.json，由 tools/build-coords.js 生成）。
 *
 * 背景：上游 storylines.json 存的是 eftarkov 底图的**像素坐标**，反投影到游戏坐标会偏
 * （Paradigm 航运文件实测偏 57m）。原来是"全局加一个固定偏移"，但那个偏移是在灯塔一张图上
 * 量出来的，别的图根本对不上（街区需要 ~0m，海关需要 +37m）—— 现在改成**每张图独立标定**
 * （用钥匙锁点当锚点拟合仿射变换），把世界坐标直接写进每个点。
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf-8');

test('Paradigm 航运文件：手工锚点原样保留', () => {
  const fix = JSON.parse(read('data/story-point-fixes.json'));
  const m = fix['6ab8c58e3b2a387d2b35fd05']['6ab8d738f8b26407a6927201'];
  assert.deepStrictEqual(
    { x: m.worldX, y: m.worldY, z: m.worldZ },
    { x: 34.2, y: 13.3, z: -849.8 },
  );
  // 每个点都单独换算过，再叠一个全局偏移就是二次修正
  assert.deepStrictEqual(fix._offset, { x: 0, z: 0 }, '全局偏移应该归零');
});

test('剧情点覆盖率：绝大多数带地图的步骤都换算出了世界坐标', () => {
  const fix = JSON.parse(read('data/story-point-fixes.json'));
  const stories = JSON.parse(read('data/storylines.json'));
  let steps = 0;
  let covered = 0;
  const missing = [];
  for (const sl of stories.storylines || []) {
    for (const st of sl.steps || []) {
      if (!st.maps || !st.maps.length) continue;
      steps++;
      const hit = (st.maps || []).some((m) => fix[st.objId] && fix[st.objId][m.markerId]
        && Number.isFinite(fix[st.objId][m.markerId].worldX));
      if (hit) covered++; else missing.push(`${sl.name} / ${st.title}`);
    }
  }
  assert.ok(steps > 60, `带地图的步骤数异常：${steps}`);
  // 迷宫没有钥匙锁点做锚点，换算不了（5 步）；其余都该有
  assert.ok(covered / steps > 0.85, `只覆盖了 ${covered}/${steps}：${missing.slice(0, 5).join('；')}`);
});

test('换算结果落在合理范围：实验室/森林的点贴着同名地标', () => {
  const fix = JSON.parse(read('data/story-point-fixes.json'));
  const dump = JSON.parse(read('data/maps-dump.json'));
  const nearest = (mapName, x, z) => {
    const d = dump.maps.find((m) => m.name === mapName).detail;
    let best = null;
    for (const l of d.labels || []) {
      const dd = Math.hypot(l.position[0] - x, l.position[1] - z);
      if (!best || dd < best.d) best = { d: dd, t: l.text };
    }
    return best;
  };
  const stories = JSON.parse(read('data/storylines.json'));
  const find = (title) => {
    for (const sl of stories.storylines || []) {
      for (const st of sl.steps || []) {
        if (st.title !== title) continue;
        const m = (st.maps || [])[0];
        const w = m && fix[st.objId] && fix[st.objId][m.markerId];
        if (w) return { map: m.mapName, ...w };
      }
    }
    return null;
  };
  const room = find('搜查实验室机房');
  assert.ok(room, '没找到「搜查实验室机房」');
  assert.ok(nearest(room.map, room.worldX, room.worldZ).d < 60, '机房点离「机房」地标太远');
  const plane = find('在森林找到坠毁的飞机');
  assert.ok(plane, '没找到「在森林找到坠毁的飞机」');
  assert.ok(nearest(plane.map, plane.worldX, plane.worldZ).d < 60, '坠机点离「坠机点」地标太远');
});

test('渲染层加载剧情时合并修正，并优先用世界坐标落点', () => {
  const js = read('renderer/map.js');
  assert.match(js, /story-point-fixes\.json/, '没有加载修正文件');
  assert.match(js, /Object\.assign\(m, f\)/, '没有把修正合并进 maps');
  assert.match(js, /fixes\._offset/, '没有读取全局偏移');
  assert.match(js, /story\.worldOffset\.x/, '没有给像素反投影结果加全局偏移');
  assert.match(js, /worldX: m\.worldX, worldY: m\.worldY, worldZ: m\.worldZ/, '跳转参数没带世界坐标');
  assert.match(js, /Number\.isFinite\(Number\(p\.worldX\)\)/, '没有优先使用修正后的世界坐标');
});
