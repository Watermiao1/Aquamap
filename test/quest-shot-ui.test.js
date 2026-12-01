'use strict';

/**
 * 「截图添加任务」的界面与主进程接线。
 *
 * 用户要求：
 *   「添加一个模式，按钮放在任务栏的清空左边，名称为：截图添加任务。
 *     启动之后，弹出一个框，上面写着：切换到角色—任务那一栏，并且后面截的图片
 *     都会呈现在字下方的空白内，空白下方是取消和确定」
 *
 * 匹配逻辑本身在 test/quest-shot.test.js；这里管"按钮/弹窗/收图/勾选"这条链：
 *   - 按钮必须在「清空」左边，文案一字不差；
 *   - 新截图（**包括文件名不带坐标的**）都要能收进弹窗 —— 任务界面截的图没有坐标，
 *     原来那种"解析不出坐标就丢掉"的做法会一张都收不到；
 *   - 收图必须发生在定位解析**之前**（开了"自动删除截图"时，定位那步会把原图删了）；
 *   - 取消要能撤销本次自动勾上的任务，不能连用户原来勾的一起撤掉。
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf-8');

const { ScreenshotWatcher } = require('../src/screenshot-watcher.js');

const WITH_POS = '2026-09-07[23-03]_58.02, 1.75, 49.47_0.01518, 0.90924, -0.03197, 0.41476_15.47 (0).png';
const NO_POS = '2026-11-02[13-55]_19.24 (2).png'; // 菜单/任务界面截的图：文件名里没有坐标

function tmpShots() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qs-test-'));
  for (const n of [WITH_POS, NO_POS]) fs.writeFileSync(path.join(dir, n), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  return dir;
}

test('截图监听：新截图（不管有没有坐标）都要通知，且通知在定位解析之前', () => {
  const dir = tmpShots();
  const order = [];
  const positions = [];
  const w = new ScreenshotWatcher(dir, (pos) => { order.push('pos'); positions.push(pos.file); }, () => {},
    (info) => { order.push('any'); });
  // start() 里的第一次 rescan 是 initial=true（只记已存在的文件，不回调）
  w.start();
  w.stop();
  assert.deepStrictEqual(order, [], '启动时的存量截图不该触发任何回调');

  // 再写一张新的，手动 rescan(false)（不依赖 fs.watch 的时序）
  const fresh = '2026-11-02[14-00]_10.00, 2.00, 30.00_0, 0, 0, 1_1.0.png';
  fs.writeFileSync(path.join(dir, fresh), Buffer.from([1, 2, 3]));
  order.length = 0;
  w.rescan(false);
  assert.deepStrictEqual(order, ['any', 'pos'], '必须先 onAny 再 onPosition（否则自动删除会先删掉原图）');
  assert.deepStrictEqual(positions, [fresh]);

  // 没有坐标的截图：只触发 onAny，不触发定位
  fs.writeFileSync(path.join(dir, '2026-11-02[14-01]_menu.png'), Buffer.from([1]));
  order.length = 0;
  positions.length = 0;
  w.rescan(false);
  assert.deepStrictEqual(order, ['any'], '没有坐标的截图也要能被收集');
  assert.deepStrictEqual(positions, [], '没有坐标的截图不能改定位');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('主进程：收图、两种模式识别、不限张数、退出清理都接上了', () => {
  const main = read('main.js');
  // 用户 2026-11-13："把截图上限取消掉，因为都会截很多图"
  assert.ok(!/QUEST_SHOT_LIMIT/.test(main), '不该再有 12 张封顶');
  assert.ok(!/questShot\.files\.length\s*>=\s*/.test(main), '不该再"收满就丢图"');
  assert.match(main, /function questShotTakeFile\(/, '没有收图函数');
  assert.match(main, /questShotTakeFile\(info\.file\)/, '截图监听没接到收图函数');
  // 临时目录必须在纯 ASCII 路径（ProgramData），不能落在 C:\Users\中文名 下
  assert.match(main, /const QUEST_SHOT_TMP_ROOT/, '没有 ASCII 临时目录常量');
  assert.match(main, /return path\.join\(QUEST_SHOT_TMP_ROOT/, '临时目录没走 ASCII 根目录');
  // 必须复制到临时目录再识别：原图可能被"自动删除截图"删掉
  assert.match(main, /fs\.copyFileSync\(src, dst\)/, '没有把截图复制到临时目录');
  assert.match(main, /function questShotRecognize\(/, '没有识别函数');
  // 角色页整块 OCR（老行为不动）；商人页按像素切行、逐行 OCR + 右上角徽标
  assert.match(main, /questListBox\(f\.w, f\.h\)/, '角色页没有按任务列表区域裁剪识别范围');
  assert.match(main, /detectRows\(img\.toBitmap\(\), W, H, traderListBox\(W, H\)\)/, '商人页没有按像素切行');
  assert.match(main, /traderStatusBox\(W, H\)/, '商人页没读右上角状态徽标');
  assert.match(main, /runOcrFile\(f\.path, box\)/, '没有按文件识别');
  assert.match(main, /buildQuestIndex\(ensureQuestTasks\(\)\)/, '没有用任务表建索引');
  assert.match(main, /matchQuestLines\(lines, index\)/, '没有调用匹配');
  assert.match(main, /mode: questShot \? questShot\.mode : 'character'/, '状态里没带当前模式');
  assert.match(main, /questShotCleanup\(\); \/\/ 截图添加任务/, '退出时没清理临时目录');
  // 删原图必须认设置页那个键；原来写成 autoDeleteShots，结果这个开关永远不生效
  assert.match(main, /settings\.autoDeleteScreenshots && questShot/, '截图添加任务没认「自动删除截图文件」');
  assert.ok(!/settings\.autoDeleteShots\b/.test(main), '还在用不存在的 autoDeleteShots 配置键');
  // 后台定位截图只删局内用的；局外/藏身处截图不能被顺手清掉
  assert.match(main, /settings\.autoDeleteScreenshots && pos\.file && inRaidNow\(\)/, '局外截图也会被后台删除');
  for (const ch of ['quest-shot:start', 'quest-shot:stop', 'quest-shot:state', 'quest-shot:remove', 'quest-shot:ocr']) {
    assert.ok(main.includes(`'${ch}'`), `缺少 IPC：${ch}`);
  }
});

test('OCR 服务：只有 PaddleOCR，它得支持读图片文件', () => {
  const py = read('ocr-helper/paddle_ocr.py');
  assert.match(py, /def recognize_file\(/, 'Python 服务没有文件识别');
  assert.match(py, /if parts\[0\]\.lower\(\) in \("f", "file"\)/, 'Python 服务没认 f/file 命令');
  assert.match(py, /main_once_file/, '单次模式没支持文件');

  const main = read('main.js');
  assert.match(main, /function runPaddleOcrFile\(/, '主进程没有文件识别入口');
  // Windows 自带 OCR 已经整条删掉（精度太差），不许再有第二条文件识别路径
  assert.ok(!/function runOcrExeFile\(/.test(main), '还留着 Windows OCR 的文件识别兜底');
  assert.ok(!/OCR_HELPER/.test(main), '还引用 ocr-helper.exe');
});

test('preload 暴露了截图添加任务要用的接口', () => {
  const pre = read('preload.js');
  for (const fn of ['questShotStart', 'questShotStop', 'questShotState', 'questShotRemove', 'questShotOcr', 'onQuestShotFile', 'onQuestShotProgress']) {
    assert.ok(pre.includes(fn), `preload 缺 ${fn}`);
  }
});

test('界面：按钮在「清空」左边、文案对、弹窗有提示/空白区/取消确定', () => {
  const html = read('renderer/map.html');
  const addAt = html.indexOf('id="quest-shot-add"');
  const resetAt = html.indexOf('id="quest-reset"');
  assert.ok(addAt > 0, '任务栏没有「截图添任务」按钮');
  assert.ok(resetAt > 0, '找不到「清空」按钮');
  assert.ok(addAt < resetAt, '「截图添任务」必须在「清空」左边');
  // 文案：用户要求去掉"加"字（不是去掉"添加"）—— 「截图添加任务」→「截图添任务」
  assert.match(html, /id="quest-shot-add"[^>]*>截图添任务</, '按钮文案必须是「截图添任务」');

  assert.match(html, /id="quest-shot-dialog"/, '缺少弹窗');
  // 两种模式（用户 2026-11-13）：角色页状态恒为进行中，商人页按行底色判状态
  assert.match(html, /data-qs-mode="character"/, '缺少「角色 → 任务」模式按钮');
  assert.match(html, /data-qs-mode="trader"/, '缺少「商人 → 任务」模式按钮');
  assert.match(html, /id="qs-lead-character"[^>]*>切到 <b>角色 → 任务/, '缺少角色页说明');
  assert.match(html, /id="qs-lead-trader"/, '缺少商人页说明');
  assert.match(html, /白 = 选中的那条（看最右上角的文字判断）/, '商人页没写清白色行怎么判');
  // 用户 2026-11-13："只认纯黑，没解锁的不理他"
  assert.match(html, /纯黑 = 不想做\/失败/, '纯黑才是失败任务');
  assert.match(html, /暗红带锁 = 未解锁（跳过，不识别也不改进度）/, '未解锁行要写明跳过');
  assert.ok(!/最多 12 张/.test(html), '还写着 12 张上限');
  assert.match(html, /id="qs-grid"/, '缺少放截图的空白区');
  assert.match(html, /id="qs-cancel"[^>]*>取消</, '缺少取消按钮');
  assert.match(html, /id="qs-ok"[^>]*>确定</, '缺少确定按钮');
  // 空白区必须在提示文字之后、按钮之前
  const leadAt = html.indexOf('角色 → 任务</b>');
  const gridAt = html.indexOf('id="qs-grid"');
  const cancelAt = html.indexOf('id="qs-cancel"');
  assert.ok(leadAt < gridAt && gridAt < cancelAt, '顺序应该是：提示文字 → 截图空白区 → 取消/确定');
});

test('界面逻辑：模式切换、按状态落进度、任务线同步、一键撤销、Esc 当取消', () => {
  const js = read('renderer/map.js');
  assert.match(js, /function wireQuestShot\(/, '没有接线函数');
  assert.match(js, /api\.onQuestShotFile\(/, '没监听新截图');
  assert.match(js, /qsAppendThumb\(f\)/, '不限张数之后还整块重建缩略图会越截越卡');
  assert.match(js, /api\.questShotOcr\(\)/, '没调用识别');
  assert.match(js, /api\.questShotStart\(questShot\.mode\)/, '开会话没带模式');
  assert.match(js, /function qsSwitchMode\(/, '没有模式切换');
  // 勾选统一走 setQuestChecked（唯一写入口：勾上时顺手摘掉「不想做\/失败」）
  assert.match(js, /setQuestChecked\(m\.id, true\)/, '识别到任务没有勾上');
  assert.match(js, /changes\.added\.push\(m\.id\)/, '没有记录"这次新勾的"（取消时没法撤销）');
  // 商人页：蓝=已完成、黑=不想做\/失败，状态认不出的一律不动
  // 2026-11-15：改成走 qlSetTaskDone —— 完成 = 前置按定义也做完了（原来直接 add 绕过连带，
  // 用户报「识别出良心作祟 - 1 完成，前置却还是未完成」）。
  assert.match(js, /qlSetTaskDone\(m\.id, true, \{ silent: true \}\)/, '蓝色行没标成已完成');
  assert.match(js, /questLine\.ignored\.add\(m\.id\)/, '黑色行没标成不想做\/失败');
  assert.match(js, /changes\.skipped\.push\(m\.name\)/, '状态认不出时不该改进度');
  assert.match(js, /qlSyncFromActive\(\)/, '没同步任务线');
  assert.match(js, /quest\.checked\.delete\(id\)/, '取消时没有撤销');
  assert.match(js, /changes\.ignoredMarked/, '撤销清单漏了「不想做\/失败」');
  assert.match(js, /dlg\.addEventListener\('cancel'/, 'Esc 没有当成取消');
  assert.match(js, /qsRenderResult\(res, questShot\.changes\)/, '识别完没展示结果');
  assert.match(js, /认不准是哪个/, '存疑项没有给用户提示');
});

test('截图添任务的空态提示用绑定键位，不写死 Print Screen', () => {
  // 用户 2026-11-15：截图键是可配的，提示里必须显示当前绑定的那个键
  const js = fs.readFileSync(path.join(ROOT, 'renderer', 'map.js'), 'utf-8');
  assert.ok(!/还没有截图：先在游戏里按 Print Screen/.test(js), '还写死 Print Screen');
  assert.match(js, /还没有截图：先在游戏里按【\$\{shotKeyLabel\(shotKey\)\}】/, '没有用绑定键位');
});
