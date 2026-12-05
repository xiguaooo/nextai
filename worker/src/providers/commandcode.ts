/**
 * Command Code：官方域名走 /alpha/generate 信封（复用 reusable/commandcode.ts），
 * 其余地址按 OpenAI 兼容处理。这里把信封事件翻译成内部事件流。
 */

import type { ProviderEvent } from '../lib/anthropic.js';
import { canonicalModel, isCommandCodeOfficial } from '../lib/reusable/providers.js';
import { CC_UPSTREAM, openCommandCode, UpstreamError } from '../lib/reusable/commandcode.js';
import { openAiEvents, UpstreamHttpError } from './openai.js';

export interface CommandCodeTarget {
  baseUrl: string;
  apiKey: string;
  model: string;
  defaultEffort?: string;
}

interface CommandCodeInput {
  system: string;
  messages: Array<Record<string, unknown>>;
  thinking: boolean;
  maxTokens?: number;
}

export async function* commandCodeEvents(
  target: CommandCodeTarget,
  input: CommandCodeInput,
  signal: AbortSignal
): AsyncIterable<ProviderEvent> {
  // 自建反代：按 OpenAI 兼容协议直连
  if (!isCommandCodeOfficial(target.baseUrl)) {
    yield* openAiEvents(
      { url: `${target.baseUrl.replace(/\/+$/, '')}/v1/chat/completions`, apiKey: target.apiKey, model: target.model },
      { system: input.system, messages: input.messages, thinking: input.thinking },
      {},
      signal
    );
    return;
  }

  const body: Record<string, unknown> = {
    model: canonicalModel(target.model),
    messages: [
      ...(input.system ? [{ role: 'system', content: input.system }] : []),
      ...input.messages,
    ],
    stream: true,
    max_tokens: input.maxTokens ?? 32000,
  };
  if (input.thinking) body.reasoning_effort = 'high';

  let opened: Awaited<ReturnType<typeof openCommandCode>>;
  try {
    opened = await openCommandCode(body, {
      apiKey: target.apiKey,
      baseUrl: CC_UPSTREAM,
      defaultEffort: target.defaultEffort,
      signal,
    });
  } catch (error) {
    if (error instanceof UpstreamError) {
      throw new UpstreamHttpError(error.status, error.message);
    }
    throw error;
  }

  for await (const event of opened.events) {
    if (event.kind === 'text') {
      if (event.text) yield { kind: 'text', text: event.text };
    } else if (event.kind === 'reasoning') {
      if (event.text) yield { kind: 'reasoning', text: event.text };
    } else if (event.kind === 'done') {
      const usage = event.usage as Record<string, unknown> | null;
      const num = (value: unknown): number | undefined =>
        typeof value === 'number' && Number.isFinite(value) ? value : undefined;
      yield {
        kind: 'finish',
        stop: event.finish ?? 'stop',
        usage: usage
          ? {
              inputTokens: num(usage.inputTokens) ?? num(usage.prompt_tokens),
              outputTokens: num(usage.outputTokens) ?? num(usage.completion_tokens),
              cachedInputTokens: num(usage.cachedInputTokens) ?? num(usage.cached_tokens),
              reasoningTokens: num(usage.reasoningTokens) ?? num(usage.reasoning_tokens),
            }
          : null,
      };
    }
  }
}
