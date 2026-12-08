'use strict';

/**
 * OpenAI 兼容视觉 OCR 配置（纯函数，不依赖 Electron，便于单测）。
 *
 * 配置文件落在用户数据目录（USER_DATA_DIR/openai-ocr.json），不放进安装目录 resources/，
 * 避免自动更新覆盖用户的 API Key，也杜绝打包时把 Key 带进发行包。
 */

const DEFAULT_PROMPT = '你是《逃离塔科夫》游戏截图OCR助手。图中是鼠标悬停物品时截取的提示框区域，请准确识别最左侧、最主要的物品完整名称（保留原始中英文、数字和符号）。只输出识别到的名称文本本身，不要添加任何解释、引号、前缀或Markdown格式。如果图中没有可识别文字，请直接返回空。';
const DEFAULT_FILE_PROMPT = '你是游戏界面OCR助手。请按从上到下的阅读顺序，准确转写图中所有可见文字，每行一条，保留原始中英文和数字，不要添加任何解释或Markdown格式。';

function defaultOcrApiConfig() {
  return {
    base_url: 'https://api.openai.com/v1',
    api_key: '',
    model: 'gpt-4o-mini',
    timeout_ms: 5500,
    file_timeout_ms: 45000,
    scale: 2.0,
    file_max_dim: 1280,
    image_format: 'png',
    jpeg_quality: 85,
    max_tokens: 128,
    temperature: 0,
    proxy: '',
    extra_body: {},
    prompt: DEFAULT_PROMPT,
    file_prompt: DEFAULT_FILE_PROMPT,
    debug_log: true,
    debug_save_image: false,
  };
}

/** 是否已填写看起来有效的 API Key（排除空串与占位文本） */
function isOcrApiConfigured(cfg) {
  const key = String((cfg && cfg.api_key) || '').trim();
  if (!key) return false;
  if (key.includes('请替换') || key === 'sk-xxxxxxxxxxxxxxxx') return false;
  return true;
}

/** 补全 OpenAI 兼容聊天补全端点 */
function resolveOcrEndpoint(baseUrl) {
  const u = String(baseUrl || '').trim().replace(/\/+$/, '') || 'https://api.openai.com/v1';
  if (/\/chat\/completions$/i.test(u)) return u;
  return u + '/chat/completions';
}

/** 合并前端补丁到现有配置，保留 prompt / scale / debug_log 等高级字段 */
function mergeOcrApiConfig(current, patch) {
  const base = { ...defaultOcrApiConfig(), ...(current && typeof current === 'object' ? current : {}) };
  const p = (patch && typeof patch === 'object') ? patch : {};
  if (typeof p.base_url === 'string') base.base_url = p.base_url.trim() || 'https://api.openai.com/v1';
  if (typeof p.api_key === 'string') base.api_key = p.api_key.trim();
  if (typeof p.model === 'string') base.model = p.model.trim() || 'gpt-4o-mini';
  if (p.timeout_ms != null && Number.isFinite(Number(p.timeout_ms))) {
    base.timeout_ms = Math.max(1500, Math.min(15000, Math.round(Number(p.timeout_ms))));
  }
  if (typeof p.proxy === 'string') base.proxy = p.proxy.trim();
  if (p.extra_body && typeof p.extra_body === 'object' && !Array.isArray(p.extra_body)) {
    base.extra_body = { ...p.extra_body };
  }
  return base;
}

module.exports = {
  DEFAULT_PROMPT,
  DEFAULT_FILE_PROMPT,
  defaultOcrApiConfig,
  isOcrApiConfigured,
  resolveOcrEndpoint,
  mergeOcrApiConfig,
};
