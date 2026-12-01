'use strict';
/** 卫星图 / 抽象图切换（用户 2026-11-24）。 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf-8');

test('渲染层：tiles 模式即使有 SVG 也走瓦片，没瓦片自动退回', () => {
  const v = read('renderer/common/map-view.js');
  assert.match(v, /this\.renderMode = 'svg';/, '默认不是 svg');
  assert.match(v, /const wantTiles = !!detail\.tilePath && \(this\.renderMode === 'tiles' \|\| !svgText\);/, '没按模式选底图');
});

test('按钮：只对有 SVG 且有瓦片的图显示', () => {
  const html = read('renderer/map.html');
  assert.match(html, /id="render-mode-switch"/, '没有切换容器');
  assert.match(html, /id="rm-sat"/, '没有卫星图按钮');
  assert.match(html, /id="rm-svg"/, '没有抽象图按钮');
  const js = read('renderer/map.js');
  assert.ok(js.includes('const hasSvg = avail ? avail.svg'), '没判断 SVG');
  assert.ok(js.includes('const hasTiles = avail ? avail.tiles'), '没判断瓦片');
  assert.match(js, /box\.classList\.toggle\('hidden', !show\)/, '没做显隐');
  assert.match(js, /api\.setConfig\(\{ mapRenderMode: mode \}\)/, '点击没写配置');
});
