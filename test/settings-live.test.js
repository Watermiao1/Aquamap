'use strict';

/**
 * 设置面板「即时生效」的映射表与取值规则。
 *
 * 这一组测试的重点是**别再漏接控件**：设置页没有「保存 / 取消」之后，
 * 忘了绑定的控件表现就是"点了没反应、也没提示"，从界面上根本看不出来。
 * 所以这里对着 renderer/map.html 逐个数：每个 `#set-*` 控件要么在 LIVE_FIELDS 里，
 * 要么在 LIVE_ACTIONS 里（只做事、不写配置的按钮）。
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf-8');

test('设置页的每个控件都有归宿（LIVE_FIELDS 或 LIVE_ACTIONS）', () => {
  return (async () => {
    const { LIVE_FIELDS, LIVE_ACTIONS } = await import('../renderer/common/settings-live.js');
    const html = read('renderer/map.html');
    const dialog = html.slice(html.indexOf('id="settings-dialog"'), html.indexOf('id="about-dialog"'));
    // 只看真正的表单控件（input / select / textarea）：纯展示的提示行不需要绑定
    const ids = [
      ...[...dialog.matchAll(/<(?:input|select|textarea)\b[^>]*\bid="(set-[a-z0-9-]+)"/g)].map((m) => m[1]),
      ...[...dialog.matchAll(/id="(set-[a-z0-9-]+)"[^>]*\btype="(?:range|checkbox|text|number|password)"/g)].map((m) => m[1]),
    ];
    const uniq = [...new Set(ids)];
    // 按钮（只做事）单独数一遍
    const buttons = [...dialog.matchAll(/<button\b[^>]*\bid="([a-z0-9-]+)"/g)].map((m) => m[1]);
    assert.ok(uniq.length >= 20, `设置页控件太少（${uniq.length} 个），HTML 是不是被改坏了？`);

    const wired = new Set(LIVE_FIELDS.map((f) => f.sel.replace(/^#/, '')));
    const actions = new Set(LIVE_ACTIONS.map((s) => s.replace(/^#/, '')));
    const missing = uniq.filter((id) => !wired.has(id) && !actions.has(id));
    assert.deepStrictEqual(missing, [], `这些设置控件既没绑配置、也不在动作白名单里：${missing.join(', ')}`);
    for (const b of buttons) {
      assert.ok(actions.has(b) || wired.has(b), `按钮 #${b} 既没绑配置也不在动作白名单里`);
    }

    // 反向：映射表里的选择器必须在 HTML 里真实存在（改名了要一起改）
    const idSet = new Set([...uniq, ...buttons, 'settings-dialog']);
    const dangling = LIVE_FIELDS.map((f) => f.sel.replace(/^#/, '')).filter((id) => !idSet.has(id));
    assert.deepStrictEqual(dangling, [], `LIVE_FIELDS 里这些控件在设置页找不到：${dangling.join(', ')}`);
    const danglingActions = [...actions].filter((id) => !idSet.has(id));
    assert.deepStrictEqual(danglingActions, [], `LIVE_ACTIONS 里这些控件在设置页找不到：${danglingActions.join(', ')}`);
  })();
});

test('设置页没有「保存 / 取消」按钮，只有「关闭」', () => {
  const html = read('renderer/map.html');
  const dialog = html.slice(html.indexOf('id="settings-dialog"'), html.indexOf('id="about-dialog"'));
  assert.ok(!/id="settings-ok"/.test(dialog), '还在用旧的「保存」按钮');
  assert.ok(/id="settings-close"/.test(dialog), '缺少「关闭」按钮');
  assert.ok(!/>\s*取消\s*</.test(dialog.slice(dialog.indexOf('dialog-actions'))), '设置页还留着「取消」按钮');
  assert.ok(/settings-live/.test(dialog), '缺少「改动即时生效」的说明行');
});

test('即时生效的接线：map.js 真的在跑 bindLiveSettings，且不再引用 settings-ok', () => {
  const js = read('renderer/map.js');
  assert.ok(/bindLiveSettings\(\)/.test(js), 'map.js 没有调用 bindLiveSettings');
  assert.ok(/from '\.\/common\/settings-live\.js'/.test(js), 'map.js 没有引入 settings-live');
  assert.ok(!/settings-ok/.test(js), 'map.js 还在引用已删除的 #settings-ok');
  assert.ok(!/function saveSettings/.test(js), '旧的 saveSettings 还留着（会和即时生效打架）');
});

test('取值规则：勾选 / 滑块 / 整数 / 文本 / 口令', () => {
  return (async () => {
    const { readLiveValue } = await import('../renderer/common/settings-live.js');
    assert.strictEqual(readLiveValue({ kind: 'bool' }, { checked: true }), true);
    assert.strictEqual(readLiveValue({ kind: 'bool' }, { checked: false }), false);
    assert.strictEqual(readLiveValue({ kind: 'num', min: 0.2, max: 1 }, { value: '0.85' }), 0.85);
    // 夹到区间里（滑块范围被改小、手改配置文件都不会越界）
    assert.strictEqual(readLiveValue({ kind: 'num', min: 0.2, max: 1 }, { value: '5' }), 1);
    assert.strictEqual(readLiveValue({ kind: 'num', min: 0.2, max: 1 }, { value: '0' }), 0.2);
    // 空值 / 乱写 -> fallback，而不是 NaN 或 0
    assert.strictEqual(readLiveValue({ kind: 'int', min: 1, max: 10, fallback: 3 }, { value: '' }), 3);
    assert.strictEqual(readLiveValue({ kind: 'int', min: 1, max: 10, fallback: 3 }, { value: 'abc' }), 3);
    assert.strictEqual(readLiveValue({ kind: 'int', min: 1, max: 10, fallback: 3 }, { value: '99' }), 10);
    assert.strictEqual(readLiveValue({ kind: 'int', min: 1, max: 10, fallback: 3 }, { value: '4.6' }), 5);
    // 文本去掉首尾空白；口令保持原样（口令里的空格是有意义的）
    assert.strictEqual(readLiveValue({ kind: 'str' }, { value: '  C:\\EFT\\Logs  ' }), 'C:\\EFT\\Logs');
    assert.strictEqual(readLiveValue({ kind: 'raw' }, { value: '  abc def  ' }), '  abc def  ');
    assert.strictEqual(readLiveValue({ kind: 'str' }, { value: null }), '');
  })();
});

test('补丁是嵌套结构（room.sharePos / autoShot.key / quests.opacity）', () => {
  return (async () => {
    const { patchFor, setPath } = await import('../renderer/common/settings-live.js');
    assert.deepStrictEqual(patchFor({ path: 'room.sharePos', kind: 'bool' }, { checked: true }), { room: { sharePos: true } });
    assert.deepStrictEqual(patchFor({ path: 'autoShot.key', kind: 'str' }, { value: 'F12' }), { autoShot: { key: 'F12' } });
    assert.deepStrictEqual(patchFor({ path: 'quests.opacity', kind: 'num', min: 0, max: 1 }, { value: '0.4' }), { quests: { opacity: 0.4 } });
    assert.deepStrictEqual(patchFor({ path: 'miniSize', kind: 'int', min: 180, max: 560, fallback: 300 }, { value: '420' }), { miniSize: 420 });
    // 不改到传进来的对象（调用方常常复用）
    const base = { room: { url: 'a' } };
    const out = setPath(base, 'room.port', 1);
    assert.deepStrictEqual(out, { room: { url: 'a', port: 1 } });
    assert.deepStrictEqual(base, { room: { url: 'a' } });
  })();
});

test('事件选择：滑块/开关/下拉框实时（input），文本与数字框失焦才写（change）', () => {
  return (async () => {
    const { liveEventFor } = await import('../renderer/common/settings-live.js');
    assert.strictEqual(liveEventFor({ type: 'range' }), 'input');
    assert.strictEqual(liveEventFor({ type: 'checkbox' }), 'input');
    assert.strictEqual(liveEventFor({ tagName: 'SELECT', type: 'select-one' }), 'input');
    assert.strictEqual(liveEventFor({ type: 'text' }), 'change');
    assert.strictEqual(liveEventFor({ type: 'number' }), 'change');
    assert.strictEqual(liveEventFor({}), 'change');
  })();
});

test('OCR 查价快捷键：控件在设置页、字段进了映射表、主进程改了会重新注册', () => {
  return (async () => {
    const { fieldOf, LIVE_ACTIONS } = await import('../renderer/common/settings-live.js');
    const f = fieldOf('#set-ocr-hotkey');
    assert.ok(f, '设置页缺少「OCR 查价快捷键」的映射');
    assert.strictEqual(f.path, 'ocrHotkey');
    // 「按下按键捕获」是只做事、不写配置的按钮，必须在动作白名单里
    assert.ok(LIVE_ACTIONS.includes('#set-ocr-capture'), '#set-ocr-capture 不在 LIVE_ACTIONS 里');

    const html = read('renderer/map.html');
    assert.ok(/id="set-ocr-hotkey"/.test(html), '设置页没有快捷键输入框');
    assert.ok(/id="set-ocr-capture"/.test(html), '设置页没有「按下按键捕获」按钮');

    const main = read('main.js');
    assert.ok(/ocrHotkey:\s*OCR_HOTKEY_DEFAULT/.test(main), 'main.js 的默认配置里没有 ocrHotkey');
    assert.ok(/require\('\.\/src\/hotkey'\)/.test(main), 'main.js 没有用 src/hotkey 归一化快捷键');
    assert.ok(/function applyOcrHotkey/.test(main), 'main.js 没有 applyOcrHotkey（改了键不会重新注册）');
    assert.ok(/hasOwnProperty\.call\(patch, 'ocrHotkey'\)/.test(main), 'config:set 里没有处理 ocrHotkey');
    // 启动时也必须走同一个函数，否则"改过的键重启后又变回默认"
    assert.ok(/applyOcrHotkey\(settings\.ocrHotkey\)/.test(main), '启动时没有按配置注册快捷键');
    // 注册失败必须能反映到界面上（唯一症状就是"按了没反应"）
    assert.ok(/ocrHotkey: info/.test(main), '注册结果没有广播给界面');

    const js = read('renderer/map.js');
    assert.ok(/\$\('#set-ocr-hotkey'\)\.value = c\.ocrHotkey/.test(js), 'openSettings 没有回填快捷键');
    assert.ok(/function renderOcrHotkey/.test(js), '没有 renderOcrHotkey（提示行不会更新）');
    assert.ok(/accelFromEvent/.test(js), '捕获组合键的函数没接上');
  })();
});

test('其它楼层的标记（保险箱在几楼）：三档设置 + 雷达同步 + 虚线渲染', () => {
  return (async () => {
    const { fieldOf } = await import('../renderer/common/settings-live.js');
    const f = fieldOf('#set-offfloor');
    assert.ok(f, '设置页缺少「其它楼层的标记」的映射');
    assert.strictEqual(f.path, 'offFloorStyle');

    const html = read('renderer/map.html');
    assert.ok(/id="set-offfloor"[\s\S]{0,260}?value="ghost"/.test(html), '#set-offfloor 要有"虚线淡显"这一档');

    const main = read('main.js');
    assert.ok(/offFloorStyle:\s*'(all|ghost|hide)'/.test(main), 'main.js 的默认配置里没有 offFloorStyle');
    assert.ok(/hasOwnProperty\.call\(patch, 'offFloorStyle'\)/.test(main), 'config:set 里没有处理 offFloorStyle');
    assert.ok(/showAllMarkers = merged\.offFloorStyle === 'all'/.test(main), '两个字段要互相对齐（雷达还在读 showAllMarkers）');

    const mv = read('renderer/common/map-view.js');
    assert.ok(/setOffFloorStyle\(v\)/.test(mv), 'map-view 没有 setOffFloorStyle');
    assert.ok(/off-floor-ring/.test(mv), '不在当前楼层的标记没有虚线处理');
    // 跨层虚线环必须用中性灰：橙黄系分组（箱子 #f59e0b / 钥匙锁 #fbbf24 / 开关 #fb923c）
    // 用 m.color 画环会和任务标记的橘色撞脸，让人以为"这是任务地点"（用户反馈）
    assert.ok(/OFF_FLOOR_RING_COLOR\s*=\s*'rgba\(/.test(mv), '跨层虚线环没有中性色常量');
    assert.ok(/ring\.setAttribute\('stroke',\s*OFF_FLOOR_RING_COLOR\)/.test(mv),
      '跨层虚线环还在用 m.color（橙色会跟任务标记混淆）');
    assert.ok(!/ring\.setAttribute\('stroke',\s*m\.color/.test(mv), '跨层虚线环不能跟随标记颜色');
    assert.ok(/floorLabelAtPoint/.test(mv), '物资箱的 tooltip 没有楼层');
    assert.ok(/floorText/.test(mv), '标记上没有 floorText 字段');

    const mm = read('renderer/minimap.js');
    assert.ok(/view\.setOffFloorStyle/.test(mm), '雷达没跟着主窗口的楼层策略');
  })();
});

test('雷达窗口大小：控件在设置页、字段进了映射表、主进程认这个字段', () => {
  return (async () => {
    const { fieldOf } = await import('../renderer/common/settings-live.js');
    const f = fieldOf('#set-mini-size');
    assert.ok(f, '设置页缺少「雷达窗口大小」的映射');
    assert.strictEqual(f.path, 'miniSize');
    assert.strictEqual(f.min, 180);
    assert.strictEqual(f.max, 560);

    const html = read('renderer/map.html');
    assert.ok(/id="set-mini-size"[^>]*type="range"|type="range"[^>]*id="set-mini-size"/.test(html),
      '#set-mini-size 应该是个滑块');
    const main = read('main.js');
    assert.ok(/miniSize:\s*\d+/.test(main), 'main.js 的默认配置里没有 miniSize');
    assert.ok(/clampMiniSize/.test(main), 'main.js 没有用 clampMiniSize 兜住非法尺寸');
    assert.ok(/hasOwnProperty\.call\(patch, 'miniSize'\)/.test(main), 'config:set 里没有处理 miniSize（改了不会生效）');
    assert.ok(!/MINI_SIZE\s*=/.test(main), 'main.js 里还有写死的 MINI_SIZE 常量（会和新设置打架）');
    // 打开设置时要把它填成当前值，否则滑块永远停在 HTML 默认值上
    assert.ok(/\$\('#set-mini-size'\)\.value = c\.miniSize/.test(read('renderer/map.js')), 'openSettings 没有回填雷达窗口大小');
  })();
});

test('openSettings 引用的每个 #set-* 控件都必须真实存在（缺一个整个设置都点不开）', () => {
  // 用户 2026-11-13："设置点不开"。根因是 map.js 里还写着 `$('#set-mini-rotate').checked`，
  // 而那个复选框早跟着"雷达固定正北"一起删了 —— null.checked 抛 TypeError，showModal() 永远走不到。
  // 这类错误静态测试看不出来（不加载页面），只能靠"逐个核对引用"，所以在这里守一道。
  const js = read('renderer/map.js');
  const html = read('renderer/map.html');
  const start = js.indexOf('function openSettings() {');
  assert.ok(start > 0, 'map.js 里找不到 openSettings');
  const body = js.slice(start, js.indexOf('function renderShotKeyHints'));
  const refs = [...new Set([...body.matchAll(/\$\(\s*'#(set-[a-z0-9-]+)'\s*\)/g)].map((m) => m[1]))];
  const ids = new Set([...html.matchAll(/id="([^"]+)"/g)].map((m) => m[1]));
  const missing = refs.filter((id) => !ids.has(id));
  assert.deepStrictEqual(missing, [], `这些控件在 map.html 里不存在，openSettings 会抛 TypeError：${missing.join(', ')}`);
  assert.ok(refs.length > 20, `只扫到 ${refs.length} 个控件，正则可能失效了`);
});
