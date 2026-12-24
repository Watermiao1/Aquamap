/**
 * 常驻 PaddleOCR 的响应协议。
 *
 * 这一组测试是为了一次真实故障写的：2026-11-02「截图添加任务」8 张任务页
 * 只解析出 8 行（日志 `8 张 / 8 行 / 命中 0`），每张只剩最上面一行「总览」。
 * 根因不在 OCR —— 单次模式同一张图能出 40+ 行 —— 而在客户端把多行响应当成
 * 单行响应：`if (out.includes('\n')) finish()` + 只留第一个非空行。
 *
 * 所以这里钉三件事：
 *  1. 解析必须**保留全部行**（第一行之外的不许丢）
 *  2. 哨兵之后的内容不许混进本次结果（否则连续两次识别会串包）
 *  3. Python 服务端和 JS 客户端的哨兵字符串必须一致，且每条响应都要发
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { END_MARK, parsePaddleResponse, parseOcrDetailResponse, ocrDetailText, hasEndMark } = require('../src/ocr-protocol');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf-8');

// 真实 OCR 输出的一小段（2026-11-02 的任务页，含界面噪声）
const OCR_SAMPLE = [
  '总览', '装备', '*健康', '技能', '任务', '支线任务', '行动任务', '搜索',
  '猎人之路－控制', '实验室', '屠宰场', '任意地点', '流浪狗', '惩罚者－4',
  '临行密密缝－4', '医疗隐私-6', '工厂', '灭虫服务', '街区之下', '直播-2',
].join('\n');

test('解析保留全部行：第一行之外的不许丢（这就是那个 bug）', () => {
  const text = parsePaddleResponse(OCR_SAMPLE + '\n' + END_MARK + '\n');
  assert.ok(text, '多行响应解析成了 null');
  const lines = text.split('\n');
  assert.strictEqual(lines.length, OCR_SAMPLE.split('\n').length);
  assert.strictEqual(lines[0], '总览');
  // 关键：任务名必须在（旧实现只留 '总览'，后面全没了）
  assert.ok(text.includes('猎人之路－控制'), '任务名丢了');
  assert.ok(text.includes('惩罚者－4'), '任务名丢了');
  assert.ok(text.includes('直播-2'), '任务名丢了');
});

test('分片到达也要拼全：只有收到哨兵才算完整', () => {
  const chunks = ['总览\n装备\n', '猎人之路－控制\n屠', '宰场\n', END_MARK + '\n'];
  let acc = '';
  let finished = false;
  for (const c of chunks) {
    acc += c;
    if (hasEndMark(acc)) finished = true;
  }
  assert.ok(finished, '收到哨兵后没有判定结束');
  const text = parsePaddleResponse(acc);
  assert.strictEqual(text.split('\n').length, 4);
  assert.ok(text.includes('屠宰场'), '跨分片被切断的行丢了');
});

test('哨兵之后的内容丢掉（避免连续两次识别串包）', () => {
  const raw = '第一条\n内容\n' + END_MARK + '\n下一条残留\n';
  assert.strictEqual(parsePaddleResponse(raw), '第一条\n内容');
});

test('错误行被剔除；纯错误返回 null 触发 fallback', () => {
  assert.strictEqual(parsePaddleResponse('OCR_ERROR: FileNotFoundError: x\n' + END_MARK), null);
  assert.strictEqual(parsePaddleResponse(END_MARK), null);
  assert.strictEqual(parsePaddleResponse(''), null);
  assert.strictEqual(parsePaddleResponse(null), null);
  // 正文里混进一行错误不该毁掉整次识别
  assert.strictEqual(parsePaddleResponse('任务名\nOCR_ERROR: 抖动\n' + END_MARK), '任务名');
});

test('两端哨兵字符串必须一致，且 Python 每条响应都发哨兵', () => {
  const py = read('ocr-helper/paddle_ocr.py');
  const m = py.match(/^END_MARK\s*=\s*["']([^"']+)["']/m);
  assert.ok(m, 'paddle_ocr.py 里没有 END_MARK 常量');
  assert.strictEqual(m[1], END_MARK, 'Python 与 JS 的哨兵不一致（客户端会一直等到超时）');

  // emit 是唯一的响应出口：正文 + 哨兵，且必须 flush
  assert.ok(/def emit\(text\)/.test(py), '没有统一的 emit 出口');
  assert.ok(/sys\.stdout\.write\("%s\\n%s\\n" % \(text, END_MARK\)\)/.test(py), 'emit 没有把哨兵写出去');
  // 服务循环里不许再有裸的 write(text + "\n")（漏掉哨兵会让客户端等满超时）
  const serve = py.slice(py.indexOf('def main_serve('), py.indexOf('def main_once('));
  assert.ok(!/sys\.stdout\.write\(text \+ "\\n"\)/.test(serve), 'main_serve 里还有不带哨兵的 write');
  assert.ok(!/sys\.stdout\.write\("OCR_ERROR/.test(serve), 'main_serve 里还有绕过 emit 的错误输出');
});

test('stdin 也必须 UTF-8：中文用户名路径不能被 GBK 解成乱码', () => {
  // 2026-11-17 用户反馈：识物可以，添加任务不行。日志里截图路径是
  // C:\Users\张默涵\AppData\Local\Temp\...，Node 写 UTF-8，Python 默认 stdin 是 GBK，
  // PIL 打开乱码路径失败 -> 每张图都返回空。必须把 stdin 也包成 UTF-8。
  const py = read('ocr-helper/paddle_ocr.py');
  const serve = py.slice(py.indexOf('def main_serve('), py.indexOf('def main_once('));
  assert.match(serve, /sys\.stdin\s*=\s*io\.TextIOWrapper\(sys\.stdin\.buffer,\s*encoding="utf-8"/,
    'main_serve 没有把 stdin 转成 UTF-8（中文用户名路径会打不开）');
});

test('客户端不许退回"看到第一个换行就收工"', () => {
  const main = read('main.js');
  assert.ok(/require\('\.\/src\/ocr-protocol'\)/.test(main), 'main.js 没有用统一的协议解析模块');
  assert.ok(/hasEndMark\(out\)/.test(main), 'main.js 没有用哨兵判定响应结束');
  assert.ok(!/out\.includes\('\\n'\)/.test(main), '又出现"看到换行就 finish"的老写法');
});

test('查价：一次 OCR + 逐级截取文字，显示用原文第一行', () => {
  const main = read('main.js');
  // 爬坡 + 二分 / 文字截取的决策在 src/ocr-width-scan.js（test/ocr-width-scan.test.js
  // 钉住 "300 多个 → 375 没有 → 试 338" 这个用户场景）；main.js 只负责调用
  assert.match(main, /require\('\.\/src\/ocr-width-scan'\)/, 'main.js 没有用宽度探测模块');
  // 2026-11-13 定稿：起点 = 上次成功收敛的宽度，没有历史就默认宽度；
  // 多个 +step / 没搜到 -step，两个方向都试出来后二分（决策全在 src/ocr-width-scan.js）。
  // 2026-11-14：单位改成物理像素，任何显示缩放下截到的都是同一块真实画面。
  // 2026-11-16：起点改成「同屏高下上次成功的宽度，否则这一屏的默认起点」——
  // 换分辨率（1080p ↔ 4K）后旧宽度没意义，见 src/ocr-metrics.js。
  assert.match(main, /createWidthProbe\(\{[\s\S]{0,260}?availW,[\s\S]{0,200}?start: reuseW \|\| m\.probeStart/,
    '没有把「上次成功宽度（同屏高才复用）」当起点传给探测器');
  assert.match(main, /lastOcrGoodH === dispPhysH \? lastOcrGoodWidth : 0/,
    '没有按屏高决定上次宽度能不能复用');
  const scan = read('src/ocr-width-scan.js');
  assert.match(scan, /const DEFAULT_W = 300;/, '默认起点不是 300 物理像素（= 150% 下的 200 DIP）');
  assert.match(scan, /const STEP_W = 75;/, '步长不是 75 物理像素（= 150% 下的 50 DIP）');
  assert.match(scan, /const MAX_W = 450;/, '上限不是 450 物理像素（= 150% 下的 300 DIP）');
  assert.match(scan, /const MIN_W = 60;/, '下限不是 60 物理像素（= 150% 下的 40 DIP）');
  // 收敛目标是"正好 1 个结果"，不是"有结果就停"
  // （2026-11-17：定案时还要记下"用的是哪段文字"给「搜」用，所以这里是多行块）
  assert.ok(/if \(probe\.done\) \{[\s\S]{0,300}?break;/.test(main), '收敛到唯一结果时没有停');
  assert.match(main, /searchText = slice;/, '定案的那段文字没记下来（「搜」会退回整段原文）');
  assert.match(main, /lastOcrGoodWidth = wPhys/, '收敛后没记住这一档宽度（下次还得从默认宽度试起）');
  // 查价先取结构化结果；新助手不可用时 runOcrPriceRegion 才回退旧的纯文字协议。
  assert.match(main, /const firstOcr = await runOcrPriceRegion\(x, y, availW, h\);/, '没有接住首轮 OCR 结果');
  assert.match(main, /let rawText = firstOcr\.text;/, '没有从首轮结果取出原文');
  // 传给浮窗的 text 截成第一行（浮窗"未匹配"时会回显，多行只会被 ellipsis 截掉）
  assert.ok(/const text = rawText \? String\(rawText\)\.split\(\/\\r\?\\n\/\)\[0\] : rawText/.test(main),
    '查价的 text 没有截成第一行');
  // 匹配用逐级截取出来的文字片段（slice），不是另截一次屏
  assert.match(main, /const slice = sliceOcrText\(rawText, wPhys, availW\);/, '没有从同一份文字里逐级截取');
  assert.match(main, /const f = slice \? findItemsByText\(slice\) : \{ items: \[\], phrase: '' \};/,
    '截取出来的文字没有交给匹配器');
  // 匹配规则在 src/item-match.js，逐行拆开
  const match = read('src/item-match.js');
  assert.match(match, /String\(text\)\.split\(\/\\r\?\\n\/\)/, 'item-match 没有逐行拆');
});

test('结构化响应保留文字、置信度、位置框，并能还原多行原文', () => {
  const raw = JSON.stringify({
    version: 1, width: 450, height: 45,
    lines: [
      { text: ' AK-308 M-LOK 护木 ', score: 0.987, box: [3, 4, 220, 32] },
      { text: '156 000 ₽', score: 0.91, box: [230, 5, 320, 28] },
    ],
  }) + '\n' + END_MARK + '\n';
  const d = parseOcrDetailResponse(raw);
  assert.strictEqual(d.lines.length, 2);
  assert.strictEqual(d.lines[0].text, 'AK-308 M-LOK 护木');
  assert.strictEqual(d.lines[0].score, 0.987);
  assert.deepStrictEqual(d.lines[0].box, [3, 4, 220, 32]);
  assert.strictEqual(ocrDetailText(d), 'AK-308 M-LOK 护木\n156 000 ₽');
});

test('旧版助手不认识结构化命令时回 null，调用方才能自动退回旧纯文本协议', () => {
  assert.strictEqual(parseOcrDetailResponse('OCR_ERROR: bad args\n' + END_MARK), null);
  assert.strictEqual(parseOcrDetailResponse('{坏 JSON}\n' + END_MARK), null);
  assert.match(read('main.js'), /if \(detail\) \{[\s\S]{0,220}?const text = await runPaddleOcr\(x, y, w, h\);/,
    '结构化响应失败后没有回退旧协议');
});

test('Python 新协议返回结构化 JSON，普通任务识别仍发纯文本', () => {
  const py = read('ocr-helper/paddle_ocr.py');
  assert.match(py, /def _ocr_lines\(img, scale=None, prefer_left=False\):/, '没有提取带 score/box 的识别行');
  assert.match(py, /def recognize_detail\(x, y, w, h\):/, '没有查价结构化入口');
  assert.match(py, /parts\[0\]\.lower\(\) in \("d", "detail"\)/, '常驻协议不认识 d 命令');
  assert.match(py, /json\.dumps\(data, ensure_ascii=False, separators=/, '结构化响应没有压成单行 JSON');
  assert.match(py, /return "\\n"\.join\(r\["text"\] for r in _ocr_lines\(img, scale, prefer_left\)\)/,
    '旧纯文本输出没有继续复用同一次识别');
});
