'use strict';

/**
 * 「截图添加任务」的匹配逻辑。
 *
 * 用户的原话：
 *   「截的图使用 ocr 检测左半侧，如果匹配到了对应的任务，则勾选，
 *     但是存在部分名称很相似的任务，比如惩罚者-2 惩罚者-3，需要仔细分辨」
 *
 * 所以这组测试的重点不是"能认出多少"，而是"绝不能认错"：
 *   - 惩罚者 - 2 / - 3 这种只差一个数字的，必须靠数字精确区分；
 *   - 数字对不上（OCR 读错）时不许猜，要进"存疑"让用户自己看；
 *   - 一行里带等级/目标数量的（"湿活 - 1 击杀 3 个 PMC"）要能认出湿活 - 1。
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const {
  buildQuestIndex, matchQuestLines, matchLine, similarity, splitTrailingNum, leftHalfBox,
} = require('../src/quest-shot.js');

const dump = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'quests-dump.json'), 'utf8'));
const index = buildQuestIndex(dump.tasks);

const names = (r) => r.matched.map((m) => m.name).sort();

test('拆结尾数字：横杠/空格不影响，OCR 少个横杠也能对上', () => {
  assert.deepStrictEqual(splitTrailingNum('惩罚者-3'), { stem: '惩罚者', num: '3' });
  assert.deepStrictEqual(splitTrailingNum('惩罚者3'), { stem: '惩罚者', num: '3' });
  assert.deepStrictEqual(splitTrailingNum('医疗隐私-2'), { stem: '医疗隐私', num: '2' });
  assert.deepStrictEqual(splitTrailingNum('新手上路'), { stem: '新手上路', num: null });
});

test('相似度：只差一个数字的必须接近但不等于 1', () => {
  const s = similarity('惩罚者-2', '惩罚者-3');
  assert.ok(s > 0.5 && s < 1, `惩罚者-2 vs -3 的相似度应该 <1（否则会互相串）: ${s}`);
  assert.strictEqual(similarity('新手上路', '新手上路'), 1);
});

test('惩罚者系列：靠数字精确区分，一个不多一个不少', () => {
  const r = matchQuestLines(['惩 罚 者 - 3', '惩罚者-2', '惩罚者-6'], index);
  assert.deepStrictEqual(names(r), ['惩罚者 - 2', '惩罚者 - 3', '惩罚者 - 6']);
  assert.strictEqual(r.ambiguous.length, 0, '数字都对得上，不该有存疑');
});

test('OCR 把横杠读丢（惩罚者3）也能对，但只勾那一个', () => {
  const r = matchQuestLines(['惩罚者3'], index);
  assert.deepStrictEqual(names(r), ['惩罚者 - 3']);
});

test('数字对不上时不猜：全部候选进存疑，一个都不勾', () => {
  const r = matchQuestLines(['惩罚者-7'], index);
  assert.deepStrictEqual(names(r), [], '不存在 -7，绝不能瞎勾一个');
  assert.strictEqual(r.ambiguous.length, 1);
  const cands = r.ambiguous[0].candidates.map((c) => c.name);
  assert.ok(cands.length >= 6, `应该把惩罚者 1~6 都列出来让用户挑: ${cands.join('/')}`);
  assert.ok(cands.includes('惩罚者 - 2') && cands.includes('惩罚者 - 3'));
});

test('整行带目标描述也能认出任务（游戏 UI 一行里常混着别的字）', () => {
  const r = matchQuestLines(['湿活 - 1  击杀 3 个 PMC'], index);
  assert.deepStrictEqual(names(r), ['湿活 - 1']);
});

test('中文一字一空格（OCR 常见）不影响匹配', () => {
  const r = matchQuestLines(['新 手 上 路', '快 车 初 体 验'], index);
  assert.deepStrictEqual(names(r), ['快车初体验', '新手上路'].sort());
});

test('同一任务出现在多张截图里只算一次', () => {
  const r = matchQuestLines(['新手上路', '新手 上路', '新手上路'], index);
  assert.strictEqual(r.matched.length, 1);
});

test('纯噪音（界面词/数字/空行）不会被当成任务', () => {
  const r = matchQuestLines(['任务', '进行中', '123', '', '   ', '目标', '奖励'], index);
  assert.deepStrictEqual(names(r), []);
  assert.ok(r.unmatched >= 4, `噪音行应该记成未识别: ${r.unmatched}`);
});

test('全量任务名都能被自己精确命中（名字没写错就一定认得出，或明确列为存疑）', () => {
  const all = dump.tasks.filter((t) => t.name).map((t) => t.name);
  const r = matchQuestLines(all, index);
  const seen = new Set(r.matched.map((m) => m.name));
  // 数据里有 9 组同名任务（比如「新起点」在 lv25/30/35/40 各一个）——
  // 名字完全一样，OCR 再准也分不出是哪一个，所以它们只能进"存疑"，绝不瞎勾。
  for (const a of r.ambiguous) for (const c of a.candidates) seen.add(c.name);
  const missing = [...new Set(all)].filter((n) => !seen.has(n));
  assert.deepStrictEqual(missing, [], '有任务连自己的名字都匹配不上');
});

test('同名任务（新起点 ×4）不会瞎勾，只会列成存疑', () => {
  const r = matchQuestLines(['新起点'], index);
  assert.deepStrictEqual(names(r), [], '同名任务无法区分，不许勾');
  assert.strictEqual(r.ambiguous.length, 1);
  assert.ok(r.ambiguous[0].candidates.length >= 2, '应该把同名的那几个都列出来');
  assert.ok(r.ambiguous[0].candidates.every((c) => c.name === '新起点'));
});

test('折叠规则和搜索一致：全角/括号/引号不影响', () => {
  const withBrackets = dump.tasks.find((t) => /[（(]/.test(t.name));
  if (!withBrackets) return; // 数据里没有就跳过
  const folded = withBrackets.name.replace(/[（(]/g, '【').replace(/[）)]/g, '】');
  const r = matchLine(folded, index);
  assert.ok(r && r.kind === 'hit', `${folded} 应该能认出 ${withBrackets.name}`);
});

test('左半侧区域：宽取一半、高不变', () => {
  assert.deepStrictEqual(leftHalfBox(2560, 1440), { x: 0, y: 0, w: 1280, h: 1440 });
  assert.deepStrictEqual(leftHalfBox(1920, 1080), { x: 0, y: 0, w: 960, h: 1080 });
  // 奇怪的尺寸也不能算出 0 宽
  assert.strictEqual(leftHalfBox(1, 1).w, 1);
});
