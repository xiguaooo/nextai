/**
 * 共享类型：Worker 内部的配置、供应商与协议形状。
 */

export interface Env {
  CONFIG_KV: KVNamespace;
  NEXTAI_DB: D1Database;
  ASSETS: Fetcher;
  /** 管理台密码；未设置时管理接口不需要鉴权（仅建议本地开发） */
  ADMIN_PASSWORD?: string;
  /** 可选：站点访问密码，对所有公开接口生效 */
  ACCESS_PASSWORD?: string;
  /** 可选：DeepSeek 官方 Key 兜底；默认应通过管理台配置 */
  DEEPSEEK_API_KEY_FALLBACK?: string;
  /** 可选：允许跨域的前端来源，逗号分隔；填 * 允许任意来源 */
  ALLOWED_ORIGINS?: string;
  /** 可选：Command Code 默认思考强度 low|medium|high|max */
  CMD_CODE_DEFAULT_EFFORT?: string;
  /** 可选：注册首个管理员所需的引导密钥；未设置时不允许通过注册获得 admin */
  ADMIN_BOOTSTRAP_SECRET?: string;
  /** 可选：是否允许匿名聊天；默认 'false'，登录用户严格按套餐限额 */
  ANONYMOUS_CHAT?: string;
}

export type ProviderId = 'openai' | 'deepseek' | 'commandcode' | 'google';

export interface ModelEntry {
  id: string;
  displayName?: string;
  enabled?: boolean;
}

export interface Group {
  id: string;
  name: string;
  provider: ProviderId;
  apiKey: string;
  baseUrl: string;
  /** 同步时探测成功的 base（不含 /models），对话优先使用 */
  apiBase?: string;
  models: ModelEntry[];
  /** 可用模型池：同步或预设得到的完整列表，供「按需添加」 */
  available: string[];
  /** 每分钟请求上限（RPM）；0 或未设置表示不限 */
  rpm?: number;
  createdAt: number;
  updatedAt: number;
}

/**
 * 上架模型（公开模型）路由：
 *   用户与前端只看到一个 publicId；背后可挂多个「运营商分组 + 上游模型」候选，
 *   按数组顺序优先尝试，某个候选在产生任何内容前失败时自动切到下一个。
 */
export interface PublishedCandidate {
  groupId: string;
  model: string;
  /** 相对优先级：数字越小越优先；缺省按数组顺序 */
  priority?: number;
}

export interface PublishedModel {
  /** 对外暴露的模型 id，例如 gemini-4-hydrogen */
  id: string;
  displayName?: string;
  /** 用于聊天页展示的供应商 logo 与分组归属 */
  provider?: ProviderId;
  candidates: PublishedCandidate[];
  enabled?: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface Config {
  version: 2;
  groups: Group[];
  /** 是否允许在未配置 DeepSeek 官方时用 Bing/DDG 兜底搜索（默认关闭） */
  searchFallback: boolean;
  /** 上架模型路由表；为空时沿用分组内启用的模型 */
  publishedModels: PublishedModel[];
}

/* ---------------- Anthropic 兼容协议（只用到的部分） ---------------- */

export interface TextBlockParam {
  type: 'text';
  text: string;
}

export interface FileBlockParam {
  type: 'image' | 'document';
  source: { type: 'file'; file_id: string };
}

export interface MessageParam {
  role: 'latest_reminder' | 'user' | 'assistant';
  content: string | Array<Record<string, unknown>>;
}

export interface CreateMessageRequest {
  model: string;
  groupId?: string;
  system?: string;
  messages: MessageParam[];
  thinking?: { type: 'enabled' | 'disabled' };
  tools?: Array<{ type: string; name: string }>;
  safety_check?: { level: 'high' };
  title?: { enabled: boolean };
  stream?: boolean;
  [key: string]: unknown;
}

export interface PublicGroup extends Omit<Group, 'apiKey'> {
  apiKey: string;
  hasKey: boolean;
}
