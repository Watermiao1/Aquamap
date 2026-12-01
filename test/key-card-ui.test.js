'use strict';

/**
 * 钥匙信息卡 / 资料库钥匙详情的排版约定。
 *
 * 用户原话（2026-11-11，一次提了五条）：
 *   "我希望，如果是同图内钥匙，点开钥匙的信息面板后，可以画一条线连接钥匙与刷新地点"
 *   "除此之外，单门钥匙不需要额外标注 用途：本图1处什么的"
 *   "钥匙锁一行也不需要"
 *   "加一个跳转 资料库「钥匙」界面的按钮"
 *   "资料库「钥匙」界面下的钥匙，先显示获取方式，再显示用途，再显示商人需求，最后是价格"
 *
 * 这几条都落在"渲染层里的一句话"上（没有可单独跑的纯函数），所以按源码断言锁住；
 * 真点一遍的验收在 tools/verify-key-card.js 与 tools/verify-library.js。
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf-8');

test('钥匙锁卡片：不写「类型: 钥匙锁」，也不写底部那行「钥匙锁 · xxx」', () => {
  const js = read('renderer/map.js');
  // 类型行只在"不是钥匙锁"时渲染 —— 卡片标题本来就是钥匙名，再写一句"类型: 钥匙锁"是废话
  assert.match(js, /m\.keyId \? '' : `<div class="row">类型:/, '「类型」行没按 keyId 跳过');
  // 底部那行原始 label（"钥匙锁 · 军事基地检查站钥匙（6x6）"）同样只对非钥匙锁保留
  assert.match(js, /m\.keyId \? '' : `<div class="row">\$\{escapeHtml\(m\.label\)\}<\/div>`/,
    '底部的「钥匙锁 · xxx」那行没按 keyId 跳过');
  // 用途行：只开一扇门的钥匙，这一行说的就是"它开它自己"，纯噪音
  assert.match(js, /const usageUse = Array\.isArray\(info\.usage\) \? info\.usage : \[\];\s*\n\s*const totalUse = usageUse\.length;\s*\n\s*if \(totalUse > 1\) \{/,
    '「用途: 本图 N 处」应该只在多门（totalUse > 1）时显示');
});

test('钥匙锁卡片：有「在资料库中打开」按钮，点了落到钥匙页、选中这把、并把名字填进搜索框', () => {
  const js = read('renderer/map.js');
  assert.match(js, /function keyLibBtn\(/, '缺少 keyLibBtn');
  assert.match(js, /data-open-library="\$\{escapeHtml\(keyId\)\}"/, '按钮没带 keyId');
  // 用户原话："「在资料库中打开」同理" —— 和 OCR 浮窗的「搜」一个行为：
  // 落页 + 选中 + 把钥匙名填进搜索框（keyInfo 返回的 economy 名字，不是地图数据那份）
  assert.match(js, /data-open-name="\$\{escapeHtml\(keyName\)\}"/, '按钮没带钥匙名（搜索框会被留空）');
  assert.match(js, /api\.openLibrary\(keyName \? \{ tab: 'keys', id: keyId, q: keyName \} : \{ tab: 'keys', id: keyId \}\)/,
    '点了没把名字一起交给资料库（只落页不填搜索框）');
  // 资料库那边靠 applyGoto 的 tab + id + q 落到详情并填搜索框
  const lib = read('renderer/library.js');
  assert.ok(/function applyGoto\(o\)/.test(lib) && /if \(o\.id\) selectById\(o\.id\)/.test(lib),
    'applyGoto 没处理 id');
  // 名字必须来自 keyInfo（economy 那份），否则和资料库列表的名字差一个引号就筛出 0 行
  const main = read('main.js');
  assert.match(main, /name: \(item && item\.name\) \|\| null,/, 'keyInfo 没返回钥匙名');
  const css = read('renderer/map.css');
  assert.ok(css.includes('.info-card .key-lib'), '缺少 .key-lib 样式');
});

test('钥匙连线：只连同图的刷新点，画在覆盖层里且随卡片/换图撤掉', () => {
  const map = read('renderer/map.js');
  assert.match(map, /function keyLinkFor\(/, '缺少 keyLinkFor');
  assert.match(map, /view\.setKeyLink\(keyLinkFor\(info, m\)\)/, 'fillKeyAcq 没画连线');
  // 只连同图：跨图连过去会是一条穿出地图边界的线
  const fn = map.slice(map.indexOf('function keyLinkFor('), map.indexOf('function keyLibBtn('));
  assert.ok(/mapId === curId/.test(fn), 'keyLinkFor 没按当前地图过滤');
  assert.ok(/slice\(0, 8\)/.test(fn), '刷新点太多时要截断（最多 8 条线）');
  // 关卡片 / 换卡（点别的标记、点任务点）都要撤
  assert.ok((map.match(/view\.clearKeyLink\(\)/g) || []).length >= 2, '关卡片与换卡都要撤连线');

  const mv = read('renderer/common/map-view.js');
  assert.match(mv, /setKeyLink\(link\)/, 'map-view 没有 setKeyLink');
  assert.match(mv, /#renderKeyLink\(\)/, '缺少 #renderKeyLink');
  assert.match(mv, /this\.#renderKeyLink\(\);/, '#renderOverlay 没调 #renderKeyLink');
  // 换 svg 后缓存必须失效（否则只会去改已经脱离文档的旧节点 —— 右键标点踩过同一个坑）
  const reset = mv.slice(mv.indexOf('  #resetOverlay() {'));
  assert.ok(reset.slice(0, reset.indexOf('\n  }')).includes('this.keyLinkRef = null'),
    '#resetOverlay 没让钥匙连线的缓存失效');
  // 连线是按图算的，换图要清
  const setMap = mv.slice(mv.indexOf('  async setMap('));
  assert.ok(setMap.slice(0, 900).includes('this.keyLink = null'), '换图没清钥匙连线');
  // 同一把钥匙在拖动/缩放时只改坐标，不重建节点
  assert.ok(/if \(this\.keyLinkRef !== link\) \{/.test(mv), '连线应该按引用判断要不要重建');
  const css = read('renderer/map.css');
  for (const c of ['.key-link', '.key-link-dot', '.key-link-door']) {
    assert.ok(css.includes(c), '缺少样式 ' + c);
  }
});

test('资料库钥匙详情：获取方式在最前，价格在最后', () => {
  const lib = read('renderer/library.js');
  const fn = lib.slice(lib.indexOf('function keyExtraHtml('), lib.indexOf('function fmtCoord('));
  const iGet = fn.indexOf('<h4>获取方式</h4>');
  const iUse = fn.indexOf("'<h4>使用位置");
  const iNeed = fn.indexOf("'<h4>商人需求</h4>'");
  assert.ok(iGet >= 0, '缺少「获取方式」标题');
  assert.ok(iUse > iGet, '「使用位置」应该排在「获取方式」后面');
  assert.ok(iNeed > iUse, '「商人需求」应该排在「使用位置」后面');
  // 价格（跳蚤市场 / 各商人收购价）由 showKeyDetail 接在 #key-extra 之后 —— 天然是最后一节
  const detail = lib.slice(lib.indexOf('function showKeyDetail('), lib.indexOf('function loadKeyExtra('));
  const iExtra = detail.indexOf('<div id="key-extra">');
  const iFlea = detail.indexOf("'<h4>跳蚤市场（'");
  assert.ok(iExtra > 0 && iFlea > iExtra, '价格应该排在 #key-extra 之后');
});

test('三个来源都没有的钥匙：不标点，写「随机刷出」并说明去哪摸（卡片 + 资料库）', () => {
  // 用户 2026-11-15："如果上方三个都没有，只会在容器内随机刷出的话，就写随机刷出"，
  // 并且"资料库里面的排列方式也要跟信息卡一样"。
  const map = read('renderer/map.js');
  const at = map.indexOf('function keyAcqHtml(');
  const card = map.slice(at, map.indexOf('\nfunction spotBtn(', at));
  // 2026-11-15：加了「人工补的固定文案」分支（KEY_ACQUIRE_NOTES），所以条件多了个 !note 的排除
  assert.match(card, /else if \(!rows\.length && !\(info\.acquire && info\.acquire\.note\)\)/, '卡片没处理"三个来源都没有"的情况');
  assert.match(card, /chanceSpotsText\(info\.chanceSpots\)/, '卡片没写「随机刷出」那句');
  // 这一支里不许出现点位按钮（标了就是骗人）
  const branch = card.slice(card.indexOf('else if (!rows.length && !(info.acquire && info.acquire.note))'));
  assert.doesNotMatch(branch.slice(0, 300), /spotBtn\(|data-spot-x/, '「随机刷出」这一支不该画点位按钮');

  const lib = read('renderer/library.js');
  const atLib = lib.indexOf('function keyExtraHtml(');
  const detail = lib.slice(atLib, lib.indexOf('function fmtCoord(', atLib));
  assert.match(detail, /chanceSpotsText\(info\.chanceSpots\)/, '资料库没写「随机刷出」那句');
  assert.match(detail, /<h4>固定位置刷新/, '资料库没有「固定位置刷新」这一节（要并进获取方式）');
  assert.ok(!/地图内刷新点/.test(detail), '资料库还留着旧的「地图内刷新点」标题');

  return import('../renderer/common/key-chance.js').then(({ chanceSpotsText }) => {
    const t = chanceSpotsText([{ mapName: '塔科夫街区', itemCount: 71 }, { mapName: '塔科夫街区', itemCount: 94 }]);
    assert.strictEqual(t, '随机刷出：塔科夫街区 · 2 处高价值战利品点（每处 71~94 件物品随机）');
    assert.match(chanceSpotsText([]), /^随机刷出（只在容器里摸到/, '没有泛刷点时的兜底文案不对');
  });
});

test('主进程把 lootChance 一起交给渲染层（不然两处都拿不到这个标记）', () => {
  const main = read('main.js');
  assert.match(main, /lootChance: !!\(keySpawnChance && keySpawnChance\.has\(id\)\)/,
    'keyInfo 没返回 lootChance');
  assert.match(main, /buildKeySpawnResult\(/, 'main.js 没用带 chance 的那个构造函数');
  assert.match(main, /keySpawnChance = built\.chance/, 'chance 集合没存下来');
});

test('钥匙有多个用途：用途行右边有箭头，点一下切到下一处（同图聚焦 / 跨图切图并重开卡片）', () => {
  // 用户原话（2026-11-11）："如果钥匙有多个用途，可以加一个箭头，切换到下一个地点"。
  const map = read('renderer/map.js');
  const at = map.indexOf('function keyAcqHtml(');
  const card = map.slice(at, map.indexOf('\nfunction spotBtn(', at));
  // 行尾箭头：索引藏在 data 里，文字那行写清"第几处 / 共几处 / 哪张图的哪种锁"
  assert.match(card, /class="key-use-next" data-use-next="\$\{useIdx\}"/, '用途行没有箭头按钮');
  assert.match(card, /第 \$\{useIdx \+ 1\}\/\$\{totalUse\} 处 · \$\{escapeHtml\(useWhereText\(/, '没写"第 n/K 处"');
  assert.match(card, /const useIdx = currentUseIndex\(usageUse, curId, m\);/, '没用 currentUseIndex 定位当前在第几处');

  // 点一下 = 前进一格，到尾巴回第 0 格
  assert.match(map, /const next = Number\.isFinite\(at\) \? \(at \+ 1\) % list\.length : 0;/,
    '箭头没做"下一处 / 到头回到第一处"');
  assert.match(map, /jumpToUsage\(list, next, info, m\);/, '箭头没调 jumpToUsage');

  // 当前在第几处按坐标反推（卡片会重画，存索引会错位）
  assert.match(map, /function currentUseIndex\(usage, curId, m\)/, '缺少 currentUseIndex');
  assert.match(map, /if \(best >= 0 && bestD <= 2\) return best;/, '同图匹配没用"2 米内算同一扇门"');
  assert.match(map, /const firstHere = usage\.findIndex\(/, '本图没匹配时没退到本图第一条');

  // 同图：聚焦 + 把卡片重画成那一扇门（坐标/楼层得跟着走）
  assert.match(map, /function jumpToUsage\(list, idx, info, from\)/, '缺少 jumpToUsage');
  assert.match(map, /focusWorld\(x, z\);\s*\n\s*showInfoCard\(marker, info\);/, '同图切换没重画卡片');
  // 跨图：记下待重开的锁，交给 applyPendingKeyCard（图装好之后才办得到）
  assert.match(map, /pendingKeyCard = \{ mapId: u\.mapId, keyId, x, z, name: keyName/, '跨图没记 pendingKeyCard');
  assert.match(map, /if \(api\.gotoMap\) api\.gotoMap\(\{ id: u\.mapId, x, z \}\);\s*\n\s*\}/, '跨图没切图');
  assert.match(map, /applyPendingFocus\(\);\s*\n\s*\/\/ 1b2\)[\s\S]{0,120}?applyPendingKeyCard\(\);/,
    '新图装好后没调 applyPendingKeyCard（卡片会留在上一张图那扇门上）');
  // 重画时不闪"正在查这把钥匙的获取方式…"
  assert.match(map, /if \(m\.keyId\) fillKeyAcq\(card, m, preInfo\);/, 'showInfoCard 没把 preInfo 传下去');
  assert.match(map, /let info = preInfo \|\| null;\s*\n\s*if \(!info\) \{/, 'fillKeyAcq 没走预取的 info');

  // 标记查询：要拿到带 y / 锁类型的完整标记，不能拿 usage 里的 x/z 硬拼
  const mv = read('renderer/common/map-view.js');
  assert.match(mv, /lockMarkerAt\(keyId, x, z\) \{/, 'map-view 没有 lockMarkerAt');
  assert.match(mv, /if \(m\.group !== 'lock' \|\| m\.keyId !== keyId\) continue;/, 'lockMarkerAt 没按钥匙 id 过滤');
  assert.match(mv, /return bestD <= 2 \? best : null;/, 'lockMarkerAt 没有距离上限');

  const css = read('renderer/map.css');
  for (const c of ['.info-card .key-use', '.info-card .key-use-next', '.info-card .key-use-now']) {
    assert.ok(css.includes(c), '缺少样式 ' + c);
  }
});
