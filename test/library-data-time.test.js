'use strict';

/**
 * 资料库右上角的「数据时间」。
 *
 * 用户 2026-11-30：「应该十分钟更新一次资料库，我看现在没更新」——
 * 其实数据每 10 分钟都在刷（日志里 `自动更新：完成`），是**显示的那个时间不动**。
 *
 * 原因：`upstreamDataTime()` 取的是"第一条带 updated 的价格记录"，而那可能是个冷门物品，
 * 挂单时间几天不变。实测同一份 economy-dump：fetchedAt 08:52、最新 updated 08:48、
 * 第一条只有 08:18 —— 差半小时，而且下次刷新大概率还是 08:18。
 *
 * 现在取**所有记录里最新的那条**。
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const SRC = fs.readFileSync(path.join(ROOT, 'renderer', 'library.js'), 'utf-8');

/** 把 upstreamDataTime 及其缓存变量抠出来，在一个假的 state 上跑（不改渲染层结构） */
function loadUpstreamDataTime(state) {
  const at = SRC.indexOf('let dataTimeCache');
  assert.ok(at > 0, '找不到 dataTimeCache（函数被改名/挪走了？）');
  const end = SRC.indexOf('function paintDataTime', at);
  assert.ok(end > at, '找不到 paintDataTime，无法确定函数边界');
  const body = SRC.slice(at, end);
  // 注意：必须**只执行一次**这段声明再返回函数 —— 每次调用都重新声明的话，
  // dataTimeCache 会被重置，缓存等于没有（测试也就测不出东西了）。
  return new Function('state', `${body}; return upstreamDataTime;`)(state);
}

test('数据时间取"最新一条 updated"，不是第一条', () => {
  const state = {
    mode: 'regular',
    data: {
      economy: {
        fetchedAt: '2026-11-30T08:52:36.234Z',
        items: [
          // 冷门物品：挂单时间很旧，而且排在第一位（原来就显示这个）
          { id: 'a', p: { regular: { updated: '2026-11-30T08:18:06.000Z' } } },
          { id: 'b', p: { regular: { updated: '2026-11-30T08:48:07.000Z' } } },
          { id: 'c', p: { pve: { updated: '2026-11-30T08:28:09.000Z' } } },
          { id: 'd' },                                   // 没价格
          { id: 'e', p: { regular: { updated: 'garbage' } } }, // 坏时间戳，不许把它当最新
        ],
      },
    },
  };
  const get = loadUpstreamDataTime(state);
  assert.strictEqual(get(), '2026-11-30T08:48:07.000Z');
});

test('没有任何 updated（老数据）才退回 fetchedAt', () => {
  const state = { mode: 'regular', data: { economy: { fetchedAt: '2026-11-30T01:02:03.000Z', items: [{ id: 'a', p: {} }] } } };
  const get = loadUpstreamDataTime(state);
  assert.strictEqual(get(), '2026-11-30T01:02:03.000Z');
});

test('economy 还没加载时返回 null，不会抛', () => {
  const get = loadUpstreamDataTime({ mode: 'regular', data: {} });
  assert.strictEqual(get(), null);
});

test('同一份 economy 走缓存（1.6 万条价格记录，不能每次 render 都全扫两遍）', () => {
  const econ = { fetchedAt: null, items: [{ id: 'a', p: { regular: { updated: '2026-11-30T08:00:00.000Z' } } }] };
  const state = { mode: 'regular', data: { economy: econ } };
  const get = loadUpstreamDataTime(state);
  assert.strictEqual(get(), '2026-11-30T08:00:00.000Z');
  // 内容被就地改掉（同一个对象）不重算 —— 主进程重读时是换新对象，不是就地改
  econ.items[0].p.regular.updated = '2026-11-30T09:00:00.000Z';
  assert.strictEqual(get(), '2026-11-30T08:00:00.000Z', '缓存没生效，每次 render 都在全表扫');
  // 换对象（invalidatePriceDumps 之后重读）必须重算
  state.data.economy = { fetchedAt: null, items: [{ id: 'a', p: { regular: { updated: '2026-11-30T09:00:00.000Z' } } }] };
  assert.strictEqual(get(), '2026-11-30T09:00:00.000Z', '换了新数据还是旧时间');
});
