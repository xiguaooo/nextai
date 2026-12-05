/**
 * Anthropic 兼容层：把各供应商统一的内部事件流转换成 upstream demo 认识的
 * Messages API SSE 事件（message_start / content_block_* / message_delta / message_stop）。
 *
 * 前端只认这一套事件，所以 provider 差异（OpenAI 兼容、DeepSeek server tools、
 * Command Code 信封）都由 Worker 在这一层消化。
 */

import { sseErrorFrame, sseFrame } from './http.js';

export interface Source {
  title: string;
  url: string;
  snippet?: string;
  siteName?: string | null;
  siteIcon?: string | null;
  pageAge?: string | null;
}

/** 各 provider 归一化后的内部事件 */
export type ProviderEvent =
  | { kind: 'text'; text: string }
  | { kind: 'reasoning'; text: string }
  | { kind: 'search'; queries: string[]; sources: Source[] }
  | { kind: 'finish'; stop: string | null; usage: Usage | null };

/**
 * 归一化用量。缺失的字段必须保持为 undefined（未知），不能伪造成 0：
 * 计费与统计层据此区分「真实 0」与「上游没有上报」。
 */
export interface Usage {
  inputTokens?: number;
  cachedInputTokens?: number;
  cacheCreationInputTokens?: number;
  outputTokens?: number;
  reasoningTokens?: number;
}

const numberOrUndefined = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined;

export const zeroUsage = () => ({
  input_tokens: 0,
  cache_creation_input_tokens: 0,
  cache_read_input_tokens: 0,
  output_tokens: 0,
});

/** 把内部用量映射成 Anthropic 的 usage 字段；未知项不出现（客户端按 0 处理展示）。 */
export const anthropicUsage = (usage: Usage | null) =>
  usage
    ? {
        input_tokens: numberOrUndefined(usage.inputTokens) ?? 0,
        cache_creation_input_tokens: numberOrUndefined(usage.cacheCreationInputTokens) ?? 0,
        cache_read_input_tokens: numberOrUndefined(usage.cachedInputTokens) ?? 0,
        output_tokens: numberOrUndefined(usage.outputTokens) ?? 0,
        ...(numberOrUndefined(usage.reasoningTokens) !== undefined
          ? { reasoning_tokens: usage.reasoningTokens }
          : {}),
      }
    : zeroUsage();

const mapStop = (stop: string | null): 'end_turn' | 'max_tokens' | 'tool_use' | 'refusal' => {
  if (stop === 'length' || stop === 'max_tokens') return 'max_tokens';
  if (stop === 'tool_use' || stop === 'tool_calls') return 'tool_use';
  return 'end_turn';
};

const toWebSearchResult = (source: Source) => ({
  type: 'web_search_result' as const,
  title: source.title || source.url,
  url: source.url,
  snippet: source.snippet ?? '',
  site_icon: source.siteIcon ?? null,
  site_name: source.siteName ?? null,
  encrypted_content: '',
  page_age: source.pageAge ?? null,
});

const randomId = () => crypto.randomUUID().replace(/-/g, '');

/**
 * 把内部事件流写成 Anthropic SSE。
 * - 思考与正文按需开块；切换类型时先关旧块。
 * - 搜索事件落成一对 server_tool_use + web_search_tool_result 原子块。
 * - 结束时补 message_delta（含可选标题）与 message_stop。
 */
export const anthropicStream = (
  events: AsyncIterable<ProviderEvent>,
  options: { model: string; title?: string | null | Promise<string | null> }
): ReadableStream<Uint8Array> => {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (payload: { type: string } & Record<string, unknown>) => {
        try {
          controller.enqueue(encoder.encode(sseFrame(payload)));
        } catch {
          /* 客户端已断开 */
        }
      };
      send({
        type: 'message_start',
        message: { id: randomId(), model: options.model, usage: zeroUsage() },
      });

      let index = 0;
      let open: { index: number; type: 'thinking' | 'text' } | null = null;
      let stop: string | null = null;
      let usage: Usage | null = null;

      const closeOpen = () => {
        if (open) {
          send({ type: 'content_block_stop', index: open.index });
          open = null;
        }
      };
      const openBlock = (type: 'thinking' | 'text') => {
        if (open?.type === type) return;
        closeOpen();
        const content_block =
          type === 'thinking'
            ? { type: 'thinking', thinking: '', signature: '' }
            : { type: 'text', text: '' };
        send({ type: 'content_block_start', index, content_block });
        open = { index, type };
        index += 1;
      };

      try {
        for await (const event of events) {
          if (event.kind === 'search') {
            closeOpen();
            const toolId = `srvtoolu_${randomId().slice(0, 16)}`;
            send({
              type: 'content_block_start',
              index,
              content_block: {
                type: 'server_tool_use',
                id: toolId,
                name: 'deepseek_web_search',
                input: {
                  action: 'search',
                  queries: event.queries.length ? event.queries : [''],
                },
                caller: { type: 'direct' },
                kind: 'search',
              },
            });
            send({ type: 'content_block_stop', index });
            index += 1;
            send({
              type: 'content_block_start',
              index,
              content_block: {
                type: 'web_search_tool_result',
                tool_use_id: toolId,
                content: event.sources.map(toWebSearchResult),
                kind: 'search',
              },
            });
            send({ type: 'content_block_stop', index });
            index += 1;
            continue;
          }
          if (event.kind === 'reasoning') {
            openBlock('thinking');
            send({
              type: 'content_block_delta',
              index: open!.index,
              delta: { type: 'thinking_delta', thinking: event.text },
            });
            continue;
          }
          if (event.kind === 'text') {
            openBlock('text');
            send({
              type: 'content_block_delta',
              index: open!.index,
              delta: { type: 'text_delta', text: event.text },
            });
            continue;
          }
          if (event.kind === 'finish') {
            stop = event.stop;
            usage = event.usage;
          }
        }
        closeOpen();
        const resolvedTitle =
          options.title instanceof Promise ? await options.title.catch(() => null) : options.title;
        send({
          type: 'message_delta',
          delta: {
            stop_reason: mapStop(stop),
            stop_sequence: null,
            ...(resolvedTitle ? { title: resolvedTitle } : {}),
          },
          usage: anthropicUsage(usage),
        });
        send({ type: 'message_stop' });
      } catch (error) {
        controller.enqueue(
          encoder.encode(
            sseErrorFrame(error instanceof Error ? error.message : String(error))
          )
        );
      } finally {
        try {
          controller.close();
        } catch {
          /* 已关闭 */
        }
      }
    },
  });
};
