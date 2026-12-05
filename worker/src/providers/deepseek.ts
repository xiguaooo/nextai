/**
 * DeepSeek 官方能力：
 *   1) anthropicPassthrough —— 聊天模型就是 DeepSeek 官方时，原样转发 Anthropic 兼容请求，
 *      原生保留深度思考、server tools 联网、引用来源与自动标题。
 *   2) searchSources —— 聊天模型不是 DeepSeek 时，用 DeepSeek 官方的 server tool
 *      跑一轮搜索，只取来源，供当前模型二次回答使用。
 */

import type { Source, Usage } from '../lib/anthropic.js';
import { anthropicBase, normalizeBase, upstreamMessage } from '../lib/http.js';
import { UpstreamHttpError } from './openai.js';

export interface DeepSeekTarget {
  baseUrl: string;
  apiKey: string;
}

const messagesUrl = (baseUrl: string) => `${anthropicBase(baseUrl)}/messages`;

const authHeaders = (apiKey: string): Record<string, string> => ({
  'x-api-key': apiKey,
  authorization: `Bearer ${apiKey}`,
  'content-type': 'application/json',
  accept: 'text/event-stream',
});

/** 直接转发 Anthropic 兼容请求并透传 SSE 响应体 */
export const anthropicPassthrough = async (
  target: DeepSeekTarget,
  body: Record<string, unknown>,
  signal: AbortSignal
): Promise<Response> => {
  let response: Response;
  try {
    response = await fetch(messagesUrl(target.baseUrl), {
      method: 'POST',
      headers: authHeaders(target.apiKey),
      body: JSON.stringify(body),
      signal,
    });
  } catch (error) {
    if ((error as Error).name === 'AbortError') throw error;
    throw new UpstreamHttpError(502, `无法连接 DeepSeek：${(error as Error).message}`);
  }
  if (!response.ok) {
    const detail = await response.text().catch(() => '');
    throw new UpstreamHttpError(response.status, upstreamMessage(response.status, detail));
  }
  if (!response.body) throw new UpstreamHttpError(502, 'DeepSeek 没有返回内容');
  return response;
};

const toSource = (item: Record<string, unknown>): Source | null => {
  const url = typeof item.url === 'string' ? item.url : '';
  if (!url) return null;
  return {
    title: typeof item.title === 'string' && item.title ? item.title : url,
    url,
    snippet: typeof item.snippet === 'string' ? item.snippet : '',
    siteName: typeof item.site_name === 'string' ? item.site_name : null,
    siteIcon: typeof item.site_icon === 'string' ? item.site_icon : null,
    pageAge: typeof item.page_age === 'string' ? item.page_age : null,
  };
};

/**
 * 用 DeepSeek 官方联网工具检索一轮。
 * 只要拿到 web_search_tool_result 就立刻断开，避免继续生成整段回答。
 */
export const searchSources = async (
  target: DeepSeekTarget,
  query: string,
  signal: AbortSignal
): Promise<Source[]> => {
  const body = {
    model: 'deepseek-flash',
    system: '你是联网搜索助手，只负责检索资料，不要作答。',
    messages: [{ role: 'user', content: query }],
    thinking: { type: 'disabled' },
    tools: [{ type: 'deepseek_web_search', name: 'deepseek_web_search' }],
    stream: true,
  };

  let response: Response;
  try {
    response = await fetch(messagesUrl(target.baseUrl), {
      method: 'POST',
      headers: authHeaders(target.apiKey),
      body: JSON.stringify(body),
      signal,
    });
  } catch (error) {
    if ((error as Error).name === 'AbortError') throw error;
    return [];
  }
  if (!response.ok || !response.body) return [];

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const sources: Source[] = [];
  const seen = new Set<string>();

  const collect = (block: Record<string, unknown>) => {
    if (block.type !== 'web_search_tool_result') return false;
    const content = Array.isArray(block.content) ? block.content : [];
    for (const item of content) {
      if (!item || typeof item !== 'object') continue;
      const source = toSource(item as Record<string, unknown>);
      if (source && !seen.has(source.url)) {
        seen.add(source.url);
        sources.push(source);
      }
    }
    return true;
  };

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const frames = buffer.split('\n\n');
      buffer = frames.pop() ?? '';
      for (const frame of frames) {
        const line = frame.split('\n').find((l) => l.startsWith('data:'));
        if (!line) continue;
        const raw = line.slice(5).trim();
        if (!raw) continue;
        let payload: Record<string, unknown>;
        try {
          payload = JSON.parse(raw) as Record<string, unknown>;
        } catch {
          continue;
        }
        if (payload.type === 'content_block_start' && payload.content_block) {
          const block = payload.content_block as Record<string, unknown>;
          if (collect(block)) {
            reader.cancel().catch(() => {});
            return sources;
          }
        }
      }
    }
  } catch {
    /* 断开或上游中断：返回已拿到的来源 */
  } finally {
    reader.cancel().catch(() => {});
  }
  return sources;
};

export const deepseekReady = (target: DeepSeekTarget): boolean =>
  Boolean(target.apiKey && normalizeBase(target.baseUrl));

/** 解析 Anthropic message_delta 里的 usage；缺失项保持 undefined。 */
const readAnthropicUsage = (payload: Record<string, unknown>): Usage | null => {
  const raw = payload.usage;
  if (!raw || typeof raw !== 'object') return null;
  const u = raw as Record<string, unknown>;
  const num = (value: unknown): number | undefined =>
    typeof value === 'number' && Number.isFinite(value) ? value : undefined;
  const usage: Usage = {
    inputTokens: num(u.input_tokens),
    cachedInputTokens: num(u.cache_read_input_tokens),
    cacheCreationInputTokens: num(u.cache_creation_input_tokens),
    outputTokens: num(u.output_tokens),
    reasoningTokens: num(u.reasoning_tokens),
  };
  return Object.values(usage).some((value) => value !== undefined) ? usage : null;
};

/**
 * 原样透传上游 SSE 字节，同时旁路解析最终用量（不缓冲、不改变客户端收到的事件）。
 * 上游 message_delta 携带全轮累计 usage；取最后一次出现的值。
 * onEnd 在流正常结束 / 取消 / 出错时各触发一次，用于结算。
 */
export const pipeWithUsage = (
  source: ReadableStream<Uint8Array>,
  onEnd?: (status: 'success' | 'failed' | 'cancelled') => void
): { body: ReadableStream<Uint8Array>; usage: () => Usage | null } => {
  const decoder = new TextDecoder();
  let tail = '';
  let usage: Usage | null = null;
  let ended = false;
  const end = (status: 'success' | 'failed' | 'cancelled') => {
    if (ended) return;
    ended = true;
    onEnd?.(status);
  };

  const parseFrames = (chunk: string, flush = false) => {
    tail += chunk;
    const frames = tail.split('\n\n');
    tail = flush ? '' : (frames.pop() ?? '');
    for (const frame of frames) {
      for (const line of frame.split('\n')) {
        if (!line.startsWith('data:')) continue;
        const raw = line.slice(5).trim();
        if (!raw) continue;
        let payload: Record<string, unknown>;
        try {
          payload = JSON.parse(raw) as Record<string, unknown>;
        } catch {
          continue;
        }
        if (payload.type === 'message_delta') {
          const parsed = readAnthropicUsage(payload);
          if (parsed) usage = parsed;
        }
      }
    }
  };

  const reader = source.getReader();
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { value, done } = await reader.read();
        if (done) {
          if (tail) parseFrames('', true);
          end('success');
          controller.close();
          return;
        }
        parseFrames(decoder.decode(value, { stream: true }));
        controller.enqueue(value);
      } catch (error) {
        end('failed');
        controller.error(error);
      }
    },
    cancel(reason) {
      end('cancelled');
      reader.cancel(reason).catch(() => {});
    },
  });

  return { body, usage: () => usage };
};
