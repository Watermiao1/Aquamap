/**
 * 钥匙只留在「钥匙」页 + OCR 查到钥匙直接落到钥匙页。
 *
 * 用户原话（2026-11-11）："钥匙信息窗口的「在资料库打开」，ocr查询钥匙，应该直接跳到
 * 资料库的「钥匙」那一部分，顺便，把所有钥匙类物品全部从「物品」移除，只留在「钥匙」"。
 *
 * 这里守四件事：
 *  1. 数据对得上：economy.keys 的 259 条，在 items 里的 types 都带 `keys`（判据就靠它）；
 *  2. 「物品」页把 types 带 keys 的跳过（不靠名字里有"钥匙"来筛）；
 *  3. `selectById` 先判钥匙 —— 原始 items 里也有这 259 条，先判 items 会把钥匙落到物品页；
 *  4. OCR 浮窗的「搜」在认到钥匙时带 `{ tab: 'keys', id }`，不是只丢一个搜索词。
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const REPO = path.join(__dirname, '..');
const read = (...p) => fs.readFileSync(path.join(REPO, ...p), 'utf8');
const dump = require(path.join(REPO, 'data', 'economy-dump.json'));

test('数据：economy.keys 的每一条在 items 里都带 types=keys（判据靠它，不靠名字）', () => {
  const keys = dump.keys || [];
  const items = dump.items || [];
  assert.ok(keys.length > 100, `钥匙只有 ${keys.length} 条，数据可能没抓全`);
  const byId = new Map(items.map((x) => [x.id, x]));
  const missing = [];
  const noType = [];
  for (const k of keys) {
    const it = byId.get(k.id);
    if (!it) { missing.push(k.name); continue; }
    if ((it.types || []).indexOf('keys') < 0) noType.push(`${k.name}(${(it.types || []).join('+') || '无 types'})`);
  }
  assert.strictEqual(missing.length, 0, `${missing.length} 把钥匙在 items 里找不到：${missing.slice(0, 5).join('、')}`);
  assert.strictEqual(noType.length, 0, `${noType.length} 把钥匙的 types 里没有 keys：${noType.slice(0, 5).join('、')}`);

  // 反过来：types 带 keys 的物品**允许**比 keys 数组多一点，但不能多太多。
  //
  // 2026-12-01 修：这里原来断言两者严格相等（注释写"实测 259/259"），但上游后来加了
  // 「Missam叉车钥匙」——types 带 keys，propsType 却不是 ItemPropertiesKey。
  // 而 keys 数组是按 propsType 收的（tools/fetch-economy.js），所以必然对不上。
  // 这个差异本身不是 bug，**bug 是界面按 types 过滤**：那件物品被物品页排除、
  // 钥匙页又没有，直接消失了。界面已经改成按 keys 的 id 集合过滤（见下面那条测试），
  // 所以这里只需守住"差异别失控"——差异变大意味着上游分类又变了，值得看一眼。
  const typed = items.filter((x) => (x.types || []).indexOf('keys') >= 0);
  const keyIdSet = new Set(keys.map((k) => k.id));
  const extra = typed.filter((x) => !keyIdSet.has(x.id));
  assert.ok(extra.length <= 3,
    `types 带 keys 但不在 keys 数组里的有 ${extra.length} 条（${extra.slice(0, 5).map((x) => x.name).join('、')}），`
    + '差异比预期大，上游分类可能又变了 —— 确认界面里这些物品没有消失');
  // 这几条虽然不在钥匙页，但必须仍在 items 里（否则物品页也没得显示）
  for (const e of extra) {
    assert.ok(byId.has(e.id), `${e.name} 既不在 keys 也不在 items，界面里会完全消失`);
  }
});

test('「物品」页跳过钥匙（按钥匙页的 id 集合，不按名字、也不只看 types）', () => {
  const src = read('renderer', 'library.js');
  const at = src.indexOf('function renderItems()');
  assert.ok(at > 0, '找不到 renderItems');
  const body = src.slice(at, at + 1600);
  // 判据必须是「钥匙页实际收录的 id」：这样"钥匙页列出的"和"物品页排除的"永远同一批。
  // 只按 types 判会漏 —— types 带 keys 但不在 keys 数组里的物品会两头都看不到
  // （2026-12-01 的 Missam叉车钥匙 就是这样消失的）。
  assert.match(body, /const keyIds = new Set\(/,
    '物品页没有按钥匙页的 id 集合过滤（会漏掉 types=keys 但不在钥匙页的物品）');
  assert.match(body, /if \(keyIds\.has\(it\.id\)\) continue;/,
    '物品页没有跳过钥匙页里的物品（钥匙会两边都出现）');
  // 别用名字筛：门卡/通行证这类"钥匙"名字里不一定有"钥匙"
  assert.doesNotMatch(body, /it\.name[^\n]*钥匙/, '物品页在按名字里的"钥匙"两个字筛，会漏门卡/通行证');
});

test('按 id 跳转先认钥匙（原始 items 里也有这 259 条）', () => {
  const src = read('renderer', 'library.js');
  const at = src.indexOf('function selectById(id)');
  assert.ok(at > 0, '找不到 selectById');
  const body = src.slice(at, at + 900);
  const iKeys = body.indexOf("(econ.keys || []).some");
  const iItems = body.indexOf("(econ.items || []).some");
  assert.ok(iKeys > 0, 'selectById 没查 keys');
  assert.ok(iItems > 0, 'selectById 没查 items');
  assert.ok(iKeys < iItems, 'selectById 还是先判 items —— 钥匙会被送到「物品」页（那页已经不列钥匙了）');
});

test('明确打开某一件时先清掉搜索词（否则那行被过滤掉，看着像跳错页）', () => {
  const src = read('renderer', 'library.js');
  const at = src.indexOf('function applyGoto(o)');
  assert.ok(at > 0, '找不到 applyGoto');
  // 窗口放宽到 2000：applyGoto 开头现在还要先应用「OCR 浮窗带来的模式」
  const body = src.slice(at, at + 2000);
  assert.match(body, /if \(o\.id\) \{\s*state\.q = '';/, 'applyGoto 带 id 时没有清搜索词');
});

test('OCR 浮窗：认到钥匙就带 { tab: "keys", id } 跳过去', () => {
  const src = read('main.js');
  // 1) payload 里带 itemId / isKey（判据走 isKeyItem：先看 keys 的 id 集合，再看 types）
  const helperAt = src.indexOf('function ocrMatchedPayload');
  assert.ok(helperAt > 0, '找不到统一的 OCR 命中 payload 构造器');
  const helper = src.slice(helperAt, helperAt + 1800);
  assert.match(helper, /itemId: it\.id,\s*isKey: isKeyItem\(it, econKeyIds\)/,
    'OCR 查价的 payload 没带 isKey / itemId，或没走 isKeyItem 判据');
  // 2) 浮窗记下 curItem（只记 id：落到钥匙页 + 选中这一把），搜索框填的是**检测出的字**
  //    用户 2026-11-11 纠正过："检测出是什么字就搜索什么 —— 检测『…办公室钥匙』后半段
  //    『办公室钥匙』，应该只搜索办公室钥匙"。之前这里填的是 p.name（认到的那把钥匙全名），
  //    等于替用户挑了物品，列表只剩一行。
  assert.match(src, /curItem = p\.isKey && p\.itemId \? \{ id: p\.itemId \} : null;/,
    '浮窗没记下"这是不是钥匙"（或者又把物品全名塞回 curItem 了）');
  // 2026-11-17：点「搜」还要带上**这次查价用的模式**（pve / regular / pvps），
  // 否则资料库用它自己上次记的模式，浮窗 PVE、进去全是 PVP 价。
  assert.match(src, /if \(curItem\) \{ window\.api\.openLibrary\(\{ tab: 'keys', id: curItem\.id, q: lastText, mode: curMode \}\); return; \}/,
    '点「搜」没有走钥匙页，或者搜索框没填检测出的字（lastText）/ 没带模式');
  assert.match(src, /window\.api\.openLibrary\(\{ q: lastText, mode: curMode \}\)/,
    '物品页的「搜」没带模式');
  assert.doesNotMatch(src, /q: curItem\.q/,
    '搜索框又用回 curItem.q 了 —— 那就是物品全名，不是检测出的字');
  assert.doesNotMatch(src, /q: p\.name/,
    '搜索框不许填 p.name（匹配到的物品全名）：用户要的是"检测出什么就搜什么"');
  // 3) 提示型浮窗（notice）要把 curItem 清掉，别把上一件的钥匙带到下一次
  assert.match(src, /lastText = '';\s*curItem = null;/, 'notice 分支没清 curItem');
});
