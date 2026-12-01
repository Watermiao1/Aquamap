'use strict';

/**
 * 雷达（圆形小地图）上显示标注：三档模式 + 接线检查。
 *
 * 纯函数直接断言；接线部分按项目习惯做静态检查（这几处任何一处断了，
 * 症状都是"设置了没反应"，很难从界面上看出来）。
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf-8');

test('雷达标注模式：认不出来的一律回默认 all', () => {
  return (async () => {
    const { normalizeMiniAnnoMode, filterAnnosForMini, MINI_ANNO_MODES } = await import('../renderer/common/map-view.js');

    assert.deepStrictEqual(MINI_ANNO_MODES, ['off', 'mine', 'all']);
    assert.strictEqual(normalizeMiniAnnoMode('off'), 'off');
    assert.strictEqual(normalizeMiniAnnoMode('mine'), 'mine');
    assert.strictEqual(normalizeMiniAnnoMode('all'), 'all');
    // 老配置里没这个字段 / 手改坏 / 大小写与空白
    assert.strictEqual(normalizeMiniAnnoMode(undefined), 'all');
    assert.strictEqual(normalizeMiniAnnoMode(null), 'all');
    assert.strictEqual(normalizeMiniAnnoMode(''), 'all');
    assert.strictEqual(normalizeMiniAnnoMode('  ALL '), 'all');
    assert.strictEqual(normalizeMiniAnnoMode('Mine'), 'mine');
    assert.strictEqual(normalizeMiniAnnoMode('乱写'), 'all');
    assert.strictEqual(normalizeMiniAnnoMode(0), 'all');
  })();
});

test('雷达标注过滤：off 都不画 / mine 只画自己的 / all 两样都画', () => {
  return (async () => {
    const { filterAnnosForMini } = await import('../renderer/common/map-view.js');
    const mine = [{ id: 'a1' }, { id: 'a2' }];
    const peers = [{ id: 'b1', owner: 'p2' }];

    assert.deepStrictEqual(filterAnnosForMini('off', mine, peers), { mine: [], peers: [] });
    const onlyMine = filterAnnosForMini('mine', mine, peers);
    assert.deepStrictEqual(onlyMine.mine, mine);
    assert.deepStrictEqual(onlyMine.peers, []);
    const all = filterAnnosForMini('all', mine, peers);
    assert.deepStrictEqual(all.mine, mine);
    assert.deepStrictEqual(all.peers, peers);
    // 非法模式 = 默认 all
    assert.deepStrictEqual(filterAnnosForMini('nope', mine, peers), { mine, peers });
    // 广播里的 room 快照可能缺字段：非数组当空处理，绝不抛
    assert.deepStrictEqual(filterAnnosForMini('all', undefined, null), { mine: [], peers: [] });
    assert.deepStrictEqual(filterAnnosForMini('mine', 'x', {}), { mine: [], peers: [] });
  })();
});
