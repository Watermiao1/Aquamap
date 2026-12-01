'use strict';

/**
 * 搜索的文本折叠（括号/引号/全角/空格统一）。
 *
 * 用户报的两条：
 *   1. 搜 `hawk` 找不到「“Hawk”火药」（数据里是中文引号 + 没有空格）；
 *   2. 搜 `3-[b-TG` 找不到「3-(b-TG) 兴奋剂注射器」（方括号 vs 圆括号）。
 *
 * 修法：查询串和文本都过 foldText（NFKC → 小写 → 去掉括号/引号/空白），
 * 于是 `3-[b-TG` / `3-(b-TG)` / `３－（ｂ－ＴＧ）` 折叠后都是 `3-b-tg`。
 *
 * 重点：主进程（CJS）和渲染层（ESM）各有一份实现，**必须逐字等价** ——
 * 这里拿同一批字符串对比两边输出，改一边忘另一边会立刻失败。
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf-8');
const { foldText: foldCjs } = require('../src/search-fold.js');

// 渲染层那份是 ESM，用动态 import 拿
const loadEsm = () => import('../renderer/common/search-fold.js');

const CORPUS = [
  '“Hawk”火药', '"Hawk" 火药', 'hawk 火药', 'HAWK', 'ｈａｗｋ',
  '3-(b-TG) 兴奋剂注射器', '3-[b-TG', '3-（b-TG）', '３－（ｂ－ＴＧ）',
  'Blackhawk! Commando胸挂（Desert Tan）', '【测试】物品', '《地图》', '「引用」',
  '〔方括号〕', '〈尖括号〉', 'SwampFox Trihawk 棱镜式瞄准镜 3x30',
  '12.7×55', '12.7x55', '１２.７×５５', '2×4 倍镜',
  '', '   ', null, undefined, 'a b\tc\n', 'ＡＢＣ１２３',
];

test('主进程与渲染层的 foldText 输出完全一致', async () => {
  const { foldText: foldEsm } = await loadEsm();
  for (const s of CORPUS) {
    assert.strictEqual(foldEsm(s), foldCjs(s), `两边不一致：${JSON.stringify(s)}`);
  }
});

test('折叠规则：NFKC + 小写 + 去掉括号/引号/空白/连字符/点/间隔号', async () => {
  const { foldText } = await loadEsm();
  assert.strictEqual(foldText('“Hawk”火药'), 'hawk火药');
  assert.strictEqual(foldText('3-(b-TG) 兴奋剂注射器'), '3btg兴奋剂注射器');
  assert.strictEqual(foldText('３－（ｂ－ＴＧ）'), '3btg');
  assert.strictEqual(foldText('ＡＢＣ'), 'abc');
  // 连字符也去掉（用户 2026-11-26）：OCR 经常漏掉或认错短横，两边折叠一致才能对上
  assert.strictEqual(foldText('b-TG'), 'btg');
  assert.strictEqual(foldText('AK-74'), 'ak74');
  // 点 / 间隔号同样去掉
  assert.strictEqual(foldText('7.62'), '762');
  assert.strictEqual(foldText('5·45'), '545');
  // 乘号归一成字母 x：OCR 常把 x 读成 ×，数据里是 12.7x55
  assert.strictEqual(foldText('12.7×55'), '127x55');
  assert.strictEqual(foldText('12.7✕55'), '127x55');
  assert.strictEqual(foldText('１２.７×５５'), '127x55', '全角 + 乘号要一起归一');
  assert.strictEqual(foldText(null), '');
});

test('用户报的两条查询都能命中（拿真实数据跑）', async () => {
  const { foldText } = await loadEsm();
  const econ = JSON.parse(read('data/economy-dump.json'));
  const items = econ.items || [];
  // 和 renderItems() 一样的字段集合
  const find = (query) => {
    const q = foldText(query);
    return items.filter((it) => [it.name, it.short, it.id, it.nameEn, it.shortEn]
      .some((f) => foldText(f).indexOf(q) >= 0));
  };
  const hawk = find('hawk').map((i) => i.name);
  assert.ok(hawk.some((n) => n.includes('火药')), `搜 hawk 没命中火药：${hawk.slice(0, 5).join(' / ')}`);
  // 带空格的写法（玩家很自然会这么打）
  assert.ok(find('hawk 火药').some((i) => i.name.includes('火药')), '搜「hawk 火药」没命中');
  // 带引号的写法（ASCII 引号 vs 数据里的中文引号）
  assert.ok(find('"hawk"火药').some((i) => i.name.includes('火药')), '搜「"hawk"火药」没命中');
  // 方括号 vs 圆括号
  const tg = find('3-[b-TG').map((i) => i.name);
  assert.ok(tg.some((n) => n.startsWith('3-(b-TG)')), `搜 3-[b-TG 没命中：${tg.slice(0, 5).join(' / ')}`);
  // 全角输入
  assert.ok(find('３－（ｂ－ＴＧ）').some((n) => n.name.startsWith('3-(b-TG)')), '全角输入没命中');
});

test('资料库接线：搜索一律走 foldText', () => {
  const js = read('renderer/library.js');
  assert.match(js, /import \{ foldText \} from '\.\/common\/search-fold\.js'/, 'library.js 没引入 foldText');
  // 查询串拆成"折叠后的词数组"，matchText 要求每个词都出现
  assert.match(js, /function queryTokens\(raw\) \{/, '没有 queryTokens（多词查询）');
  assert.match(js, /for \(const w of q\) if \(t\.indexOf\(w\) < 0\) return false;/, 'matchText 没做"每个词都要命中"');
  assert.match(js, /const t = foldText\(text\);/, 'matchText 没折叠文本');
  // 每个页签的查询串都要拆词（漏一个页签就会出现"这个页签搜不到"）
  const folded = (js.match(/const q = queryTokens\(state\.q\);/g) || []).length;
  assert.ok(folded >= 13, `只有 ${folded} 个页签拆了查询串`);
  assert.ok(!/const q = foldText\(state\.q\)/.test(js), '还有页签在用"整串"查询（多词搜不到）');
  assert.ok(!/state\.q\.trim\(\)\.toLowerCase\(\)/.test(js), '还有页签在用老的 toLowerCase 查询串');
});

test('主进程接线：OCR 查价索引也折叠', () => {
  const main = read('main.js');
  assert.match(main, /const \{ foldText \} = require\('\.\/src\/search-fold'\)/, 'main.js 没引入 foldText');
  // 索引的构建挪到 src/econ-index.js（纯函数，好测），main.js 只负责调用 + 接住结果
  // 2026-11-23 起：建索引在 worker 里（src/econ-worker.js），主进程只接结果
  const worker = read('src/econ-worker.js');
  assert.match(worker, /const built = buildEconIndex\(dump\);/, 'worker 没走 buildEconIndex');
  assert.match(worker, /built: \{ byText: built\.byText, byId: built\.byId, keyIds: built\.keyIds \}/, 'worker 没把折叠后的索引交出去');
  const idxBlock = main.slice(main.indexOf('function warmEconIndex('), main.indexOf('function findItemsByText'));
  assert.match(idxBlock, /econByText = msg\.built\.byText;/, 'main.js 没接住 worker 的索引');
  // 索引 key 折叠：挪到 econ-index.js 之后仍必须折叠
  const econ = read('src/econ-index.js');
  assert.match(econ, /const norm = foldText\(raw\);/, 'OCR 索引的 key 没折叠');
  assert.match(econ, /require\('\.\/search-fold\.js'\)/, 'econ-index.js 没引入 foldText');
  // OCR 文本折叠：匹配规则已经抽到 src/item-match.js（纯函数，好测），那边必须折叠
  const match = read('src/item-match.js');
  assert.match(match, /const q = foldText\(normalizeOcrConfusions\(t\)\);/, 'OCR 分词没折叠');
  assert.match(match, /const whole = foldText\(firstLine\);/, 'OCR 整行没折叠');
  // main.js 那边只负责把索引交出去（必须用 matchItems：它返回 { items, phrase }，
  // findItemsByText 只返回数组，用错了查价会在 items.length 处抛错）
  assert.match(main, /return matchItems\(econByText, text\);/, 'main.js 没把索引交给 item-match');
});
