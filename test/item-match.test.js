'use strict';

/**
 * OCR 文字 → 物品 的匹配（`src/item-match.js`）。
 *
 * 规则（用户指定）：
 *   **先用第一个词搜；不是"只剩一件"就把下一个词加进来继续搜，直到只剩一件；
 *     加到最后一个词还不行（多件 / 一件都没有）就按最后一个"有效"的结果。**
 *
 * 用户报的实例：悬停 `RSP-30 反应式信号弹（红色）`，浮窗报的是**绿色**信号弹的价。
 * 因为光搜第一个词 `RSP-30` 会命中 6 件（绿/红/黄/蓝/特种黄/烟花），取第一件正好是绿色。
 * 把第二个词加进来就只剩红色那一件。
 *
 * 另外两条：
 *   - 累加时要求「每个词都出现过」，不要求连在一起 —— OCR 的词序偶尔和库里不同；
 *   - **折行的字排在最后**：第一行的词优先，后续行的词接在后面，第一行收敛不到一件时
 *     才会用到。既不吃掉信息，也不让折行位置反过来干扰判断。
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const { foldText } = require('../src/search-fold.js');
const { findItemsByText, matchItems, normalizeOcrConfusions } = require('../src/item-match.js');

const ROOT = path.join(__dirname, '..');
const DATA = path.join(ROOT, 'data', 'economy-dump.json');
const hasData = fs.existsSync(DATA);

/** 和 main.js 的 ensureEconIndex 完全一致的建索引方式 */
function buildIndex() {
  const dump = JSON.parse(fs.readFileSync(DATA, 'utf-8'));
  const idx = new Map();
  for (const it of (dump.items || [])) {
    if (!it) continue;
    for (const k of [it.name, it.short, it.nameEn, it.shortEn].filter(Boolean)) {
      const norm = foldText(k);
      if (!norm) continue;
      const arr = idx.get(norm);
      if (arr) arr.push(it); else idx.set(norm, [it]);
    }
  }
  return idx;
}

const idx = hasData ? buildIndex() : null;
const names = (text) => findItemsByText(idx, text).map((i) => i.name);
const opts = { skip: !hasData ? '没有 data/economy-dump.json' : false };

test('用户报的 RSP-30：加词后必须收敛到正确颜色', opts, () => {
  // 光第一个词会命中 6 件，而且第一件是绿色 —— 这就是"报错颜色"的根因
  const onlyBrand = names('RSP-30');
  assert.ok(onlyBrand.length > 1, `只搜 RSP-30 应该是多件，实际 ${onlyBrand.length} 件`);
  assert.strictEqual(onlyBrand[0], 'RSP-30 反应式信号弹（绿色）', '前提变了：第一件不是绿色了，这个用例要重写');

  // 加上第二个词 → 只剩一件，而且是对的
  assert.deepStrictEqual(names('RSP-30 反应式信号弹（红色）'), ['RSP-30 反应式信号弹（红色）']);
  assert.deepStrictEqual(names('RSP-30 反应式信号弹（绿色）'), ['RSP-30 反应式信号弹（绿色）']);
  assert.deepStrictEqual(names('RSP-30 反应式信号弹（烟花）'), ['RSP-30 反应式信号弹（烟花）']);
});

test('收敛不到一件时，按最后一个"有效"的结果（不是空）', opts, () => {
  const r = names('RSP-30');
  assert.strictEqual(r.length, 6, '最后有效的词（RSP-30）应该给出全部 6 种颜色');
});

test('词序和库里不同也能收敛（要求"每个词都在"，不要求连在一起）', opts, () => {
  // 库里的正名是 `ASh-12 12.7x55 突击步枪`，这里口径在前
  assert.strictEqual(names('12.7x55 ASh-12 突击步枪')[0], 'ASh-12 12.7x55 突击步枪');
  assert.strictEqual(names('ASh-12 12.7x55 突击步枪')[0], 'ASh-12 12.7x55 突击步枪');
  // 乘号 × 与字母 x 等价
  assert.strictEqual(names('12.7×55 Ash-12')[0], 'ASh-12 12.7x55 突击步枪');
});

test('折行：第二行的字排在最后，不改变第一行已经能定下来的结论', opts, () => {
  // 第一行就能定（多件里第一件是步枪），把折行的 `h-12` 接在后面不该把结果改坏
  assert.deepStrictEqual(
    findItemsByText(idx, '12.7×55 As\nh-12').map((i) => i.id),
    findItemsByText(idx, '12.7×55 As').map((i) => i.id),
    '折行续写的内容改变了匹配结果（应该只作为低优先级补充）',
  );
  assert.strictEqual(names('12.7×55 As\nh-12')[0], 'ASh-12 12.7x55 突击步枪');
});

test('常见的符号差异仍然命中（别为了修这个把那套弄坏）', opts, () => {
  assert.deepStrictEqual(names('3-[b-TG'), ['3-(b-TG) 兴奋剂注射器']);
  assert.deepStrictEqual(names('3-（b-TG）'), ['3-(b-TG) 兴奋剂注射器']);
  assert.deepStrictEqual(names('hawk 火药'), ['“Hawk”火药']);
  assert.deepStrictEqual(names('"hawk"火药'), ['“Hawk”火药']);
  assert.deepStrictEqual(names('Salewa'), ['Salewa急救包']);
  assert.deepStrictEqual(names('12.7x55毫米 PS12'), ['12.7x55毫米 PS12']);
});

test('OCR 把 O 认成 0：AK-308M-L0K护木 仍要命中 M-LOK 护木', opts, () => {
  assert.deepStrictEqual(names('AK-308M-L0K护木'), ['AK-308 M-LOK 护木']);
  assert.deepStrictEqual(names('AK-308M-LOK护木'), ['AK-308 M-LOK 护木']);
  // 数字里的 0 不能被误改：AK-308 / M700 这类还要正常
  assert.ok(names('AK-308').some((n) => n.includes('AK-308')));
});

test('空 / 无意义输入返回空，不乱给东西', opts, () => {
  assert.deepStrictEqual(findItemsByText(idx, ''), []);
  assert.deepStrictEqual(findItemsByText(idx, '   '), []);
  assert.deepStrictEqual(findItemsByText(idx, null), []);
  assert.deepStrictEqual(findItemsByText(idx, '...'), []);
  assert.deepStrictEqual(findItemsByText(idx, '完全不存在的东西xyz'), []);
  assert.deepStrictEqual(findItemsByText(null, '显卡'), [], '没有索引时不该炸');
});

test('结果按 id 去重（同名同 id 的多个 key 不能重复出现）', opts, () => {
  const ids = findItemsByText(idx, 'ASh-12').map((i) => i.id);
  assert.strictEqual(new Set(ids).size, ids.length, '有重复物品');
});

test('长名字被 OCR 拆成几段（多行）也能收敛', opts, () => {
  // PaddleOCR 会把一长串名字按视觉块拆成几行：`5.11` / `Tactical RUSH 100` / `背包（黑色）`。
  // 用户报的"只能识别到 5.11 Tactical TacTec 插板胸挂"就是只用了第一段（`5.11`）的后果。
  const want = '5.11 Tactical RUSH 100 背包（黑色）';
  assert.deepStrictEqual(names('5.11\nTactical RUSH 100\n背包（黑色）'), [want]);
  assert.deepStrictEqual(names('5.11 Tactical RUSH 100\n背包（黑色）'), [want]);
  // 只拿到第一段就没辙了（这时候本来就没有信息可判断）
  assert.ok(names('5.11').length > 1, '只有 5.11 时应该是多件');
});

test('认错一个词不该把整条结果带废（跳过它继续加词）', opts, () => {
  // `RUSH` 被认成西里尔字母 Н 的写法（长得一样）。旧逻辑里这个 0 命中的词会把
  // 后面所有词一起带废，最后退回 `5.11 Tactical` 那一大堆，取第一件 = TacTec 胸挂。
  assert.deepStrictEqual(names('5.11 Tactical RUSН 100 背包（黑色）'), ['5.11 Tactical RUSH 100 背包（黑色）']);
});

test('返回给「搜」用的短语：收敛时就是物品名，没收敛时是最后用的那组词', opts, () => {
  // 收敛 → 直接用物品名去资料库搜，稳
  assert.strictEqual(matchItems(idx, '5.11\nTactical RUSH 100\n背包（黑色）').phrase, '5.11 Tactical RUSH 100 背包（黑色）');
  assert.strictEqual(matchItems(idx, 'RSP-30 反应式信号弹（红色）').phrase, 'RSP-30 反应式信号弹（红色）');
  // 没收敛 → 用最后有效的那组词（不是 OCR 原文里那些没认全的碎片）
  assert.strictEqual(matchItems(idx, '5.11 Tactical').phrase, '5.11 Tactical');
  assert.strictEqual(matchItems(idx, '').phrase, '');
});

test('第一行太短时不能精确命中（OCR 把品牌名切成单独一行）', opts, () => {
  // 用户 2026-11-14 报的：`Ars Arma CPCMOD.1插板胸挂（A-TACS FG 迷彩）` 被 PaddleOCR
  // 按视觉块切成两行，第一行只剩 `Ars`。而 `ars` 恰好是「Fab Defense FX-KPOS ARS 枪托」
  // 的 short —— 索引里存在这个 key，旧逻辑直接精确命中，把整件东西认成那把枪托。
  const r = matchItems(idx, 'Ars\nArma CPCMOD.1插板胸挂（A-TACS FG 迷彩）');
  assert.ok(r.items.length > 0, '不该认不出');
  assert.strictEqual(r.items[0].name, 'Ars Arma CPC MOD.1 插板胸挂（A-TACS FG 迷彩）',
    '第一件必须是本体，不能是 Fab Defense FX-KPOS ARS 枪托');
  assert.ok(!r.items.some((i) => /Fab Defense FX-KPOS ARS/.test(i.name)),
    '结果里不该出现那把枪托（第一行的品牌缩写不该压过后面的完整名字）');
});

test('只有一行短名时仍精确命中（没有别的行可用，就是它）', opts, () => {
  // 只截到 `ARS` 这种场景不该被上面的修复误伤：单行没有更多信息，精确命中是对的
  assert.deepStrictEqual(names('ARS'), ['Fab Defense FX-KPOS ARS 枪托']);
});

// ── 2026-12-01：汉字异体/繁体归一（端到端实测暴露的"指鹿为马"）────────────
//
// `node tools/ocr-bench.js --stage=e2e` 里 `M18烟雾弹 （绿色）` 被 PaddleOCR 认成
// `M18煙雾弾`（煙/弾 是繁体/日文异体）。折叠不认字，整条废掉，最后按「绿色」兜底，
// 浮窗第一件给的是 `Camelbak Tri-Zip 突击背包（叶绿色）` —— 认错比认不出更糟。
test('汉字异体/繁体归一：煙→烟、弾→弹、鑰→钥', () => {
  assert.strictEqual(normalizeOcrConfusions('M18煙雾弾'), 'M18烟雾弹');
  assert.strictEqual(normalizeOcrConfusions('鑰匙'), '钥匙');
  assert.strictEqual(normalizeOcrConfusions('紅綠藍'), '红绿蓝');
  assert.strictEqual(normalizeOcrConfusions('防彈衣'), '防弹衣');
});

test('归一不能碰数字里的 0 和正常简体字', () => {
  assert.strictEqual(normalizeOcrConfusions('AK-308'), 'AK-308');
  assert.strictEqual(normalizeOcrConfusions('5.56x45'), '5.56x45');
  assert.strictEqual(normalizeOcrConfusions('M700'), 'M700');
  assert.strictEqual(normalizeOcrConfusions('烟雾弹 防弹衣'), '烟雾弹 防弹衣');
  // 字母夹 0 才修（OCR 把 O 认成 0）
  assert.strictEqual(normalizeOcrConfusions('M-L0K'), 'M-LoK');
});

test('异体字归一表本身是自洽的（等长、无自我映射、无重复）', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src', 'item-match.js'), 'utf-8');
  // 表是两段字符串拼起来的（`'…' + '…'`），两段都要读，不然只校验了一半
  const grab = (name) => {
    const m = src.match(new RegExp(`const ${name} = '([^']+)'[\\s\\S]{0,8}?\\+ '([^']+)'`));
    assert.ok(m, `${name} 没找到（拼接格式变了？）`);
    return [...m[1], ...m[2]];
  };
  const from = grab('CJK_FROM');
  const to = grab('CJK_TO');
  assert.strictEqual(from.length, to.length, 'CJK_FROM / CJK_TO 长度必须一致');
  assert.ok(from.length > 100, `映射太少（${from.length}），是不是少拼了一段`);
  const seen = new Set();
  for (let i = 0; i < from.length; i += 1) {
    assert.notStrictEqual(from[i], to[i], `第 ${i} 位是自我映射（${from[i]}），纯属浪费`);
    assert.ok(!seen.has(from[i]), `from 有重复（${from[i]}）`);
    seen.add(from[i]);
  }
});

test('端到端：OCR 认出「M18煙雾弾」也要落到那件烟雾弹上', opts, () => {
  if (!hasData) return opts.skip('缺少 economy-dump.json');
  const r = names('M18煙雾弾');
  assert.ok(r.length > 0, '异体字不该导致完全认不出');
  assert.strictEqual(r[0], 'M18烟雾弹 （绿色）', `认成了「${r[0]}」`);
});
