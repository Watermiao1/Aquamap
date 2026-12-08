'use strict';

/**
 * OpenAI 兼容视觉 OCR 配置与双引擎切换的纯逻辑与接线测试。
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const {
  defaultOcrApiConfig,
  isOcrApiConfigured,
  resolveOcrEndpoint,
  mergeOcrApiConfig,
} = require('../src/ocr-api-config');

test('isOcrApiConfigured：空串与占位文本判未配置，真实 Key 判已配置', () => {
  assert.strictEqual(isOcrApiConfigured(null), false);
  assert.strictEqual(isOcrApiConfigured({ api_key: '' }), false);
  assert.strictEqual(isOcrApiConfigured({ api_key: '   ' }), false);
  assert.strictEqual(isOcrApiConfigured({ api_key: '请替换为你的_API_KEY' }), false);
  assert.strictEqual(isOcrApiConfigured({ api_key: 'sk-xxxxxxxxxxxxxxxx' }), false);
  assert.strictEqual(isOcrApiConfigured({ api_key: 'sk-real-key-123' }), true);
});

test('resolveOcrEndpoint：兼容带或不带 /chat/completions 与末尾斜杠', () => {
  assert.strictEqual(resolveOcrEndpoint('https://api.openai.com/v1'), 'https://api.openai.com/v1/chat/completions');
  assert.strictEqual(resolveOcrEndpoint('https://api.openai.com/v1/'), 'https://api.openai.com/v1/chat/completions');
  assert.strictEqual(resolveOcrEndpoint('https://example.com/v1/chat/completions'), 'https://example.com/v1/chat/completions');
  assert.strictEqual(resolveOcrEndpoint(''), 'https://api.openai.com/v1/chat/completions');
});

test('mergeOcrApiConfig：保留 prompt 等高级字段并钳制超时区间', () => {
  const cur = { ...defaultOcrApiConfig(), prompt: '自定义提示词', scale: 2.5 };
  const merged = mergeOcrApiConfig(cur, {
    base_url: '  https://dashscope.aliyuncs.com/compatible-mode/v1  ',
    api_key: '  sk-abc  ',
    model: ' qwen-vl-flash ',
    timeout_ms: 999999,
    proxy: ' http://127.0.0.1:7890 ',
    extra_body: { enable_thinking: false },
  });
  assert.strictEqual(merged.base_url, 'https://dashscope.aliyuncs.com/compatible-mode/v1');
  assert.strictEqual(merged.api_key, 'sk-abc');
  assert.strictEqual(merged.model, 'qwen-vl-flash');
  assert.strictEqual(merged.timeout_ms, 15000);
  assert.strictEqual(merged.proxy, 'http://127.0.0.1:7890');
  assert.deepStrictEqual(merged.extra_body, { enable_thinking: false });
  assert.strictEqual(merged.prompt, '自定义提示词');
  assert.strictEqual(merged.scale, 2.5);

  const tooLow = mergeOcrApiConfig(cur, { timeout_ms: 100 });
  assert.strictEqual(tooLow.timeout_ms, 1500);
});

test('双引擎接线守卫：默认离线本地 OCR、配置落用户数据目录、异步写盘', () => {
  const main = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf-8');
  const preload = fs.readFileSync(path.join(ROOT, 'preload.js'), 'utf-8');
  const html = fs.readFileSync(path.join(ROOT, 'renderer/map.html'), 'utf-8');

  assert.match(main, /ocrEngine:\s*'local'/, '出厂默认必须是离线本地 PaddleOCR');
  assert.match(main, /path\.join\(USER_DATA_DIR,\s*'openai-ocr\.json'\)/, 'API 配置应存放在 USER_DATA_DIR 而不是安装目录');
  assert.match(main, /ipcMain\.handle\('ocr-api:get'/, '缺少 ocr-api:get IPC');
  assert.match(main, /ipcMain\.handle\('ocr-api:save'/, '缺少 ocr-api:save IPC');
  assert.match(main, /ipcMain\.handle\('ocr-api:test'/, '缺少 ocr-api:test IPC');
  assert.match(preload, /getOcrApiConfig:/, 'preload 未暴露 getOcrApiConfig');
  assert.match(preload, /saveOcrApiConfig:/, 'preload 未暴露 saveOcrApiConfig');
  assert.match(preload, /testOcrApiConfig:/, 'preload 未暴露 testOcrApiConfig');
  assert.match(html, /id="set-ocr-local"/, '设置页缺少本地 OCR 独立开关');
  assert.match(html, /id="set-ocr-ai"/, '设置页缺少 AI 视觉接口独立开关');
  assert.match(html, /id="set-ocr-api-card"/, '设置页缺少 AI 识物接口配置卡片');
});
