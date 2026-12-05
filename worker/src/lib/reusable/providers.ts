/**
 * 供应商与模型目录
 *
 * 四种 provider：
 *   openai      任意 OpenAI 兼容接口（自建、SiliconFlow、Moonshot…）
 *   deepseek    DeepSeek 官方，内置默认模型与展示名
 *   commandcode Command Code（Go 计划）—— 官方没有 /v1 接口，
 *               走 /alpha/generate 信封，由 lib/commandcode.ts 翻译
 *   google      Google AI Studio（Gemini），使用其 OpenAI 兼容端点
 */

export type ProviderId = 'openai' | 'deepseek' | 'commandcode' | 'google';

export interface ModelEntry {
  id: string;
  displayName?: string;
  enabled?: boolean;
}

export interface ProviderPreset {
  id: ProviderId;
  name: string;
  /** 一键接入时使用的请求 URL */
  baseUrl: string;
  /** 设置面板里的说明 */
  hint: string;
  keyPlaceholder: string;
  /** 新分组默认启用的模型 */
  models: Array<{ id: string; displayName: string }>;
  /** 官方模型库（未启用的也保留，供「按需添加」） */
  catalog: string[];
}

const COMMAND_CODE_MODELS = [
  'z-ai/glm-5.3-flash',
  'poolside/laguna-s-2.1-free',
  'inclusionai/ling-3.0-flash-sante:free',
  'inclusionai/ling-3.1-flash:free',
  'deepseek/deepseek-v4-pro',
  'deepseek/deepseek-v4-flash',
  'deepseek/deepseek-v4-flash-fast',
  'deepseek/deepseek-v4-flash-vision-exp',
  'deepseek/deepseek-v4.1-flash',
  'moonshotai/Kimi-K3',
  'moonshotai/Kimi-K2.7-Code',
  'moonshotai/Kimi-K2.7-Code-Highspeed',
  'moonshotai/Kimi-K2.6',
  'moonshotai/Kimi-K2.5',
  'zai-org/GLM-5.3',
  'zai-org/GLM-5.2',
  'zai-org/GLM-5.2-Fast',
  'zai-org/GLM-5.1',
  'zai-org/GLM-5',
  'MiniMaxAI/MiniMax-M3',
  'MiniMaxAI/MiniMax-M2.7',
  'MiniMaxAI/MiniMax-M2.5',
  'xiaomi/mimo-v2.5-pro',
  'xiaomi/mimo-v2.5',
  'Qwen/Qwen3.8-Max-0902',
  'Qwen/Qwen3.8-Max',
  'Qwen/Qwen3.8-Flash',
  'Qwen/Qwen3.8-27B',
  'Qwen/Qwen3.7-Max',
  'Qwen/Qwen3.7-Plus',
  'Qwen/Qwen3.7-Flash',
  'Qwen/Qwen3.6-Max-Preview',
  'Qwen/Qwen3.6-Plus',
  'stepfun/Step-3.7-Flash',
  'stepfun/Step-3.5-Flash',
  'tencent/hy4-preview',
  'tencent/hy3-paid',
  'nvidia/nemotron-3-ultra-550b-a55b',
  'thinkingmachines/inkling',
  'thinkingmachines/inkling-small',
  'meituan/LongCat-2.0',
  'gpt-5.6-luna',
  'xai/grok-4.5',
  'meta/muse-spark-1.2-contributor',
  'meta/muse-spark-1.3-contributor',
];

/** 模型展示名（未列出的用通用规则推导） */
const MODEL_LABELS: Record<string, string> = {
  'deepseek-chat': 'DeepSeek 对话',
  'deepseek-reasoner': 'DeepSeek 深度思考',
  'gpt-4o': 'GPT-4o',
  'gpt-4o-mini': 'GPT-4o mini',
  'gpt-4.1': 'GPT-4.1',
  'gpt-4.1-mini': 'GPT-4.1 mini',
  'o3-mini': 'o3 mini',
  'qwen-max': '通义千问 Max',
  'qwen-plus': '通义千问 Plus',
  'z-ai/glm-5.3-flash': 'GLM-5.3 Flash',
  'zai-org/GLM-5.3': 'GLM-5.3',
  'zai-org/GLM-5.2': 'GLM-5.2',
  'zai-org/GLM-5.2-Fast': 'GLM-5.2 Fast',
  'zai-org/GLM-5.1': 'GLM-5.1',
  'deepseek/deepseek-v4-pro': 'DeepSeek V4 Pro',
  'deepseek/deepseek-v4-flash': 'DeepSeek V4 Flash',
  'deepseek/deepseek-v4-flash-fast': 'DeepSeek V4 Flash Fast',
  'deepseek/deepseek-v4.1-flash': 'DeepSeek V4.1 Flash',
  'moonshotai/Kimi-K3': 'Kimi K3',
  'moonshotai/Kimi-K2.7-Code': 'Kimi K2.7 Code',
  'moonshotai/Kimi-K2.7-Code-Highspeed': 'Kimi K2.7 Code Highspeed',
  'MiniMaxAI/MiniMax-M3': 'MiniMax M3',
  'MiniMaxAI/MiniMax-M2.7': 'MiniMax M2.7',
  'Qwen/Qwen3.8-Max': 'Qwen3.8 Max',
  'Qwen/Qwen3.8-Flash': 'Qwen3.8 Flash',
  'Qwen/Qwen3.7-Max': 'Qwen3.7 Max',
  'gpt-5.6-luna': 'GPT-5.6 Luna',
  'xai/grok-4.5': 'Grok 4.5',
  'meituan/LongCat-2.0': 'LongCat 2.0',
  'poolside/laguna-s-2.1-free': 'Laguna S 2.1（免费）',
  'inclusionai/ling-3.1-flash:free': 'Ling 3.1 Flash（免费）',
  'inclusionai/ling-3.0-flash-sante:free': 'Ling 3.0 Flash（免费）',
};

/** 通用展示名推导：去掉厂商前缀（xxx/），首字母大写，其余保持原样 */
export function prettyModelName(id: string): string {
  if (MODEL_LABELS[id]) return MODEL_LABELS[id];
  let name = id.trim();
  if (!name) return name;
  const free = /:free$/i.test(name);
  if (free) name = name.replace(/:free$/i, '');
  const slash = name.lastIndexOf('/');
  if (slash >= 0) name = name.slice(slash + 1);
  name = name.charAt(0).toUpperCase() + name.slice(1);
  return free ? `${name}（免费）` : name;
}

const COMMAND_CODE_DEFAULT = [
  'z-ai/glm-5.3-flash',
  'deepseek/deepseek-v4.1-flash',
  'deepseek/deepseek-v4-pro',
  'moonshotai/Kimi-K3',
  'zai-org/GLM-5.3',
  'MiniMaxAI/MiniMax-M3',
  'Qwen/Qwen3.8-Max',
  'gpt-5.6-luna',
];

/** Google AI Studio 的 OpenAI 兼容端点根（含 /openai） */
export const GOOGLE_OPENAI_BASE = 'https://generativelanguage.googleapis.com/v1beta/openai';
/** Google 原生 models 列表端点 */
export const GOOGLE_MODELS_URL = 'https://generativelanguage.googleapis.com/v1beta/models';

const GOOGLE_DEFAULT_MODELS = [
  'gemini-2.5-pro',
  'gemini-2.5-flash',
  'gemini-2.0-flash',
];

export const PRESETS: Record<ProviderId, ProviderPreset> = {
  deepseek: {
    id: 'deepseek',
    name: 'DeepSeek 官方',
    // Anthropic 兼容协议根为 <base>/anthropic/v1，故 base 不带 /v1
    baseUrl: 'https://api.deepseek.com',
    hint: '填入 DeepSeek 开放平台的 API Key，即可使用官方模型、原生联网搜索与语音能力。',
    keyPlaceholder: 'sk-...',
    models: [
      { id: 'deepseek-flash', displayName: 'DeepSeek Flash' },
      { id: 'deepseek-v4-pro', displayName: 'DeepSeek V4 Pro' },
    ],
    catalog: ['deepseek-flash', 'deepseek-v4-pro'],
  },
  commandcode: {
    id: 'commandcode',
    name: 'Command Code',
    baseUrl: 'https://api.commandcode.ai',
    hint: '只需粘贴 commandcode.ai 的 user_ 密钥。服务端会把 OpenAI 协议翻译成 /alpha/generate 信封并流式回传。',
    keyPlaceholder: 'user_...',
    models: COMMAND_CODE_DEFAULT.map((id) => ({ id, displayName: prettyModelName(id) })),
    catalog: COMMAND_CODE_MODELS,
  },
  openai: {
    id: 'openai',
    name: 'OpenAI 兼容接口',
    baseUrl: '',
    hint: '任意兼容 /chat/completions 的服务：自建网关、SiliconFlow、Moonshot、OneAPI 等。',
    keyPlaceholder: 'sk-... 或服务商密钥',
    models: [],
    catalog: [],
  },
  google: {
    id: 'google',
    name: 'Google AI Studio',
    baseUrl: GOOGLE_OPENAI_BASE,
    hint: '只需粘贴 Google AI Studio 的 API Key（AIza...），即可一键获取 Gemini 模型并使用 OpenAI 兼容端点。',
    keyPlaceholder: 'AIza...',
    models: GOOGLE_DEFAULT_MODELS.map((id) => ({ id, displayName: prettyModelName(id) })),
    catalog: [],
  },
};

/** 常见简写 → Command Code 规范模型 ID */
export const MODEL_ALIASES: Record<string, string> = {
  'glm-5.3-flash': 'z-ai/glm-5.3-flash',
  'glm-5.3': 'zai-org/GLM-5.3',
  'glm-5.2': 'zai-org/GLM-5.2',
  'kimi-k3': 'moonshotai/Kimi-K3',
  'kimi-k2.7-code': 'moonshotai/Kimi-K2.7-Code',
  'deepseek-v4-pro': 'deepseek/deepseek-v4-pro',
  'deepseek-v4.1-flash': 'deepseek/deepseek-v4.1-flash',
  'deepseek-v4-flash': 'deepseek/deepseek-v4-flash',
  'minimax-m3': 'MiniMaxAI/MiniMax-M3',
  'qwen3.8-max': 'Qwen/Qwen3.8-Max',
  'qwen3.8-flash': 'Qwen/Qwen3.8-Flash',
  'longcat-2.0': 'meituan/LongCat-2.0',
};

export function canonicalModel(name: string): string {
  return MODEL_ALIASES[name] || name;
}

/** Command Code 官方域名（只有直连官方时才走信封翻译） */
export function isCommandCodeOfficial(baseUrl: string): boolean {
  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    return host === 'api.commandcode.ai' || host.endsWith('.commandcode.ai');
  } catch {
    return false;
  }
}

export function catalogFor(provider: ProviderId): string[] {
  return PRESETS[provider]?.catalog ?? [];
}

export function presetModels(provider: ProviderId): ModelEntry[] {
  const preset = PRESETS[provider];
  if (!preset) return [];
  return preset.models.map((m) => ({
    id: m.id,
    displayName: m.displayName,
    enabled: true,
  }));
}
