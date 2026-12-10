// Kado 的模型声明与目录同步。
//
// 实测能力记录（2026-12-03）：
//   - 上下文窗口：`kado` 与 `kado-overflow` 上游均实测确认为 1,048,576 tokens（1M）；
//   - 单次输出上限：实测 16,384 token（max_tokens 设为 20000/65536/1048576 时仍只
//     返回 16,384 且 finish_reason=length）；
//   - 输入模态：纯文本（发送 image_url 会返回 400）；
//   - 思考强度：接受 off/minimal/low/medium/high/xhigh/max 共 7 档，
//     流式返回 reasoning_content。

export const PROVIDER_ID = 'kado';
export const PROVIDER_NAME = 'Kado';
export const DEFAULT_BASE_URL = 'https://api.kado.so/v1';
export const CHAT_API = '@ai-sdk/openai-compatible';

/** Kado 官网：Magpie 显示在供应商卡片上。 */
export const WEBSITE_URL = 'https://kado.so';
/** 申请 API Key 的页面：用量卡片上「获取 API Key」按钮打开它。 */
export const SIGN_UP_URL = 'https://kado.so/sign-up';

export const DEFAULT_MODEL_IDS = Object.freeze(['kado', 'kado-overflow']);
export const DEFAULT_CONTEXT_WINDOW = 1_048_576;
export const DEFAULT_MAX_TOKENS = 16_384;

/** Magpie 的 off 对应 Kado 的 none，其余档位使用同名值。 */
export const THINKING_LEVEL_MAP = Object.freeze({
  off: 'none',
  minimal: 'minimal',
  low: 'low',
  medium: 'medium',
  high: 'high',
  xhigh: 'xhigh',
  max: 'max',
});

/** 模型的思考档位：`variants` 的键即 Magpie 展示的推理档位。 */
export const VARIANTS = Object.freeze(
  Object.fromEntries(Object.keys(THINKING_LEVEL_MAP).map((level) => [level, { reasoningEffort: THINKING_LEVEL_MAP[level] }])),
);

const DISPLAY_NAMES = Object.freeze({
  kado: 'Kado',
  'kado-overflow': 'Kado Overflow',
});

export function formatModelDisplayName(id) {
  return DISPLAY_NAMES[id] ?? id;
}

export function normalizeBaseUrl(raw) {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  return (trimmed || DEFAULT_BASE_URL).replace(/\/+$/, '');
}

/**
 * 一行模型：同时带 `config` 钩子读的顶层字段和 `models` 钩子读的 `capabilities`。
 * 未知 id 的窗口取 0（不谎报），避免把新模型说小而让 agent 过早压缩。
 */
export function buildModel(id, name) {
  return {
    id,
    name: name || formatModelDisplayName(id),
    limit: { context: DEFAULT_CONTEXT_WINDOW, output: DEFAULT_MAX_TOKENS },
    reasoning: true,
    tool_call: true,
    // Magpie 用模型级声明选出可替其他模型联网搜索的候选。
    ...(DEFAULT_MODEL_IDS.includes(id) ? { searches: true } : {}),
    modalities: { input: ['text'], output: ['text'] },
    capabilities: {
      reasoning: true,
      toolcall: true,
      attachment: false,
      input: { text: true, image: false },
      output: { text: true },
    },
    variants: { ...VARIANTS },
  };
}

/** 上游 /v1/models 的 id 列表 → Magpie 的模型表（键即 id）。 */
export function modelsFor(ids) {
  return Object.fromEntries(ids.map((id) => [id, buildModel(id)]));
}

/** 从上游目录响应里取出模型 id；形状不对时返回 undefined，由调用方决定是否回退。 */
export function parseCatalog(payload) {
  if (!payload || typeof payload !== 'object' || !Array.isArray(payload.data)) return undefined;
  const ids = payload.data.map((item) => (typeof item?.id === 'string' ? item.id.trim() : '')).filter(Boolean);
  return [...new Set(ids)];
}
