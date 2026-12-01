'use strict';

/**
 * 剧情路线分支：原站用 preview_choices 重新渲染，本地把每个选择组合抓成
 * data/storylines-branches.json 的 variants，渲染层按 story.choices 选变体。
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf-8');
const dump = JSON.parse(read('data/storylines-branches.json'));

test('门票有 4 个结局 × 2 个前置抉择的完整分支', () => {
  const ticket = dump.variants['68da33fe00868edcb6025ac4'];
  assert.ok(Array.isArray(ticket), '门票没有 variants');
  assert.ok(ticket.length >= 13, `门票变体只有 ${ticket.length} 个`);
  const counts = ticket.map((v) => v.steps.length);
  assert.ok(Math.max(...counts) >= 60, '门票分支步骤没有到 60 步');
  assert.ok(ticket.some((v) => Object.keys(v.when).length === 0), '没有默认变体兜底');
  // 用户可能只在门票里选结局，不先选陨落星辰的前置；必须有只带 1 个条件的变体。
  assert.ok(ticket.some((v) => Object.keys(v.when).length === 1
    && v.when['68da33fe00868edcb6025ac4:choice:case_choice2'] === 'Savior'), '缺少只选结局的分支');
});

test('分支攻略截图都有本地文件', () => {
  const missing = [];
  for (const variants of Object.values(dump.variants)) {
    for (const v of variants) {
      for (const s of v.steps || []) {
        for (const rel of s.images || []) {
          if (!fs.existsSync(path.join(ROOT, 'data', rel))) missing.push(rel);
        }
      }
    }
  }
  assert.deepStrictEqual(missing, [], `分支截图缺失：${missing.slice(0, 5).join(', ')}`);
});

test('渲染层按 choices 选变体，并用变体步骤渲染', () => {
  const js = read('renderer/map.js');
  assert.match(js, /storylines-branches\.json/, '没有加载分支文件');
  assert.match(js, /function storyVariantFor\(sl\)/, '没有选变体函数');
  assert.match(js, /function storyVisibleSteps\(sl\)/, '没有可见步骤函数');
  assert.match(js, /const visibleSteps = storyVisibleSteps\(sl\)/, '渲染没用变体步骤');
  assert.match(js, /story\.choices\[k\] !== want/, '变体条件没跟 choices 比');
  assert.match(js, /renderStorySteps\(sl\);\s*\n\s*\}\);/, '选择后没重画步骤');
});
