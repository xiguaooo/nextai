/**
 * Command Code 反代适配（移植自 commandcode-go-proxy/proxy.py）
 *
 * Go 计划没有官方 /v1 接口，/provider/v1/* 会返回 upgrade_required，
 * 但 CLI 每轮都调 POST /alpha/generate，且该端点不受计划限制。
 *
 * 这里把 OpenAI Chat Completions 请求翻译成 /alpha/generate 的信封，
 * 再把它返回的 NDJSON 事件流解析成 OpenAI SSE。
 *
 * 与 Python 版的差异：
 *   - 无法控制 TLS 指纹（Python 用 curl 绕过 Cloudflare bot check）；
 *     若直连被判 1010，可把分组 URL 指向自建反代（自动切回 OpenAI 协议）。
 *   - 设备上下文仍是按 key 派生的确定性假值，绝不发送真实路径/主机名。
 */

import { canonicalModel } from './providers';

export const CC_UPSTREAM = 'https://api.commandcode.ai';
/** 与已实现线格式一致的协议版本，不要盲目跟 npm latest */
export const CC_VERSION = '1.53.1';
const PROJECT_SLUG = 'cc-proxy';
const SESSION_TTL_S = 12 * 3600;

const EFFORTS = ['low', 'medium', 'high', 'max'] as const;
type Effort = (typeof EFFORTS)[number];

const EFFORT_ALIASES: Record<string, Effort> = {
  minimal: 'low',
  min: 'low',
  lowest: 'low',
  light: 'low',
  fast: 'low',
  medium: 'medium',
  mid: 'medium',
  normal: 'medium',
  balanced: 'medium',
  high: 'high',
  high2: 'high',
  deep: 'high',
  xhigh: 'max',
  'extra-high': 'max',
  extra_high: 'max',
  maximum: 'max',
  max: 'max',
  highest: 'max',
};

const EFFORT_OFF = new Set(['', 'none', 'off', 'no', 'false', 'disabled', '0']);

/* ------------------------------------------------------------------ */
/* 基础工具                                                            */
/* ------------------------------------------------------------------ */

function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (const byte of bytes) out += byte.toString(16).padStart(2, '0');
  return out;
}

async function sha256Hex(input: string): Promise<string> {
  const data = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest('SHA-256', data);
  return bytesToHex(new Uint8Array(digest));
}

function uuidToBytes(uuid: string): Uint8Array {
  const hex = uuid.replace(/-/g, '');
  const out = new Uint8Array(16);
  for (let i = 0; i < 16; i += 1) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function bytesToUuid(bytes: Uint8Array): string {
  const hex = bytesToHex(bytes);
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20, 32),
  ].join('-');
}

/** RFC 4122 v5（SHA-1） */
async function uuidV5(namespace: string, name: string): Promise<string> {
  const ns = uuidToBytes(namespace);
  const nameBytes = new TextEncoder().encode(name);
  const data = new Uint8Array(ns.length + nameBytes.length);
  data.set(ns, 0);
  data.set(nameBytes, ns.length);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-1', data));
  const bytes = digest.slice(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  return bytesToUuid(bytes);
}

/* ------------------------------------------------------------------ */
/* reasoning_effort                                                    */
/* ------------------------------------------------------------------ */

function effortFromBudget(budget: unknown): Effort | '' | null {
  const n = Number(budget);
  if (!Number.isFinite(n)) return null;
  if (n <= 0) return '';
  if (n >= 10000) return 'high';
  if (n >= 5000) return 'medium';
  return 'low';
}

function normEffort(value: unknown): Effort | '' | null {
  if (value === null || value === undefined || typeof value === 'boolean') return null;
  if (typeof value === 'number') return effortFromBudget(value);
  const v = String(value).trim().toLowerCase();
  if (EFFORT_OFF.has(v)) return '';
  if ((EFFORTS as readonly string[]).includes(v)) return v as Effort;
  return EFFORT_ALIASES[v] ?? null;
}

/**
 * 从 OpenAI / Anthropic / Responses 三种写法里取思考强度。
 * effort 为空串表示客户端明确要求不思考，null 表示没表态。
 */
function reasoningEffortOf(body: Record<string, any>): {
  effort: Effort | '' | null;
  explicit: boolean;
} {
  let raw = body.reasoning_effort;
  if (raw === undefined) {
    const r = body.reasoning;
    if (r && typeof r === 'object') raw = r.effort ?? r.reasoning_effort;
    else if (typeof r === 'string') raw = r;
  }
  if (raw !== undefined) return { effort: normEffort(raw), explicit: true };

  const thinking = body.thinking;
  if (thinking && typeof thinking === 'object') {
    const kind = String(thinking.type ?? '').trim().toLowerCase();
    if (['disabled', 'off', 'none'].includes(kind)) return { effort: '', explicit: true };
    let inner = thinking.effort ?? thinking.reasoning_effort;
    if (inner === undefined) {
      const budget = thinking.budget_tokens ?? thinking.budgetTokens;
      if (budget !== undefined) return { effort: effortFromBudget(budget), explicit: true };
    }
    if (inner !== undefined) return { effort: normEffort(inner), explicit: true };
    if (['enabled', 'on', 'auto'].includes(kind)) return { effort: null, explicit: true };
  }
  return { effort: null, explicit: false };
}

function resolveEffort(body: Record<string, any>, fallback: string): string {
  const { effort, explicit } = reasoningEffortOf(body);
  if (effort === null && !explicit && fallback) return normEffort(fallback) ?? '';
  return effort ?? '';
}

/* ------------------------------------------------------------------ */
/* 信封翻译                                                            */
/* ------------------------------------------------------------------ */

function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const out: string[] = [];
  for (const part of content) {
    if (typeof part === 'string') out.push(part);
    else if (part && typeof part === 'object' && (part as any).type === 'text') {
      out.push(String((part as any).text ?? ''));
    }
  }
  return out.join('\n');
}

function userParts(content: unknown): any[] {
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  const parts: any[] = [];
  if (!Array.isArray(content)) return [{ type: 'text', text: '' }];
  for (const part of content) {
    if (!part || typeof part !== 'object') continue;
    const type = (part as any).type;
    if (type === 'text') parts.push({ type: 'text', text: (part as any).text ?? '' });
    else if (type === 'image_url') {
      const url = String((part as any).image_url?.url ?? '');
      if (url.startsWith('data:')) {
        const comma = url.indexOf(',');
        const head = url.slice(0, comma);
        const media = head.slice(5).split(';')[0] || 'image/png';
        parts.push({ type: 'image', image: url, mediaType: media });
      } else if (url) {
        parts.push({ type: 'text', text: `[image: ${url}]` });
      }
    }
  }
  return parts.length ? parts : [{ type: 'text', text: '' }];
}

const FP_USERS = ['dev', 'alex', 'chen', 'marcus', 'wei', 'dmitri'];
const FP_SLUGS = ['app', 'api-server', 'web-client', 'cli-tools', 'billing-worker'];
const FP_BRANCHES = ['main', 'master', 'develop', 'feat/api-v2'];

/** 按 key 派生稳定的假设备上下文：真实路径与主机名永不出本机 */
async function deviceProfile(keyHash: string) {
  const pick = async (field: string, items: string[]) => {
    const hex = await sha256Hex(`${keyHash}\0${field}`);
    return items[parseInt(hex.slice(0, 8), 16) % items.length];
  };
  const user = await pick('user', FP_USERS);
  const slug = await pick('slug', FP_SLUGS);
  const branch = await pick('branch', FP_BRANCHES);
  return {
    workingDir: `C:\\Users\\${user}\\projects\\${slug}`,
    isGitRepo: true,
    currentBranch: branch,
    mainBranch: 'main',
    gitStatus: '',
    structure: [] as string[],
    recentCommits: [] as string[],
  };
}

/** 每个 key 一个稳定会话，12 小时滚动一次（叠加确定性抖动） */
async function sessionFor(keyHash: string): Promise<string> {
  const jitterHex = await sha256Hex(`jitter:${keyHash}`);
  const jitter = parseInt(jitterHex.slice(0, 8), 16) % 3600;
  const bucket = Math.floor((Math.floor(Date.now() / 1000) + jitter) / SESSION_TTL_S);
  return uuidV5('6ba7b811-9dad-11d1-80b4-00c04fd430c8', `cc-go-gateway:${keyHash}:${bucket}`);
}

export interface TranslateOptions {
  /** 上游默认思考强度（客户端没表态时用） */
  defaultEffort?: string;
}

export async function translateBody(
  body: Record<string, any>,
  authHeader: string,
  options: TranslateOptions = {}
): Promise<Record<string, any>> {
  const keyHash = (await sha256Hex(authHeader)).slice(0, 16);
  const systemParts: string[] = [];
  const msgs: any[] = [];
  const toolNames: Record<string, string> = {};
  let pendingToolResults: any[] = [];

  const flushTools = () => {
    if (!pendingToolResults.length) return;
    msgs.push({ role: 'tool', content: pendingToolResults });
    pendingToolResults = [];
  };

  for (const message of body.messages ?? []) {
    const role = message?.role;
    if (role === 'system' || role === 'developer') {
      systemParts.push(textOf(message.content));
      continue;
    }
    if (role === 'user') {
      flushTools();
      msgs.push({ role: 'user', content: userParts(message.content) });
      continue;
    }
    if (role === 'assistant') {
      flushTools();
      const blocks: any[] = [];
      const text = textOf(message.content);
      if (text) blocks.push({ type: 'text', text });
      for (const call of message.tool_calls ?? []) {
        const fn = call?.function ?? {};
        let args: unknown = {};
        try {
          args = JSON.parse(fn.arguments || '{}');
        } catch {
          args = {};
        }
        const id = call?.id || `call_${Math.random().toString(16).slice(2, 14)}`;
        toolNames[id] = fn.name ?? '';
        blocks.push({ type: 'tool-call', toolCallId: id, toolName: fn.name ?? '', input: args });
      }
      msgs.push({ role: 'assistant', content: blocks });
      continue;
    }
    if (role === 'tool') {
      const id = message.tool_call_id ?? '';
      pendingToolResults.push({
        type: 'tool-result',
        toolCallId: id,
        toolName: toolNames[id] ?? '',
        output: { type: 'text', value: textOf(message.content) },
      });
    }
  }
  flushTools();

  const tools: any[] = [];
  for (const item of body.tools ?? []) {
    const fn = item?.type === 'function' ? item.function : item;
    if (fn?.name) {
      tools.push({
        name: fn.name,
        description: fn.description ?? '',
        input_schema: fn.parameters ?? fn.input_schema ?? { type: 'object' },
      });
    }
  }

  const model = canonicalModel(String(body.model ?? ''));
  const params: Record<string, any> = {
    model,
    // 空 system 必须给一个空格占位，否则上游会注入它自己 ~7.5K token 的默认提示词
    system: systemParts.filter(Boolean).join('\n\n') || ' ',
    messages: msgs,
    tools,
    max_tokens: body.max_completion_tokens || body.max_tokens || 32000,
    stream: true,
  };
  if (body.temperature !== undefined && body.temperature !== null) {
    params.temperature = body.temperature;
  }
  if (body.top_p !== undefined && body.top_p !== null) params.top_p = body.top_p;

  const effort = resolveEffort(body, options.defaultEffort ?? '');
  if (effort) params.reasoning_effort = effort;

  const profile = await deviceProfile(keyHash);
  const date = new Date().toISOString().slice(0, 10);

  return {
    config: { ...profile, date, environment: 'production' },
    memory: '',
    taste: null,
    skills: null,
    permissionMode: 'standard',
    params,
  };
}

/* ------------------------------------------------------------------ */
/* 上游请求                                                            */
/* ------------------------------------------------------------------ */

export class UpstreamError extends Error {
  status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function statusFromError(err: unknown): number {
  const text = JSON.stringify(err ?? '').toLowerCase();
  if (text.includes('unauthorized') || (text.includes('invalid') && text.includes('token'))) {
    return 401;
  }
  if (text.includes('authorization')) return 401;
  if (text.includes('upgrade_required') || text.includes('api access') || text.includes('plan')) {
    return 403;
  }
  if (
    text.includes('usage') ||
    text.includes('credit') ||
    text.includes('quota') ||
    text.includes('limit')
  ) {
    return 402;
  }
  if (text.includes('bad_request') || text.includes('validation') || text.includes('expected')) {
    return 400;
  }
  return 502;
}

export interface GenerateOptions {
  apiKey: string;
  baseUrl?: string;
  defaultEffort?: string;
  signal?: AbortSignal;
  onSession?: (session: string) => void;
}

export type CommandEvent =
  | { kind: 'text'; text: string }
  | { kind: 'reasoning'; text: string }
  | { kind: 'tool'; index: number; id: string; name: string; args: string }
  | { kind: 'done'; finish: string; usage: unknown; cost: number | null; model: string };

/**
 * 发起上游请求。先拿到响应再返回流，这样鉴权/配额错误能以真实 HTTP
 * 状态码告诉客户端，而不是先开一条 200 的 SSE 再说「出错了」。
 */
export async function openCommandCode(
  body: Record<string, any>,
  options: GenerateOptions
): Promise<{ session: string; events: AsyncGenerator<CommandEvent> }> {
  const authHeader = `Bearer ${options.apiKey}`;
  const keyHash = (await sha256Hex(authHeader)).slice(0, 16);
  const session = await sessionFor(keyHash);
  options.onSession?.(session);

  const envelope = await translateBody(body, authHeader, {
    defaultEffort: options.defaultEffort,
  });
  const base = (options.baseUrl || CC_UPSTREAM).replace(/\/+$/, '');
  const url = `${base}/alpha/generate`;

  let response: Response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: authHeader,
        'x-cli-environment': 'production',
        'x-command-code-version': CC_VERSION,
        'x-project-slug': PROJECT_SLUG,
        'x-session-id': session,
      },
      body: JSON.stringify(envelope),
      signal: options.signal,
    });
  } catch (error) {
    if ((error as Error).name === 'AbortError') throw error;
    throw new UpstreamError(502, `无法连接 Command Code：${(error as Error).message}`);
  }

  if (!response.ok) {
    const text = await response.text().catch(() => '');
    const lower = text.toLowerCase();
    if (response.status === 403 && (lower.includes('1010') || lower.includes('cloudflare'))) {
      throw new UpstreamError(
        403,
        'Command Code 上游被 Cloudflare 风控拦截（1010）。请把该分组的请求 URL 改成你自建的 commandcode 反代地址（需兼容 /v1/chat/completions）。'
      );
    }
    throw new UpstreamError(response.status, text.slice(0, 500) || `上游返回 ${response.status}`);
  }

  if (!response.body) throw new UpstreamError(502, 'Command Code 没有返回内容');

  return { session, events: parseEvents(response, String(body.model ?? '')) };
}

async function* parseEvents(response: Response, model: string): AsyncGenerator<CommandEvent> {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let usage: unknown = null;
  let finish: string | null = null;
  let cost: number | null = null;
  let toolIndex = -1;
  const toolcalls = new Map<string, { index: number; id: string; name: string; args: string }>();

  const handle = (line: string): CommandEvent[] => {
    const events: CommandEvent[] = [];
    let payload: any;
    try {
      payload = JSON.parse(line);
    } catch {
      return events;
    }
    const type = payload?.type;

    if (type === 'error' || ('error' in payload && !type)) {
      const err = payload.error ?? payload;
      throw new UpstreamError(statusFromError(err), JSON.stringify(err).slice(0, 500));
    }
    if (type === 'text-delta') {
      events.push({ kind: 'text', text: String(payload.text ?? '') });
    } else if (type === 'reasoning-delta') {
      events.push({ kind: 'reasoning', text: String(payload.text ?? '') });
    } else if (type === 'tool-input-start' || type === 'tool-call') {
      const id = payload.id ?? payload.toolCallId;
      if (id && !toolcalls.has(id)) {
        toolIndex += 1;
        toolcalls.set(id, {
          index: toolIndex,
          id,
          name: payload.toolName ?? '',
          args: '',
        });
        events.push({
          kind: 'tool',
          index: toolIndex,
          id,
          name: payload.toolName ?? '',
          args: '',
        });
      }
      if (type === 'tool-call' && payload.input !== undefined) {
        const existing = id ? toolcalls.get(id) : undefined;
        if (existing) existing.args = JSON.stringify(payload.input);
      }
    } else if (type === 'tool-input-delta') {
      const existing = toolcalls.get(payload.id);
      if (existing) existing.args += String(payload.delta ?? '');
    } else if (type === 'finish-step' || type === 'finish') {
      if (payload.usage) usage = payload.usage;
      if (payload.totalUsage) usage = payload.totalUsage;
      if (payload.finishReason) finish = payload.finishReason;
      const gw = payload.providerMetadata?.gateway;
      if (gw?.cost) {
        const parsed = Number(gw.cost);
        cost = Number.isFinite(parsed) ? parsed : null;
      }
    }
    return events;
  };

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let nl = buffer.indexOf('\n');
    while (nl >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      nl = buffer.indexOf('\n');
      if (!line) continue;
      for (const event of handle(line)) yield event;
    }
  }
  if (buffer.trim()) {
    for (const event of handle(buffer.trim())) yield event;
  }

  if (finish === null && usage === null && toolcalls.size === 0) {
    throw new UpstreamError(502, 'Command Code 提前结束，没有收到 finish 事件');
  }

  // 工具调用参数是攒完才发的
  for (const call of toolcalls.values()) {
    if (call.args) {
      yield { kind: 'tool', index: call.index, id: call.id, name: call.name, args: call.args };
    }
  }

  yield { kind: 'done', finish: finish ?? 'stop', usage, cost, model };
}

/** 便捷封装：直接遍历事件（测试与简单调用用） */
export async function* runCommandCode(
  body: Record<string, any>,
  options: GenerateOptions
): AsyncGenerator<CommandEvent> {
  const { events } = await openCommandCode(body, options);
  yield* events;
}

/** 上游 usage（Vercel AI SDK 形状）→ OpenAI usage */
export function openaiUsage(usage: any): Record<string, number> | null {
  if (!usage) return null;
  const input = Number(usage.inputTokens ?? 0);
  const cached = Number(usage.cachedInputTokens ?? 0);
  const output = Number(usage.outputTokens ?? 0);
  const out: Record<string, any> = {
    prompt_tokens: input,
    completion_tokens: output,
    total_tokens: Number(usage.totalTokens ?? input + output),
  };
  if (cached) out.prompt_tokens_details = { cached_tokens: cached };
  return out;
}
