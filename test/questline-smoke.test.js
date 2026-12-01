/**
 * 冒烟测试：关键函数里不许引用"没声明过的变量"。
 *
 * 由来（2026-11-13）：`qgPaint()` 里写了 `g.byId.get(...)`，但那个函数作用域里
 * 根本没有 `g`（图只在 `qlRender()` 里建）→ ReferenceError → 整个绘制中断，
 * 用户看到的是"任务线里面一个任务都没了"。
 *
 * 现有的 UI 测试全是**正则匹配源码**，这种运行时错误一个都抓不到。
 * 这里做一层轻量静态检查：把函数体抠出来，收集它声明过的名字（参数 / const / let / var /
 * 内层 function），再看里面出现的 `xxx.` 前缀是不是都在这个集合或全局白名单里。
 *
 * 不引 jsdom 的理由：装一个 DOM 实现只为了抓这类错，代价太大；等真需要渲染断言再上。
 */
import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const js = fs.readFileSync(path.join(ROOT, 'renderer', 'map.js'), 'utf-8');

/** 按大括号配平，抠出 `function name(...) { ... }` 的函数体 */
function bodyOf(name) {
  const at = js.indexOf(`function ${name}(`);
  if (at < 0) return null;
  const braceAt = js.indexOf('{', at);
  let depth = 0;
  for (let k = braceAt; k < js.length; k += 1) {
    const ch = js[k];
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return js.slice(braceAt, k + 1);
    }
  }
  return null;
}

/**
 * 去掉注释再扫描 —— 注释里写着 `quest-graph.js` / `quest-conflicts.json`，
 * 不去掉会被当成"用了未声明的 graph. / conflicts."，全是误报。
 */
function stripComments(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[^:'"\\])\/\/[^\n]*/g, '$1 ');
}

/** 模块顶层声明的名字（行首无缩进的 const / let / function） */
const moduleLevel = new Set();
for (const m of js.matchAll(/^(?:const|let|var|function)\s+([A-Za-z_$][\w$]*)/gm)) moduleLevel.add(m[1]);

/** 语言/宿主自带的全局 */
const GLOBALS = new Set([
  'window', 'document', 'console', 'Math', 'JSON', 'Object', 'Array', 'String', 'Number',
  'Boolean', 'Set', 'Map', 'WeakMap', 'WeakSet', 'Date', 'Promise', 'Error', 'RegExp',
  'Symbol', 'Proxy', 'Reflect', 'Intl', 'BigInt',
  'requestAnimationFrame', 'cancelAnimationFrame', 'setTimeout', 'clearTimeout',
  'setInterval', 'clearInterval', 'queueMicrotask', 'structuredClone',
  'localStorage', 'sessionStorage', 'fetch', 'navigator', 'location', 'history',
  'performance', 'process', 'globalThis', 'Infinity', 'NaN', 'undefined',
  'this', 'new', 'typeof', 'return', 'await', 'async',
]);

/** 要检查的函数：都是"画图/改图"的热路径，出错就整块空白 */
const HOT_FUNCS = ['qgPaint', 'qgRenderBar', 'qgApplyFocus', 'qgApplyZoom'];

test('热路径函数不引用未声明的变量', () => {
  const bad = [];
  for (const fn of HOT_FUNCS) {
    const raw = bodyOf(fn);
    if (!raw) { bad.push(`${fn}: 找不到这个函数`); continue; }
    const body = stripComments(raw);

    const declared = new Set();
    // 参数表
    const sigStart = js.indexOf(`function ${fn}(`);
    const sigEnd = js.indexOf(')', sigStart);
    for (const m of js.slice(sigStart, sigEnd).matchAll(/\b([A-Za-z_$][\w$]*)\b/g)) declared.add(m[1]);
    // 函数体内声明
    for (const m of body.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)/g)) declared.add(m[1]);
    for (const m of body.matchAll(/\bfunction\s+([A-Za-z_$][\w$]*)/g)) declared.add(m[1]);
    // 解构：const { a, b } = / const [a, b] =
    for (const m of body.matchAll(/(?:const|let|var)\s*[{[]([^}\]]*)[}\]]/g)) {
      for (const p of m[1].split(',')) {
        const n = p.trim().split(/[:=]/)[0].trim();
        if (/^[A-Za-z_$][\w$]*$/.test(n)) declared.add(n);
      }
    }
    // 箭头函数参数：(a, b) => / x =>
    for (const m of body.matchAll(/\(([^()]*)\)\s*=>/g)) {
      for (const p of m[1].split(',')) {
        const n = p.trim().replace(/^\.\.\./, '').split(/[:=]/)[0].trim();
        if (/^[A-Za-z_$][\w$]*$/.test(n)) declared.add(n);
      }
    }
    for (const m of body.matchAll(/(?<![.\w$])([A-Za-z_$][\w$]*)\s*=>/g)) declared.add(m[1]);

    for (const m of body.matchAll(/(?<![.\w$])([a-z][A-Za-z0-9_$]*)\./g)) {
      const name = m[1];
      if (GLOBALS.has(name) || declared.has(name) || moduleLevel.has(name)) continue;
      bad.push(`${fn}: 用了未声明的 \`${name}.\``);
    }
  }
  assert.deepEqual([...new Set(bad)], [], '热路径里有未声明的变量引用');
});

test('qgPaint 里必须自己取图（g 不在这个作用域）', () => {
  const body = bodyOf('qgPaint');
  assert.ok(body, '找不到 qgPaint');
  // 用到 g. 就必须先 const g = ...
  if (/(?<![.\w$])g\./.test(body)) {
    assert.match(body, /const\s+g\s*=\s*qlEnsureGraph\(\)/, 'qgPaint 用了 g 却没取图');
  }
});
