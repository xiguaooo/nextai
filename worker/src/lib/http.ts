/**
 * HTTP / 文本工具：统一 JSON、错误、CORS、SSE 与 URL 规范化。
 */

export const JSON_HEADERS: Record<string, string> = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
};

export const json = (data: unknown, status = 200): Response =>
  new Response(JSON.stringify(data), { status, headers: JSON_HEADERS });

export const fail = (message: string, status = 400, code?: string): Response =>
  json({ error: { message, ...(code ? { code } : {}) } }, status);

export const sseHeaders = (): Record<string, string> => ({
  'content-type': 'text/event-stream; charset=utf-8',
  'cache-control': 'no-cache, no-transform',
  connection: 'keep-alive',
  'x-accel-buffering': 'no',
});

/** 一条 Anthropic 风格 SSE 帧：event 名与 JSON 的 type 同名 */
export const sseFrame = (payload: { type: string } & Record<string, unknown>): string =>
  `event: ${payload.type}\ndata: ${JSON.stringify(payload)}\n\n`;

/** 流内错误帧：前端按 {error:{message}} 识别 */
export const sseErrorFrame = (message: string): string =>
  `event: error\ndata: ${JSON.stringify({ error: { message } })}\n\n`;

export const maskKey = (key: string): string => {
  if (!key) return '';
  const tail = key.slice(-4);
  const head = key.startsWith('sk-') ? 'sk-' : key.startsWith('user_') ? 'user_' : key.slice(0, 2);
  return `${head}••••${tail}`;
};

export const normalizeBase = (raw: string): string => {
  let base = (raw || '').trim();
  if (!base) return '';
  base = base.replace(/\/+$/, '');
  base = base.replace(/\/chat\/completions$/i, '');
  base = base.replace(/\/models$/i, '');
  base = base.replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(base)) base = `https://${base}`;
  return base;
};

/** 去掉末尾版本号（/v1、/v2…），用于拼 /v1/tools/* 与 /anthropic/v1/* */
export const stripVersion = (base: string): string => base.replace(/\/v\d+$/i, '');

/** DeepSeek Anthropic 兼容接口根：<host>/anthropic/v1 */
export const anthropicBase = (raw: string): string =>
  `${stripVersion(normalizeBase(raw))}/anthropic/v1`;

/** OpenAI 兼容 chat/completions 地址 */
export const chatUrl = (base: string): string => {
  const b = normalizeBase(base);
  if (!b) return '';
  // 形如 .../openai 的兼容根（Google AI Studio）已自带版本段
  if (/\/openai$/i.test(b)) return `${b}/chat/completions`;
  if (/\/v\d+$/i.test(b)) return `${b}/chat/completions`;
  return `${b}/v1/chat/completions`;
};

export const joinUrl = (base: string, path: string): string =>
  `${base.replace(/\/+$/, '')}${path}`;

export const readJson = async <T>(request: Request): Promise<T> => {
  try {
    return (await request.json()) as T;
  } catch {
    throw new Error('请求体不是合法的 JSON');
  }
};

export const corsHeaders = (request: Request, env: { ALLOWED_ORIGINS?: string }): Record<string, string> => {
  const allow = String(env.ALLOWED_ORIGINS || '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  if (!allow.length) return {};
  const origin = request.headers.get('origin') || '';
  const matched = allow.includes('*') || (origin && allow.includes(origin));
  if (!matched) return {};
  return {
    'access-control-allow-origin': allow.includes('*') ? '*' : origin,
    'access-control-allow-methods': 'GET,POST,PUT,DELETE,OPTIONS',
    'access-control-allow-headers': 'content-type,x-admin-password,x-client-id,x-session-token,authorization,x-api-key,anthropic-beta',
    'access-control-max-age': '86400',
    vary: 'Origin',
  };
};

/** 上游状态码 → 中文可读错误 */
export const upstreamMessage = (status: number, detail: string): string => {
  const text = (detail || '').slice(0, 500);
  const lower = text.toLowerCase();
  if (status === 401) return 'API Key 无效或已失效（401），请检查密钥';
  if (status === 402) return `账户额度不足（402）：${text}`;
  if (status === 403) return '没有访问权限（403），请确认密钥可用且有该模型权限';
  if (status === 404) return `接口或模型不存在（404）：${text || '请检查请求 URL 是否正确'}`;
  if (status === 429) return '请求过于频繁或额度不足（429），请稍后重试';
  if (lower.includes('insufficient') || lower.includes('balance') || lower.includes('quota')) {
    return `账户额度不足：${text}`;
  }
  if (lower.includes('model') && (lower.includes('not found') || lower.includes('does not exist'))) {
    return `模型不存在或不可用：${text}`;
  }
  return `上游返回 ${status}：${text || '未知错误'}`;
};
