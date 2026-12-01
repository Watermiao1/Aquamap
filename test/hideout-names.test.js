'use strict';

/**
 * 藏身处模块中文名：主进程（OCR 浮窗）和资料库页面各有一份表，必须一致。
 *
 * 为什么要专门测：dump 里模块名是 `hideout_area_5_name` 这种占位符，可读名字全靠这张表；
 * 新赛季加了模块时，只改一边的表现是"浮窗里冒出一串英文 normalizedName"——
 * 不算崩，但很难被发现。所以这里把两份表对着比，还顺手检查 dump 里每个模块都有中文名。
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const { HIDEOUT_NAMES, hideoutName } = require('../src/hideout-names');

function libraryNames() {
  const src = fs.readFileSync(path.join(ROOT, 'renderer/library.js'), 'utf-8');
  const m = src.match(/const HIDEOUT_NAMES = (\{[\s\S]*?\n\});/);
  assert.ok(m, 'renderer/library.js 里找不到 HIDEOUT_NAMES 表（改名了要同步改这个测试）');
  // 表本身是纯对象字面量：直接求值，比手写解析靠谱
  return new Function('return (' + m[1] + ')')();
}

test('两份藏身处名字表完全一致（主进程 / 资料库页面）', () => {
  assert.deepStrictEqual(libraryNames(), HIDEOUT_NAMES);
});

test('每个名字都是非空中文，认不出来的退回原名而不是空串', () => {
  for (const [key, val] of Object.entries(HIDEOUT_NAMES)) {
    assert.ok(String(val).trim(), `${key} 的中文名是空的`);
    assert.ok(!/^[a-z0-9-]+$/.test(String(val)), `${key} 的名字还是英文：${val}`);
  }
  assert.strictEqual(hideoutName('medstation'), '医疗站');
  assert.strictEqual(hideoutName('no-such-module'), 'no-such-module');
  assert.strictEqual(hideoutName(null), '');
});

test('market-dump 里出现的每个藏身处模块都有中文名（新赛季加模块时别只改一边）', () => {
  const mkt = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/market-dump.json'), 'utf-8'));
  const modules = (mkt.hideout && mkt.hideout.modules) || [];
  assert.ok(modules.length >= 20, `藏身处模块太少（${modules.length}）`);
  const missing = modules
    .map((m) => String((m && m.normalizedName) || ''))
    .filter((n) => n && hideoutName(n) === n);
  assert.deepStrictEqual(missing, [], `这些模块缺中文名：${missing.join(', ')}`);
});
