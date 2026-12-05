/**
 * OpenAI 兼容流：解析 chat/completions SSE，产出内部事件。
 * 兼容 delta.content / delta.reasoning_content / 非流式 JSON 兜底。
 */

import type { ProviderEvent, Source, Usage } from '../lib/anthropic.js';
import { upstreamMessage } from '../lib/http.js';

export interface OpenAiTarget {
  url: string;
  apiKey: string;
  model: string;
}

export interface OpenAiPayloadOptions {
  system: string;
  messages: Array<Record<string, unknown>>;
  thinking: boolean;
  maxTokens?: number;
}

const num = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined;

const parseUsage = (usage: unknown): Usage | null => {
  if (!usage || typeof usage !== 'object') return null;
  const u = usage as Record<string, unknown>;
  const inputTokens = num(u.prompt_tokens);
  const outputTokens = num(u.completion_tokens);
  // 兼容 OpenAI / DeepSeek / 部分网关的多层缓存字段。
  const promptDetails = (u.prompt_tokens_details as Record<string, unknown> | undefined) ?? {};
  const completionDetails = (u.completion_tokens_details as Record<string, unknown> | undefined) ?? {};
  const cachedInputTokens =
    num(u.prompt_cache_hit_tokens) ?? num(u.cached_tokens) ?? num(promptDetails.cached_tokens);
  const cacheCreationInputTokens = num(u.prompt_cache_miss_tokens);
  const reasoningTokens = num(completionDetails.reasoning_tokens) ?? num(u.reasoning_tokens);
  if (
    inputTokens === undefined &&
    outputTokens === undefined &&
    cachedInputTokens === undefined &&
    cacheCreationInputTokens === undefined &&
    reasoningTokens === undefined
  ) {
    return null;
  }
  return {
    inputTokens,
    outputTokens,
    cachedInputTokens,
    cacheCreationInputTokens,
    reasoningTokens,
  };
};

/** 非流式完整响应 → 事件序列 */
const fullToEvents = (payload: Record<string, unknown>): ProviderEvent[] => {
  const choice = (payload?.choices as Array<Record<string, unknown>> | undefined)?.[0] ?? {};
  const message = (choice.message as Record<string, unknown>) ?? {};
  const events: ProviderEvent[] = [];
  const reasoning = typeof message.reasoning_content === 'string' ? message.reasoning_content : '';
  if (reasoning) events.push({ kind: 'reasoning', text: reasoning });
  if (typeof message.content === 'string' && message.content) {
    events.push({ kind: 'text', text: message.content });
  }
  events.push({
    kind: 'finish',
    stop: typeof choice.finish_reason === 'string' ? choice.finish_reason : 'stop',
    usage: parseUsage(payload.usage),
  });
  return events;
};

export async function* openAiEvents(
  target: OpenAiTarget,
  options: OpenAiPayloadOptions,
  extra: Record<string, unknown>,
  signal: AbortSignal
): AsyncIterable<ProviderEvent> {
  const messages = options.system
    ? [{ role: 'system', content: options.system }, ...options.messages]
    : options.messages;
  const payload: Record<string, unknown> = {
    model: target.model,
    messages,
    stream: true,
    ...extra,
  };
  if (options.thinking && payload.reasoning_effort === undefined) {
    payload.reasoning_effort = 'high';
  }

  const response = await fetch(target.url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${target.apiKey}`,
      accept: 'text/event-stream',
    },
    body: JSON.stringify(payload),
    signal,
  });

  if (!response.ok) {
    const detail = await response.text().catch(() => '');
    throw new UpstreamHttpError(response.status, upstreamMessage(response.status, detail));
  }

  const contentType = response.headers.get('content-type') ?? '';
  if (contentType.includes('application/json')) {
    const data = (await response.json().catch(() => null)) as Record<string, unknown> | null;
    if (!data) throw new UpstreamHttpError(502, '上游返回了无法解析的内容');
    yield* fullToEvents(data);
    return;
  }
  if (!response.body) throw new UpstreamHttpError(502, '上游没有返回内容');

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let usage: Usage | null = null;
  let stop: string | null = null;

  const handleLine = (line: string): ProviderEvent[] => {
    const trimmed = line.trim();
    if (!trimmed.startsWith('data:')) return [];
    const raw = trimmed.slice(5).trim();
    if (!raw || raw === '[DONE]') return [];
    let chunk: Record<string, unknown>;
    try {
      chunk = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return [];
    }
    const events: ProviderEvent[] = [];
    const parsedUsage = parseUsage((chunk as { usage?: unknown }).usage);
    if (parsedUsage) usage = parsedUsage;
    const choice = (chunk.choices as Array<Record<string, unknown>> | undefined)?.[0];
    if (!choice) return events;
    if (typeof choice.finish_reason === 'string') stop = choice.finish_reason;
    const delta = (choice.delta as Record<string, unknown>) ?? {};
    if (typeof delta.reasoning_content === 'string' && delta.reasoning_content) {
      events.push({ kind: 'reasoning', text: delta.reasoning_content });
    }
    if (typeof delta.content === 'string' && delta.content) {
      events.push({ kind: 'text', text: delta.content });
    }
    return events;
  };

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const frames = buffer.split('\n');
    buffer = frames.pop() ?? '';
    for (const line of frames) {
      for (const event of handleLine(line)) yield event;
    }
  }
  if (buffer.trim()) {
    for (const event of handleLine(buffer)) yield event;
  }
  yield { kind: 'finish', stop, usage };
}

/** 从 server_tool 事件里收集来源 */
export const dedupeSources = (sources: Source[]): Source[] => {
  const seen = new Set<string>();
  const out: Source[] = [];
  for (const source of sources) {
    if (!source.url || seen.has(source.url)) continue;
    seen.add(source.url);
    out.push(source);
  }
  return out;
};

export class UpstreamHttpError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
    this.name = 'UpstreamHttpError';
  }
}
