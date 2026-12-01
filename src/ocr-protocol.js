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
 * 这次累积的输出是否已经收到完整的一条响应（出现了哨兵）。
 * 没有哨兵的旧版 exe 靠调用方的静默兜底收尾。
 */
function hasEndMark(raw) {
  return String(raw == null ? '' : raw).includes(END_MARK);
}

module.exports = { END_MARK, parsePaddleResponse, hasEndMark };
