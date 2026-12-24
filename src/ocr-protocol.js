/**
 * 常驻 PaddleOCR 的响应协议（纯函数，不依赖 electron，可单测）。
 *
 * 背景（2026-11-02 的真实故障）：
 *   旧实现认为"一行请求 -> 一行响应"，客户端 `if (out.includes('\n')) finish()`，
 *   拿到第一个换行就 resolve，并且只保留第一个非空行。但识别结果是**多行**文本
 *   （每行一个文字块），于是「截图添加任务」8 张任务页只解析出 8 行 ——
 *   每张只剩最上面的「总览」，任务一个都匹配不上（日志：`8 张 / 8 行 / 命中 0`）。
 *
 * 现在协议是「正文（可多行）+ 结束哨兵」，客户端攒到哨兵才收工，
 * 正文里的换行一律保留。哨兵由 ocr-helper/paddle_ocr.py 的 END_MARK 发出，
 * 两边字符串必须一致（test/ocr-protocol.test.js 钉住这一点）。
 */

/** 响应结束哨兵 —— 必须与 ocr-helper/paddle_ocr.py 的 END_MARK 完全相同 */
const END_MARK = '__OCR_END__';

/**
 * 把常驻进程的一段原始输出解析成识别文本。
 * @param {string|Buffer|null} raw 累积的 stdout
 * @returns {string|null} 完整多行文本（\n 连接）；没有有效文字返回 null
 */
function parsePaddleResponse(raw) {
  const body = String(raw == null ? '' : raw).split(END_MARK)[0];
  const lines = body
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('OCR_ERROR'));
  return lines.length ? lines.join('\n') : null;
}

/**
 * F3 查价的结构化响应。
 *
 * 老协议只有文字，没法判断哪个框更像 tooltip 标题，也不知道某一行是
 * PaddleOCR 有把握还是蒙出来的。新助手回答 `d x y w h` 时在哨兵前放一段
 * 单行 JSON：
 *   { version:1, width:450, height:45,
 *     lines:[{ text:'...', score:0.987, box:[x1,y1,x2,y2] }, ...] }
 *
 * box 已由 Python 换算回原始截取区域的物理像素。这里做严格清洗，
 * 坏掉的一条文本不能把整次查价弄崩；老版助手回了 OCR_ERROR 时返回 null，
 * 调用方会继续走原来的纯文字协议。
 */
function parseOcrDetailResponse(raw) {
  const body = String(raw == null ? '' : raw).split(END_MARK)[0].trim();
  if (!body || body.startsWith('OCR_ERROR')) return null;
  let parsed;
  try { parsed = JSON.parse(body); } catch { return null; }
  if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.lines)) return null;

  const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const lines = [];
  for (const row of parsed.lines) {
    if (!row || typeof row.text !== 'string') continue;
    const text = row.text.trim();
    if (!text) continue;
    const scoreRaw = num(row.score);
    const score = scoreRaw == null ? null : Math.max(0, Math.min(1, scoreRaw));
    let box = null;
    if (Array.isArray(row.box) && row.box.length === 4) {
      const b = row.box.map(num);
      if (b.every((v) => v != null)) box = b;
    }
    lines.push({ text, score, box });
  }
  return {
    version: 1,
    width: num(parsed.width) || 0,
    height: num(parsed.height) || 0,
    lines,
  };
}

/** 结构化结果按行还原成原协议使用的纯文本（供现有精确匹配与弹窗回显复用）。 */
function ocrDetailText(detail) {
  if (!detail || !Array.isArray(detail.lines)) return null;
  const lines = detail.lines.map((x) => String(x && x.text || '').trim()).filter(Boolean);
  return lines.length ? lines.join('\n') : null;
}

/**
 * 这次累积的输出是否已经收到完整的一条响应（出现了哨兵）。
 * 没有哨兵的旧版 exe 靠调用方的静默兜底收尾。
 */
function hasEndMark(raw) {
  return String(raw == null ? '' : raw).includes(END_MARK);
}

module.exports = { END_MARK, parsePaddleResponse, parseOcrDetailResponse, ocrDetailText, hasEndMark };
