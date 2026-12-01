'use strict';

/**
 * 每图缩放倍率的存储（localStorage 封装）—— 纯逻辑单测。
 *
 * 要守住的行为：
 *   - 没记录 / 记录坏了 / 值为 0 或负数 -> 返回 null（调用方走整图适配）；
 *   - 写入会被钳制到 [0.01, 60]（和 map-view 的缩放钳制一致）；
 *   - storage 抛异常（隐私模式、配额满）不能让界面崩，只是记不住。
 */

const test = require('node:test');
const assert = require('node:assert');

const load = () => import('../renderer/common/map-scale-store.js');

function fakeStorage(init = {}) {
  const map = new Map(Object.entries(init));
  return {
    map,
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)); },
  };
}

test('按 id 读写，互不干扰', async () => {
  const { createScaleStore } = await load();
  const s = createScaleStore(fakeStorage());
  assert.strictEqual(s.get('factory'), null);
  s.set('factory', 2.5);
  s.set('customs', 0.4);
  assert.strictEqual(s.get('factory'), 2.5);
  assert.strictEqual(s.get('customs'), 0.4);
  assert.deepStrictEqual(s.all(), { factory: 2.5, customs: 0.4 });
});

test('值会被钳制到 [0.01, 60]', async () => {
  const { createScaleStore } = await load();
  const s = createScaleStore(fakeStorage());
  s.set('a', 999);
  assert.strictEqual(s.get('a'), 60);
  s.set('b', 0.0001);
  assert.strictEqual(s.get('b'), 0.01);
});

test('坏值 / 空值一律返回 null（让调用方去整图适配）', async () => {
  const { createScaleStore } = await load();
  const s = createScaleStore(fakeStorage({ 'mapScales.v1': '{"a":"abc","b":0,"c":-3,"d":null}' }));
  for (const id of ['a', 'b', 'c', 'd', 'nope', '']) assert.strictEqual(s.get(id), null, `${id} 应该返回 null`);
  // 整份 JSON 坏掉也不能抛
  const bad = createScaleStore(fakeStorage({ 'mapScales.v1': '{not json' }));
  assert.strictEqual(bad.get('a'), null);
});

test('storage 抛异常时不影响使用', async () => {
  const { createScaleStore } = await load();
  const boom = { getItem() { throw new Error('denied'); }, setItem() { throw new Error('quota'); } };
  const s = createScaleStore(boom);
  assert.strictEqual(s.get('a'), null);
  assert.doesNotThrow(() => s.set('a', 1));
});

test('值没变不重复写（拖动地图时 emitView 会高频触发）', async () => {
  const { createScaleStore } = await load();
  const st = fakeStorage();
  let writes = 0;
  const orig = st.setItem;
  st.setItem = (k, v) => { writes++; orig(k, v); };
  const s = createScaleStore(st);
  s.set('factory', 2);
  s.set('factory', 2);
  s.set('factory', 2);
  assert.strictEqual(writes, 1, `重复写入了 ${writes} 次`);
});
