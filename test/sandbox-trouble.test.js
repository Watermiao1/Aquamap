// 沙箱"兜底也没救回来"的判定（用户 2026-12-01："假如沙箱依旧报错，在打开软件后出现横幅，表明出错"）。
//
// 这条路径的关键在于：判定必须只依赖 sandboxTrouble() 的返回值，而不是"看起来像"。
// 历史教训：条件写得过于精细，结果最该弹的那种情况（沙箱已关仍 launch-failed）反而不命中。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const MAIN = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');

// 用真实函数体执行，不重写逻辑：切片 range 覆盖 sandboxTrouble 及其依赖的常量。
function loadSandboxTrouble(overrides = {}) {
  const constAt = MAIN.indexOf('const RECOVERY_STATE_FILE =');
  const fnAt = MAIN.indexOf('function readRecoveryState()');
  const fnEnd = MAIN.indexOf('\n}\n', MAIN.indexOf('function sandboxTrouble(')) + 3;
  assert.ok(constAt > 0 && fnAt > 0 && fnEnd > 0, '找不到台账/判定实现');
  const ctx = {
    fs: { readFileSync: () => { throw new Error('no state'); }, writeFileSync: () => {}, rmSync: () => {} },
    path, USER_DATA_DIR: 'profile', Date, JSON, Number, String, console,
    sandboxDisabled: false,
    ...overrides,
  };
  vm.createContext(ctx);
  vm.runInContext(MAIN.slice(constAt, fnAt), ctx);          // 常量
  vm.runInContext(MAIN.slice(fnAt, fnEnd), ctx);            // 四个函数
  return ctx.sandboxTrouble;
}

test('沙箱还开着就 launch-failed → 提示"系统在拦，下次自动关沙箱"', () => {
  const trouble = loadSandboxTrouble();
  const r = trouble({ state: { reason: 'launch-failed', stage: 'sandbox', failures: 1 }, sandboxDisabled: false });
  assert.ok(r, '这种情况必须弹横幅');
  assert.strictEqual(r.code, 'launch-failed-sandbox-on');
});

// **这条是本轮修的真实缺陷**：launch-failed 且沙箱已关时，台账 stage 恰好也是 'sandbox'
// （写它的代码就在"已关沙箱"分支里），于是旧条件 stage !== 'sandbox' 永远不成立 ——
// 用户最需要看到的那条提示反而永远不出现。
test('沙箱已经关了仍 launch-failed → 必须提示"关沙箱没用，去查杀软/组策略"', () => {
  const trouble = loadSandboxTrouble();
  const r = trouble({ state: { reason: 'launch-failed', stage: 'sandbox', failures: 2 }, sandboxDisabled: true });
  assert.ok(r, '沙箱已关仍失败却没弹横幅（用户只会看到一块黑屏）');
  assert.strictEqual(r.code, 'sandbox-off-still-fails');
});

test('沙箱已关 + 渲染崩溃（stage 未到 sandbox）也要提示换方向', () => {
  const trouble = loadSandboxTrouble();
  const r = trouble({ state: { reason: 'render-crash', stage: 'cache', failures: 1 }, sandboxDisabled: true });
  assert.ok(r);
  assert.strictEqual(r.code, 'sandbox-off-still-fails');
});

test('一切正常（成功画出首帧后台账已清）不得弹横幅', () => {
  const trouble = loadSandboxTrouble();
  assert.strictEqual(trouble({ state: null, sandboxDisabled: false }), null);
  assert.strictEqual(trouble({ state: {}, sandboxDisabled: false }), null);
});

test('沙箱已关但上次只是"自救 spawn 失败"，也属于"没好，要说清楚"', () => {
  const trouble = loadSandboxTrouble();
  const r = trouble({ state: { reason: 'relaunch-failed', stage: 'sandbox', failures: 1 }, sandboxDisabled: true });
  assert.ok(r, '自救没起来同样等于启动失败，不能闷着');
  assert.strictEqual(r.code, 'sandbox-off-still-fails');
});

// 下面两条是枚举判定矩阵时**实测漏掉**的：沙箱已关、也确实又失败了，却返回 null，
// 用户看到的就是"什么都没有"——比弹错更糟，因为连诊断入口都没有。
test('沙箱已关 + 自救失败（stage 还停在 cache）不能漏判', () => {
  const trouble = loadSandboxTrouble();
  const r = trouble({ state: { reason: 'relaunch-failed', stage: 'cache', failures: 2 }, sandboxDisabled: true });
  assert.ok(r, '沙箱已关仍起不来，却没弹横幅');
  assert.strictEqual(r.code, 'sandbox-off-still-fails');
});

test('沙箱已关 + 首帧前就死（没有 stage）不能漏判', () => {
  const trouble = loadSandboxTrouble();
  const r = trouble({ state: { reason: 'crash-before-first-frame', failures: 1 }, sandboxDisabled: true });
  assert.ok(r, '首帧前死掉也是"没救回来"，必须让用户看见');
  assert.strictEqual(r.code, 'sandbox-off-still-fails');
});

test('判定只认"确实失败过"：新装/刚清台账不吓人', () => {
  const trouble = loadSandboxTrouble();
  // 兼容模式已开（用户手动选的），但从没失败过 —— 不该一启动就红条
  assert.strictEqual(trouble({ state: { reason: '', stage: '', failures: 0 }, sandboxDisabled: true }), null);
  assert.strictEqual(trouble({ state: { failures: 0 }, sandboxDisabled: false }), null);
});

test('24 小时前的旧台账不当作"这一次还没解决"', () => {
  const old = new Date(Date.now() - 48 * 3600 * 1000).toISOString();
  const trouble = loadSandboxTrouble({
    fs: {
      readFileSync: () => JSON.stringify({ reason: 'launch-failed', stage: 'sandbox', failures: 3, lastAt: old }),
      writeFileSync: () => {}, rmSync: () => {},
    },
  });
  // 不传 state → 走 readRecoveryState()，过期必须判成没有
  assert.strictEqual(trouble({ sandboxDisabled: true }), null, '过期台账还在弹横幅，会变成永久红条');
});

test('台账文件损坏不影响判定（当没有，不抛异常）', () => {
  const trouble = loadSandboxTrouble({
    fs: { readFileSync: () => '{ 这不是 json', writeFileSync: () => {}, rmSync: () => {} },
  });
  assert.strictEqual(trouble({ sandboxDisabled: true }), null);
});
