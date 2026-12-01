/**
 * 地名楼层归属。
 *
 * 背景：detail.labels 每条都带高度区间 [bottom, top]，但渲染层以前写死 0，
 * 结果立交桥 77 条地名里 63 条被当成地面层 —— 切到二层时 IDEA / Goshan / OLI
 * 这些店全被标成"不在当前楼层"。
 *
 * 这里守三件事：
 *  1. 渲染层必须用 labelHeight(lb)，不许再写死 0；
 *  2. 立交桥的地名数据必须带高度区间（上游哪天不给了，这条先红）；
 *  3. 楼层分布要对得上实际情况：二层 33 条、三层 30 条、车库+户外 14 条。
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const REPO = path.join(__dirname, '..');
const dump = require(path.join(REPO, 'data', 'maps-dump.json'));

function interchange() {
  const m = dump.maps.find((x) => x.name === '立交桥');
  assert.ok(m, 'data/maps-dump.json 里没有立交桥');
  return m;
}

/** 复刻 map-view.js#labelHeight：取高度区间中点 */
function labelHeight(lb) {
  const b = Number(lb && lb.bottom);
  const t = Number(lb && lb.top);
  if (!Number.isFinite(b) || !Number.isFinite(t)) return 0;
  return (Math.min(b, t) + Math.max(b, t)) / 2;
}

test('渲染层用地名自带的高度区间，不再写死 0', () => {
  const src = fs.readFileSync(path.join(REPO, 'renderer', 'common', 'map-view.js'), 'utf8');
  assert.match(src, /push\(isUpperLabel\(lb\) \? 'labelUpper' : 'label', x, z, labelHeight\(lb\)/, '地名标记的高度又写死了');
  assert.doesNotMatch(src, /push\('label', x, z, 0,/, '地名标记的高度又写死成 0 了');
  assert.match(src, /function labelHeight\(lb\)/, 'labelHeight 没了');
});

test('室内 / 户外地名按高度拆开：立交桥 63 室内（店名）/ 14 户外', () => {
  const L = interchange().detail.labels || [];
  const up = L.filter((x) => labelHeight(x) >= 25);
  const down = L.filter((x) => labelHeight(x) < 25);
  assert.strictEqual(up.length, 63, `室内地名变成 ${up.length} 条（顶栏"商场店名"关的就是这批）`);
  assert.strictEqual(down.length, 14, `户外地名变成 ${down.length} 条（这批必须留着）`);
  // 商场招牌一律在室内那批：顶栏那个开关关掉的就是它们
  for (const brand of ['IDEA', 'Goshan', 'OLI', 'Mantis', 'TECHLIGHT', 'Rasmussen']) {
    assert.ok(up.some((x) => x.text === brand), `${brand} 没被算成室内店名`);
  }
  // 户外那批一个店铺名都不许有（车库 A~D / 发电站 / 破墙 / 坡道…）
  for (const lb of down) {
    assert.doesNotMatch(lb.text, /^(IDEA|Goshan|OLI|Mantis|TECHLIGHT|Rasmussen)$/i, `${lb.text} 是店铺却被算成户外`);
  }
});

test('立交桥地名全部带高度区间（上游字段缺失会先在这里报）', () => {
  const L = interchange().detail.labels || [];
  assert.ok(L.length > 50, `立交桥地名只有 ${L.length} 条，数据可能没抓全`);
  const missing = L.filter((x) => !Number.isFinite(x.bottom) || !Number.isFinite(x.top));
  assert.strictEqual(missing.length, 0, `${missing.length} 条地名缺 bottom/top：${missing.slice(0, 5).map((x) => x.text).join('、')}`);
});

test('立交桥地名楼层分布：二层 33 / 三层 30 / 车库+户外 14', () => {
  const m = interchange();
  const layers = m.detail.layers || [];
  const band = { '2nd Floor': [25, 34], '3rd Floor': [34, 1000] };
  const tally = { 二层: 0, 三层: 0, 基础层: 0 };
  for (const lb of m.detail.labels || []) {
    const y = labelHeight(lb);
    let hit = null;
    for (const [name, [lo, hi]] of Object.entries(band)) {
      if (y >= lo - 0.5 && y <= hi + 0.5) { hit = name; break; }
    }
    if (!hit) { tally.基础层++; continue; }
    // 层名对不上就说明上游改了层定义，得重新看
    assert.ok(layers.some((l) => l.name === hit), `数据里没有名为 ${hit} 的层`);
    tally[hit === '2nd Floor' ? '二层' : '三层']++;
  }
  assert.deepStrictEqual(tally, { 二层: 33, 三层: 30, 基础层: 14 },
    `楼层分布变了：${JSON.stringify(tally)}（车库/户外应留在地面层）`);
});

test('车库地名不被算进二层', () => {
  const L = interchange().detail.labels || [];
  const garage = L.filter((x) => /车库/.test(x.text));
  assert.ok(garage.length >= 4, `车库地名只有 ${garage.length} 条`);
  for (const lb of garage) {
    assert.ok(labelHeight(lb) < 25, `${lb.text} 被算到了二层（高度 ${labelHeight(lb)}）`);
  }
});

test('开关只在图例里（顶栏那个框已经撤掉，别再长回来）', () => {
  const html = fs.readFileSync(path.join(REPO, 'renderer', 'map.html'), 'utf8');
  const mapJs = fs.readFileSync(path.join(REPO, 'renderer', 'map.js'), 'utf8');
  // 用户明确说过：顶栏「地图」选择框左边那个框不要了，用图例里的「室内地名」那一行
  assert.doesNotMatch(html, /upper-label-toggle|upper-label-check/, '顶栏那个「商场店名」框又回来了');
  assert.doesNotMatch(mapJs, /upper-label-check|renderUpperLabelToggle/, '顶栏那个框的接线没删干净');
  // 立交桥判定还在（图例那一行靠它决定露不露）
  assert.match(mapJs, /function isInterchangeMap\(\)[\s\S]{0,120}state\.detail && state\.detail\.key/, '立交桥判定不是按 detail.key（别按显示名猜）');
  assert.match(mapJs, /g\.id === 'g-label' && !isInterchangeMap\(\)[\s\S]{0,120}filter\(\(it\) => it\.id !== 'labelUpper'\)/,
    '非立交桥的图例没把「室内地名」那一行滤掉');
});

test('开关走 markerToggles 同一条通道（落盘 / 雷达同步 / 图例里那一行）', () => {
  const read = (p) => fs.readFileSync(path.join(REPO, ...p), 'utf8');
  const view = read(['renderer', 'common', 'map-view.js']);
  const mapJs = read(['renderer', 'map.js']);
  const miniJs = read(['renderer', 'minimap.js']);
  const mainJs = read(['main.js']);
  // 分组与图例
  assert.match(view, /labelUpper: \{ label: '室内地名'/, 'MARKER_GROUPS 里没有室内地名');
  assert.match(view, /if \(isLabelGroup\(k\)\) return 'g-label'/, '室内地名没归到「地名」大类');
  assert.match(view, /items: \['label', 'labelUpper'\]/, '图例里没列出室内地名（画了就必须在图例里）');
  // 图例那一行的勾选框：走和其它标记组完全一样的通道
  assert.match(mapJs, /api\.setConfig\(\{ markerToggles: toggles \}\)/, '改动没有写进配置');
  assert.match(mapJs, /view\.setMarkerToggles\(toggles\)/, '改动没有立刻应用到视图');
  assert.match(mapJs, /it\.id === 'label' \|\| it\.id === 'labelUpper'/, '室内地名那一行没给「Aa」字形（它不是图标组）');
  // 老存档没有 labelUpper 这个键时跟着「地名」走（否则升级后突然冒出一屏店名）
  assert.match(view, /if \(key === 'labelUpper' && this\.markerToggles && !\('labelUpper' in this\.markerToggles\)\)/,
    '没有"老存档跟着地名走"的兜底');
  // 主进程落盘 + 雷达读同一份配置
  assert.match(mainJs, /markerToggles: \{ \.\.\.defaults\.markerToggles/, '主进程没合并 markerToggles');
  assert.match(miniJs, /setMarkerToggles\(s\.config\.markerToggles\)/, '雷达没读同一份配置');
});
