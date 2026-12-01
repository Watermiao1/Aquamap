'use strict';

/**
 * 截图键支持**组合键**（Ctrl+Shift+P 这类）。
 *
 * 为什么要有这一组：
 *   - PrintScreen 在不少机器上被系统/别的软件抢走，玩家只能把游戏截图绑成组合键；
 *   - 组合键在 Windows 上必须"先按住修饰键、再按主键、最后反序松开"，
 *     一口气按完游戏是收不到的（游戏轮询键盘状态）——所以命令协议和 PS 脚本都要一起改；
 *   - 界面上的捕获按钮、说明文案、主进程的配置校验三处都要认同一套写法，
 *     少一处就是"设置里写着 Ctrl+P，实际按的是 P"。
 *
 * 全程不碰真实按键：只验纯函数 + 脚本文本 + 渲染层接线。
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const AS = require('../src/auto-shot.js');
const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf-8');

test('组合键归一化：修饰键顺序固定、别名都认、单键照旧', () => {
  // 顺序固定 Control -> Alt -> Shift -> Super：同一个键不管怎么按都存成同一个字符串
  assert.strictEqual(AS.normalizeKeyCombo('Ctrl+Shift+P'), 'Control+Shift+KeyP');
  assert.strictEqual(AS.normalizeKeyCombo('shift+ctrl+KeyP'), 'Control+Shift+KeyP');
  assert.strictEqual(AS.normalizeKeyCombo('Control + Alt + PrintScreen'), 'Control+Alt+PrintScreen');
  assert.strictEqual(AS.normalizeKeyCombo('win+p'), 'Super+KeyP');
  assert.strictEqual(AS.normalizeKeyCombo('meta+1'), 'Super+Digit1');
  // 单键（老配置里的写法）必须原样通过，否则老存档全部失效
  assert.strictEqual(AS.normalizeKeyCombo('PrintScreen'), 'PrintScreen');
  assert.strictEqual(AS.normalizeKeyCombo('print screen'), 'PrintScreen');
  assert.strictEqual(AS.normalizeKeyCombo('mb4'), 'Mouse4');
  assert.strictEqual(AS.normalizeKeyCombo('f12'), 'F12');
});

test('组合键归一化：认得出来的才算，认不出来的返回 null（绝不瞎按）', () => {
  for (const bad of ['', '   ', null, undefined, 'Ctrl+Shift', 'Ctrl', 'Ctrl+P+Q', 'Ctrl+Mouse4', 'Ctrl+鼠标9', '☃+P']) {
    assert.strictEqual(AS.normalizeKeyCombo(bad), null, `应该认不出：${String(bad)}`);
  }
});

test('组合键的命令协议：combo 前缀 + 分号分隔，单键还是老格式', () => {
  // Control(0x11/0x1D) + Shift(0x10/0x2A) + KeyP(0x50)
  assert.strictEqual(AS.keyToCommand('Ctrl+Shift+P'), 'combo,17,29,0;16,42,0;80,0,0');
  // 单键不受影响（老测试/老配置都依赖这个格式）
  assert.strictEqual(AS.keyToCommand('PrintScreen'), '44,55,1');
  assert.strictEqual(AS.keyToCommand('Mouse4'), 'mouse,1');
  assert.strictEqual(AS.keyToCommand('Ctrl+Shift'), null);
});

test('组合键的显示名：Ctrl/Shift/Win + 键名，鼠标侧键照旧中文', () => {
  assert.strictEqual(AS.keyDisplayName('Control+Shift+KeyP'), 'Ctrl+Shift+P');
  assert.strictEqual(AS.keyDisplayName('Alt+Digit1'), 'Alt+1');
  assert.strictEqual(AS.keyDisplayName('Super+PrintScreen'), 'Win+Print Screen');
  assert.strictEqual(AS.keyDisplayName('PrintScreen'), 'Print Screen');
  assert.strictEqual(AS.keyDisplayName('Mouse4'), '鼠标侧键(后退)');
  assert.strictEqual(AS.keyDisplayName('F12'), 'F12');
});

test('PowerShell 助手认 combo 命令：先按顺序按下、再反序松开', () => {
  const ps = AS.AUTO_SHOT_PS;
  assert.match(ps, /StartsWith\("combo,"\)/, '没有 combo 分支（组合键会静默失效）');
  assert.match(ps, /Substring\(6\)/, 'combo 行的参数没按第一个逗号切开（里面的逗号会被当成字段）');
  assert.match(ps, /Split\(";"\)/, 'combo 行的分键分隔符不是分号');
  // 反序松开的循环：从最后一个往回走
  assert.match(ps, /for \(\$j = \$held\.Count - 1; \$j -ge 0; \$j--\)/, '松开顺序不是反序（组合键会残留按住）');
  // 循环变量别用 $i：$i 是 [Console]::In 的读句柄，被覆盖后就读不到下一行命令了
  assert.doesNotMatch(ps, /for \(\$i = /, '$i 被循环覆盖了（读句柄丢失，组合键只能生效一次）');
  // 松开必须包在 finally 里：中途解析出错也得把按下的键放开
  assert.match(ps, /\} finally \{[\s\S]*\$held\.Count - 1/, '松开没包在 finally 里（出错时 Ctrl 会卡在按下状态）');
  // 按下与松开都在（keybd_event 的 flags | 2 = KEYEVENTF_KEYUP）
  assert.match(ps, /\$h\[3\] -bor 2/, '组合键的松开没带 KEYEVENTF_KEYUP');
});

test('定时器：配置里写组合键不会被回退成默认键', async () => {
  const calls = [];
  const runner = new AS.AutoShotRunner({
    now: () => 1000,
    setInterval: () => ({ unref() {} }),
    clearInterval: () => {},
    press: (c) => { calls.push(c); return Promise.resolve('ok'); },
    log: () => {},
  });
  runner.applyConfig({ enabled: true, intervalSec: 5, key: 'Ctrl+Shift+P' });
  assert.strictEqual(runner.stats().key, 'Control+Shift+KeyP');
  runner.setContext({ inRaid: true });
  await runner.tick();
  assert.deepStrictEqual(calls[0], { key: 'Control+Shift+KeyP' });
});

test('主进程的配置校验也走组合键归一化（否则重启后组合键变默认键）', () => {
  const main = read('main.js');
  assert.match(main, /normalizeKeyCombo/, 'main.js 没有引入 normalizeKeyCombo');
  assert.match(main, /const key = normalizeKeyCombo\(merged\.autoShot\.key\)/, 'loadSettings 还在用单键校验');
});

test('渲染层：捕获按钮记修饰键、显示名按 + 拆段、说明里提到组合键', () => {
  const js = read('renderer/map.js');
  assert.match(js, /function shotComboFromEvent\(/, '缺 shotComboFromEvent');
  assert.match(js, /input\.value = shotComboFromEvent\(ev, code\)/, '捕获按钮没把组合键写进输入框');
  assert.match(js, /const isModOnly = \(ev\) =>/, '只按修饰键时没有"继续等主键"');
  assert.match(js, /k\.split\('\+'\)/, 'shotKeyLabel 没有按 + 拆组合键');
  assert.match(js, /function shotKeyPartLabel\(/, '缺单键显示名函数');

  const html = read('renderer/map.html');
  assert.match(html, /id="set-autoshot-key"[^>]*placeholder="PrintScreen 或 Ctrl\+Shift\+P"/,
    '设置页的截图键输入框没提示可以填组合键');
  assert.match(html, /支持组合键与鼠标侧键/, '捕获按钮的 title 没说支持组合键');
});
