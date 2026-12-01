'use strict';

/**
 * OCR 解包残留的清理（用户报："local\temp 好大啊"）。
 *
 * 实测量级：`paddle_ocr.exe` 是 PyInstaller **onefile** 打的包，每次运行把自己解到
 * `%TEMP%\_MEIxxxxx`（约 880MB，里面是 libpaddle.pyd / mklml.dll / cv2.pyd）。
 * 正常退出时 bootloader 自己删；被强杀 / 崩溃 / 空闲回收时 kill 掉就留下了 ——
 * 用户机器上一天堆了 **22GB**、30 个目录。
 *
 * 两条硬要求（用户原话："别害了别个"）：
 *   1. **只清自己的目录**。系统 %TEMP% 是所有程序共用的，按 `_MEI` 前缀去删会误伤别人
 *      （Umi-OCR 这类也是 PyInstaller + paddle，长得一模一样）。所以给子进程单独指一个
 *      TMP（userData/ocr-tmp），里面的东西必然是我们的。
 *   2. **正在用的不动**：刚创建不到 2 分钟的目录可能是另一个实例正在解包。
 *
 * 还有一点容易踩：一次 880MB / 9000 个文件，同步删会把主进程卡住几秒（窗口假死），
 * 所以必须走 fs.promises.rm。
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const main = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf-8');

/** 取一个函数体（从 function 头到下一个顶层 function / 空行+注释块） */
function bodyOf(name) {
  const start = main.indexOf('function ' + name);
  assert.ok(start > 0, `main.js 里找不到 ${name}`);
  const rest = main.slice(start + 10);
  const end = rest.search(/\n\}\n/);
  assert.ok(end > 0, `${name} 的函数体切不出来`);
  return main.slice(start, start + 10 + end + 3);
}

test('OCR 子进程用自己的 TMP 目录（不再往系统 %TEMP% 解包）', () => {
  assert.match(main, /const OCR_TMP_DIR = path\.join\(app\.getPath\('userData'\), 'ocr-tmp'\);/,
    '没有给 OCR 单独准备临时目录');
  const init = bodyOf('initPaddleOcr');
  // spawn 必须显式带 env，且 TMP/TEMP/TMPDIR 三个都指过去（PyInstaller 的 GetTempPath 会挨个看）
  assert.match(init, /TMP: OCR_TMP_DIR/, 'spawn 没把 TMP 指到自己的目录');
  assert.match(init, /TEMP: OCR_TMP_DIR/, 'spawn 没把 TEMP 指到自己的目录');
  assert.match(init, /TMPDIR: OCR_TMP_DIR/, 'spawn 没把 TMPDIR 指到自己的目录');
  assert.match(init, /env: childEnv/, 'spawn 没带上这份 env');
});

test('清理只扫自己的目录、只删 _MEI 目录，绝不碰系统 %TEMP%', () => {
  const fn = bodyOf('cleanOcrTmpLeftovers');
  // 目录范围：只读 OCR_TMP_DIR
  assert.match(fn, /readdirSync\(OCR_TMP_DIR/, '清理没有限定在自己的临时目录里');
  // 前缀范围：只删 PyInstaller 解出来的 _MEI*
  assert.match(fn, /!ent\.name\.startsWith\('_MEI'\)/, '没按 _MEI 前缀过滤，会误删别人的东西');
  // 绝对不能出现系统 temp 路径（那是"害别人"的那条路）
  assert.ok(!/os\.tmpdir\(\)/.test(fn), 'cleanOcrTmpLeftovers 用了 os.tmpdir() —— 会扫到系统临时目录');
  assert.ok(!/process\.env\.TEMP/.test(fn), 'cleanOcrTmpLeftovers 读了系统 TEMP —— 会扫到系统临时目录');
});

test('正在用的不动：2 分钟内的目录跳过', () => {
  const fn = bodyOf('cleanOcrTmpLeftovers');
  assert.match(fn, /now - fs\.statSync\(p\)\.mtimeMs < 2 \* 60 \* 1000/, '没有"刚创建的可能正在用"的保护');
  assert.match(fn, /continue;/, '命中保护后没有跳过');
});

test('删除是异步的（同步删 880MB 会把窗口卡死）', () => {
  const fn = bodyOf('cleanOcrTmpLeftovers');
  assert.match(fn, /await fs\.promises\.rm\(/, '没有用异步删除');
  assert.ok(!/fs\.rmSync\(/.test(fn), '还在用同步删除（主进程会卡几秒）');
  assert.match(fn, /maxRetries/, '没给重试（文件刚释放时容易删不掉）');
  // 删不掉的目录要吞掉异常，不能把启动流程带崩
  assert.match(fn, /catch \{ \/\* 被占用就下次再说/, '被占用时没兜住异常');
});

test('启动时清一次，OCR 进程退出后再清一次（被 kill 那种就靠它）', () => {
  // 启动：先扫残留再拉起 OCR（2.5.4 起不再延迟 3 秒，软件一打开就开始加载）
  assert.match(main, /await cleanOcrTmpLeftovers\(\); \} catch \{\}\s*\n\s*initPaddleOcr\(\)\.catch/,
    '启动时没有"先清残留、再拉起 OCR"');
  const cleanAt = main.indexOf('await cleanOcrTmpLeftovers(); } catch {}');
  const initAt = main.indexOf('initPaddleOcr().catch(() => {});');
  assert.ok(cleanAt > 0 && initAt > cleanAt, '清理应该在拉起 OCR 之前');
  assert.ok(!/setTimeout\(\(\) => \{ initPaddleOcr\(\)/.test(main), 'OCR 初始化又被打回延迟启动了');
  // 退出：proc.on('exit') 里延迟再扫一次（bootloader 可能还在删自己的）
  const exitBlock = main.slice(main.indexOf("proc.on('exit'"), main.indexOf("proc.on('exit'") + 800);
  assert.match(exitBlock, /setTimeout\(cleanOcrTmpLeftovers, 3000\)/, '进程退出后没有清理残留');
});

test('日志：清掉了多少要说清楚（不然用户以为没生效）', () => {
  const fn = bodyOf('cleanOcrTmpLeftovers');
  assert.match(fn, /OCR 解包残留：清掉 \$\{count\} 个/, '没有记日志');
  assert.match(fn, /\(bytes \/ 1048576\)\.toFixed\(0\)/, '日志里没报清掉了多少 MB');
});
