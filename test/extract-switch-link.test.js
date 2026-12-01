'use strict';

/**
 * 撤离点 ↔ 闸 的连线（用户 2026-11-16："点击需要拉闸的撤离点图标时……将撤离点和闸之间
 * 加一个连线，黄色的虚线就行"）。
 *
 * 关键前提：上游**没给这层关联**。
 *   · `detail.switches[]` 有闸坐标；
 *   · `detail.extracts[].switches[]` 永远是空数组；
 *   · `detail.extracts[].condition` 也是空的；
 *   · `switches[].activates` 指的是"闸→闸"（D-2 Power Switch → D-2 Door Switch），不是"闸→撤离点"。
 * 所以靠 `renderer/common/extract-switch-links.js` 里的人工表，这里逐条校验表里的名字
 * 真的存在（写错一个中文字就红，不然图上那条线会静默消失）。
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf-8');
const dump = JSON.parse(read('data/maps-dump.json'));
const load = () => import('../renderer/common/extract-switch-links.js');

const detailOf = (key) => {
  const hit = dump.maps.find((m) => m.detail && m.detail.key === key);
  assert.ok(hit, `maps-dump 里找不到 ${key}`);
  return hit.detail;
};

test('表里每一条的撤离点名 / 闸名，都能在地图数据里原样找到', async () => {
  const { EXTRACT_SWITCH_LINKS } = await load();
  const keys = Object.keys(EXTRACT_SWITCH_LINKS);
  assert.ok(keys.length > 0, '表是空的');

  const problems = [];
  for (const mapKey of keys) {
    const det = detailOf(mapKey);
    const extracts = new Set((det.extracts || []).map((e) => e.name));
    const switches = new Set((det.switches || []).map((s) => s.name));
    for (const link of EXTRACT_SWITCH_LINKS[mapKey]) {
      if (!extracts.has(link.extract)) {
        problems.push(`${det.name}: 撤离点「${link.extract}」不存在（现有：${[...extracts].join(' / ')}）`);
      }
      if (!switches.has(link.switch)) {
        problems.push(`${det.name}: 闸「${link.switch}」不存在（现有：${[...switches].join(' / ')}）`);
      }
    }
  }
  assert.deepStrictEqual(problems, [], `表里有对不上的名字：\n${problems.join('\n')}`);
});

test('switchTargetOf 能算出闸的世界坐标（储备站地堡密闭门）', async () => {
  const { switchTargetOf } = await load();
  const det = detailOf('reserve');
  const got = switchTargetOf('reserve', '地堡密闭门', det.switches);
  assert.ok(got, '没算出地堡密闭门的闸');
  const sw = det.switches.find((s) => s.name === 'Bunker Hermetic Door Power Switch');
  assert.ok(sw, '数据里没有这个闸，测试前提不成立');
  assert.strictEqual(got.to.x, sw.position.x);
  assert.strictEqual(got.to.z, sw.position.z);
  assert.match(got.label, /Bunker Hermetic Door Power Switch/);
  assert.match(got.label, /地堡密闭门/);
});

test('没登记过的撤离点返回 null（不能瞎连）', async () => {
  const { switchTargetOf } = await load();
  const det = detailOf('reserve');
  // 储备站的「装甲列车」不靠拉闸
  assert.strictEqual(switchTargetOf('reserve', '装甲列车', det.switches), null);
  // 表里没有的图
  assert.strictEqual(switchTargetOf('customs', '地堡密闭门', det.switches), null);
  // 空名字
  assert.strictEqual(switchTargetOf('reserve', '', det.switches), null);
});

test('MapView 提供了设/清连线的接口，并在每帧重绘里调用', () => {
  const mv = read('renderer/common/map-view.js');
  assert.match(mv, /setSwitchLink\(link\)/, '没有 setSwitchLink');
  assert.match(mv, /clearSwitchLink\(\)/, '没有 clearSwitchLink');
  assert.match(mv, /#renderSwitchLink\(\)/, '没有绘制方法');
  assert.match(mv, /this\.#renderSwitchLink\(\)/, '绘制方法没挂进 #renderOverlay');
  assert.match(mv, /import \{ switchTargetOf \}/, '没引入 extract-switch-links');
  // 撤离点标记要带上闸坐标，否则点击时无从查起
  assert.match(mv, /switchTo: swLink \? swLink\.to : null/, '撤离点标记没挂 switchTo');
});

test('点撤离点画线、关卡片/换图清线', () => {
  const js = read('renderer/map.js');
  // 点标记 → showInfoCard 里按 switchTo 设线
  const at = js.indexOf('function showInfoCard(');
  assert.ok(at > 0, '找不到 showInfoCard');
  const block = js.slice(at, at + 900);
  assert.match(block, /view\.clearSwitchLink\(\)/, 'showInfoCard 开头没清旧连线');
  assert.match(block, /if \(m && m\.switchTo\)/, 'showInfoCard 没按 switchTo 画线');
  assert.match(block, /view\.setSwitchLink\(/, 'showInfoCard 没调 setSwitchLink');

  // 关卡片清线
  assert.match(js, /#info-close'\)\.addEventListener\('click', \(\) => \{[\s\S]{0,200}?clearSwitchLink\(\)/,
    '关信息卡时没清连线');

  // 换图清线（不同图的坐标空间不同，旧线画上去就是乱线）
  assert.match(js, /state\.detail = resolved;[\s\S]{0,200}?view\.clearSwitchLink\(\)/,
    '换图时没清连线');
});

test('连线是黄色虚线（用户要的"黄色的虚线就行"）', () => {
  const css = read('renderer/map.css');
  const at = css.indexOf('.switch-link {');
  assert.ok(at > 0, '没有 .switch-link 样式');
  const block = css.slice(at, css.indexOf('}', at));
  assert.match(block, /stroke:\s*#facc15/, '不是黄色');
  assert.match(block, /stroke-dasharray/, '不是虚线');
  assert.match(css, /\.switch-link-ring/, '没有闸的圆圈');
  assert.match(css, /\.switch-link-bolt/, '没有闪电图标样式');
});

// ── 撤离条件（2026-11-16 用户："记得标注随机撤离点的条件" + "老加油站…是冒绿烟可撤离"）──
// 条件**不是渲染层算的**：src/extract-conditions.js 在数据加载时把 condition /
// conditionShort / isRandomExtract 写进每条 extract（三层：上游 conditions + 人工表 + 推导）。
const EC = require('../src/extract-conditions');
const COND_TABLE = require('../data/extract-conditions.json');
const CUSTOMS_ID = '56f40101d2720b2a4d8b45d6';

test('老加油站：冒绿烟才能撤，PMC / Scav 两条都标', () => {
  // 用户 2026-11-16 纠正："老加油站的条件是错误的，是冒绿烟可撤离"。
  // 真实机制是**看到绿烟升起就能走**（谁放都行），不是"PMC 自己得朝天打一发"，
  // 所以原来那条 `faction: "pmc"` 的限定也一起去掉了 —— Scav 同样要绿烟。
  const entry = COND_TABLE.maps[CUSTOMS_ID];
  for (const faction of ['pmc', 'scav']) {
    const c = EC.deriveExtractCondition({ name: '老加油站', faction }, entry);
    assert.ok(c, `${faction} 版没被标注`);
    assert.match(c.text, /绿烟|绿色信号弹/, `${faction} 版条件没写绿烟`);
    assert.strictEqual(c.random, true, `${faction} 版没标成"不保证每局可用"`);
  }
});

test('随机撤离点：条件里提到"并非每局 / 随机 / 概率"就挂 random', () => {
  const c = EC.deriveExtractCondition(
    { name: '通往军事基地的载具撤离点', conditions: '需要车辆在场并支付卢布；车辆并非每局出现' },
    null,
  );
  assert.strictEqual(c.random, true, '没识别成随机撤离点');
  assert.match(c.short, /随机/, '短标签里没有「随机」');
  // 普通撤离点不能被误标
  assert.strictEqual(EC.deriveExtractCondition({ name: '十字路口' }, null), null);
});

test('applyExtractConditions 真的把 isRandomExtract / condition 写到撤离点上', () => {
  const maps = JSON.parse(read('data/maps-dump.json')).maps;
  const stat = EC.applyExtractConditions(maps, path.join(ROOT, 'data'));
  assert.ok(stat.applied > 0, '一条条件都没标注');

  const det = maps.find((m) => m.detail && m.detail.key === 'customs').detail;
  const gas = det.extracts.filter((e) => e.name === '老加油站');
  assert.ok(gas.length >= 1, '海关没有老加油站，测试前提不成立');
  for (const e of gas) {
    assert.match(e.condition, /绿烟|绿色信号弹/, `${e.faction} 版条件不对`);
    assert.strictEqual(e.isRandomExtract, true, `${e.faction} 版没标随机`);
  }
  // 普通撤离点不该被标随机
  const cross = det.extracts.find((e) => e.name === '十字路口');
  assert.ok(cross && !cross.isRandomExtract, '十字路口被误标成随机撤离点');
});

test('渲染层读的是数据加载时标注好的字段，不再自己算一套', () => {
  const mv = read('renderer/common/map-view.js');
  assert.match(mv, /e\.conditionShort \? `\$\{e\.name\} · \$\{e\.conditionShort\}`/, '地图标签没拼短条件');
  assert.match(mv, /condition: e\.condition \|\| null/, '没把完整条件挂到标记上');
  assert.match(mv, /isRandomExtract: e\.isRandomExtract === true/, '没把随机标记挂到标记上');
  assert.ok(!/extractConditionOf/.test(mv), '渲染层不该自己实现一套条件推导（会和 src/extract-conditions.js 打架）');
});

test('信息卡里随机撤离点挂红色「随机」标签', () => {
  const js = read('renderer/map.js');
  assert.match(js, /isRandomExtract/, '信息卡没用到 isRandomExtract');
  assert.match(js, /tag-random/, '没有随机标签元素');
  const css = read('renderer/map.css');
  const at = css.indexOf('.tag-random');
  assert.ok(at > 0, '没有 .tag-random 样式');
  const block = css.slice(at, css.indexOf('}', at));
  assert.match(block, /#f87171|248, 113, 113/, '随机标签不是红色');
});

// ── 点闸反向画线（用户 2026-11-16："点撤离点会显示线，但是点闸不会显示线"）──
test('闸标记带上了"它能开哪些撤离点"（反向映射）', () => {
  const mv = read('renderer/common/map-view.js');
  assert.match(mv, /const switchToExtracts = new Map\(\)/, '没有建闸->撤离点的反向映射');
  assert.match(mv, /switchToExtracts\.set\(swLink\.switchName/, '正向查到的闸没记进反向映射');
  // 闸标记必须带 extractTo，否则点闸时无从画线
  const at = mv.indexOf("push('switch'");
  assert.ok(at > 0, '找不到闸标记的 push');
  const block = mv.slice(at, at + 600);
  assert.match(block, /extractTo: opens/, '闸标记没带 extractTo');
});

test('点闸时也会画线（showInfoCard 的反向分支）', () => {
  const js = read('renderer/map.js');
  assert.match(js, /Array\.isArray\(m\.extractTo\) && m\.extractTo\.length/, '没有点闸的反向分支');
  assert.match(js, /to: m\.extractTo\.map\(\(e\) => \(\{ x: e\.x, z: e\.z \}\)\)/, '反向画线没把撤离点坐标传过去');
});

test('连线支持多个目标（一个闸可能开多个撤离点）', () => {
  const mv = read('renderer/common/map-view.js');
  assert.match(mv, /Array\.isArray\(link\.to\) \? link\.to : \[link\.to\]/, 'setSwitchLink 不支持数组');
  assert.match(mv, /for \(const to of link\.to\)/, '#renderSwitchLink 没按多个目标循环');
});

test('真实数据：储备站 D-2 Power Switch 反向能找到「D-2」这个撤离点', async () => {
  const { switchTargetOf } = await import('../renderer/common/extract-switch-links.js');
  const EC = require('../src/extract-conditions');
  const maps = JSON.parse(read('data/maps-dump.json')).maps;
  EC.applyExtractConditions(maps, path.join(ROOT, 'data'));
  const det = maps.find((m) => m.detail && m.detail.key === 'reserve').detail;

  const opens = [];
  for (const e of det.extracts || []) {
    const r = switchTargetOf(det.key, e.name, det.switches, e);
    if (r && r.switchName === 'D-2 Power Switch') opens.push(e.name);
  }
  assert.ok(opens.includes('D-2'), `D-2 Power Switch 反查不到 D-2（实际：${opens.join('、') || '无'}）`);
});
