/**
 * POST /api/chat 与 POST /anthropic/v1/messages —— 对话入口。
 *
 * 前端（upstream demo）发 Anthropic 兼容请求；这里按分组 provider 分三路：
 *   - DeepSeek 官方：原样转发，原生联网 / 深度思考 / 引用 / 标题。
 *   - OpenAI 兼容：翻译成 chat/completions，注入（DeepSeek 优先的）联网结果。
 *   - Command Code：走 /alpha/generate 信封。
 * 对外统一输出 Anthropic SSE，前端只看这一套事件。
 */

import type { Config, Env, Group } from '../types.js';
import { fail, json, sseHeaders, chatUrl } from '../lib/http.js';
import { anthropicStream, type ProviderEvent, type Usage } from '../lib/anthropic.js';
import {
  resolveAnthropic,
  toOpenAi,
  extractMeta,
  loadFiles as loadFileMap,
  type IncomingBody,
} from '../lib/messages.js';
import { openAiEvents, UpstreamHttpError } from '../providers/openai.js';
import { anthropicPassthrough, pipeWithUsage } from '../providers/deepseek.js';
import { commandCodeEvents } from '../providers/commandcode.js';
import { buildSearchContext, runSearch, searchMode } from '../capabilities/search.js';
import { readConfig, resolveCandidates, deepseekGroup, enabledModels } from '../store/config.js';
import { prettyModelName } from '../lib/reusable/providers.js';
import { currentUser } from '../services/accounts.js';
import {
  recordUsage,
  refundQuota,
  reserveQuota,
  settleQuota,
  type Reservation,
} from '../services/billing.js';
import {
  acquireSlot,
  checkGroupRpm,
  releaseSlot,
  type RateLimitResult,
} from '../services/ratelimit.js';

/** 释放预扣（退款）——限流拒绝时撤销已预扣的额度。 */
const refundReservation = async (env: Env, reservation: Reservation): Promise<void> => {
  await refundQuota(env, reservation);
};

/** 限流拒绝的统一响应，附带 Retry-After。 */
const rateLimitResponse = (result: RateLimitResult): Response => {
  const message =
    result.reason === 'USER_CONCURRENCY'
      ? '同时进行的请求过多，请等待当前回复结束后再试'
      : '请求过于频繁，请稍后再试';
  const response = fail(message, 429, result.reason ?? 'RATE_LIMITED');
  if (result.retryAfterSeconds) response.headers.set('retry-after', String(result.retryAfterSeconds));
  return response;
};

const TITLE_SYSTEM =
  '请为下面这轮对话生成一个简短标题（不超过 16 个汉字或 8 个英文词），只输出标题本身，不要引号和标点。';

/** 用当前分组模型生成一个标题（失败不影响主流程） */
const generateTitle = async (
  group: Group,
  env: Env,
  model: string,
  question: string
): Promise<string | null> => {
  if (!question.trim()) return null;
  try {
    if (group.provider === 'deepseek' && group.apiKey) {
      return null; // DeepSeek 原生 title 由上游完成
    }
    const messages = [{ role: 'user' as const, content: question.slice(0, 500) }];
    if (group.provider === 'commandcode') {
      const events = commandCodeEvents(
        {
          baseUrl: group.apiBase || group.baseUrl,
          apiKey: group.apiKey,
          model,
          defaultEffort: env.CMD_CODE_DEFAULT_EFFORT,
        },
        { system: TITLE_SYSTEM, messages, thinking: false },
        AbortSignal.timeout(8000)
      );
      let text = '';
      for await (const event of events) {
        if (event.kind === 'text') text += event.text;
      }
      return text.trim().slice(0, 40) || null;
    }
    const events = openAiEvents(
      { url: chatUrl(group.apiBase || group.baseUrl), apiKey: group.apiKey, model },
      { system: TITLE_SYSTEM, messages, thinking: false },
      { stream: false },
      AbortSignal.timeout(8000)
    );
    let text = '';
    for await (const event of events) {
      if (event.kind === 'text') text += event.text;
    }
    return text.trim().slice(0, 40) || null;
  } catch {
    return null;
  }
};

/** 预搜索总预算：超时即降级为直接回答，绝不阻塞整轮生成。 */
const SEARCH_TIMEOUT_MS = 12_000;

/**
 * 带超时的预搜索。上游慢、挂起或报错都降级为空结果，由模型基于已有知识回答，
 * 保证用户总能尽快看到回复，而不是卡在「搜索中」。
 */
const searchWithBudget = async (
  mode: ReturnType<typeof searchMode>,
  query: string,
  signal: AbortSignal
): Promise<{ queries: string[]; sources: Awaited<ReturnType<typeof runSearch>>['sources']; error?: string }> => {
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  signal.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => controller.abort(), SEARCH_TIMEOUT_MS);
  try {
    const outcome = await runSearch(mode, query, controller.signal);
    return { queries: outcome.queries, sources: outcome.sources, error: outcome.error };
  } catch {
    return { queries: [query], sources: [], error: '联网检索超时或失败' };
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', onAbort);
  }
};

/** 组装非 DeepSeek 路径的内部事件流（含联网注入） */
async function* providerEvents(
  config: Config,
  env: Env,
  group: Group,
  body: IncomingBody,
  model: string,
  files: Awaited<ReturnType<typeof loadFileMap>>,
  signal: AbortSignal
): AsyncIterable<ProviderEvent> {
  const meta = extractMeta(body, files);
  const { system, messages } = toOpenAi(body, files, meta);

  let finalSystem = system;
  // 非 DeepSeek 模型没有 server tool 回传通道，只能「替它预搜索」；搜索不可用或失败时降级直答。
  if (meta.wantsSearch && meta.query) {
    const mode = searchMode(config, env, group);
    if (mode.kind === 'unavailable') {
      finalSystem = `${finalSystem}\n\n（联网检索不可用：${mode.reason}。请基于已有知识回答，并说明未能联网核实。）`;
    } else {
      const outcome = await searchWithBudget(mode, meta.query, signal);
      if (outcome.sources.length) {
        const context = buildSearchContext(outcome.queries, outcome.sources);
        finalSystem = finalSystem ? `${finalSystem}\n\n${context}` : context;
        yield { kind: 'search', queries: outcome.queries, sources: outcome.sources };
      } else {
        finalSystem = `${finalSystem}\n\n（联网检索没有返回结果${outcome.error ? `：${outcome.error}` : ''}。请基于已有知识回答，并说明未能联网核实。）`;
      }
    }
  }

  if (group.provider === 'commandcode') {
    yield* commandCodeEvents(
      {
        baseUrl: group.apiBase || group.baseUrl,
        apiKey: group.apiKey,
        model,
        defaultEffort: env.CMD_CODE_DEFAULT_EFFORT,
      },
      { system: finalSystem, messages, thinking: meta.thinking },
      signal
    );
    return;
  }
  yield* openAiEvents(
    { url: chatUrl(group.apiBase || group.baseUrl), apiKey: group.apiKey, model },
    { system: finalSystem, messages, thinking: meta.thinking },
    {},
    signal
  );
}

export const handleChat = async (request: Request, env: Env): Promise<Response> => {
  let body: IncomingBody;
  try {
    body = (await request.json()) as IncomingBody;
  } catch {
    return fail('请求体不是合法的 JSON', 400, 'BAD_REQUEST');
  }
  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    return fail('消息列表不能为空', 400, 'BAD_REQUEST');
  }
  const model = String(body.model ?? '');
  if (!model) return fail('请先选择模型', 400, 'BAD_REQUEST');

  const config = await readConfig(env);
  const candidates = resolveCandidates(config, model, body.groupId);
  if (!candidates.length) {
    return fail('未找到可用的模型路由，请让管理员先在管理台配置', 404, 'NOT_FOUND');
  }

  // 账号与额度：登录用户按套餐原子预扣；匿名请求需显式开启，且不计费、不写额度账本。
  const user = env.NEXTAI_DB ? await currentUser(request, env) : null;
  const anonymousAllowed = String(env.ANONYMOUS_CHAT ?? 'false').toLowerCase() === 'true';
  const requestId = crypto.randomUUID();
  const deviceId = request.headers.get('x-client-id') ?? undefined;
  let reservation: Reservation | null = null;

  if (user) {
    // 预扣用首个候选的供应商/模型估算 hold；真正结算按实际成功的候选。
    const primary = candidates[0];
    const reserved = await reserveQuota(env, String(user.id), primary.group.provider, primary.model, requestId);
    if (!reserved.ok || !reserved.reservation) {
      if (reserved.reason === 'NO_PLAN') return fail('没有可用套餐，请联系管理员', 403, 'NO_PLAN');
      return fail('额度已用尽，请升级套餐或稍后再试', 429, 'QUOTA_EXCEEDED');
    }
    reservation = reserved.reservation;
  } else if (!anonymousAllowed) {
    return fail('请先登录后再开始对话', 401, 'LOGIN_REQUIRED');
  }

  // 限流：分组 RPM + 用户并发。先用主候选所在分组做分组限流。
  const primaryGroup = candidates[0].group;
  const rpm = await checkGroupRpm(env, primaryGroup);
  if (!rpm.ok) {
    if (reservation) await refundReservation(env, reservation);
    return rateLimitResponse(rpm);
  }
  if (user && reservation) {
    const slot = await acquireSlot(
      env,
      String(user.id),
      requestId,
      reservation.plan.max_concurrent_requests
    );
    if (!slot.ok) {
      await refundReservation(env, reservation);
      return rateLimitResponse(slot);
    }
  }
  let slotReleased = false;
  const releaseOnce = () => {
    if (slotReleased || !user) return;
    slotReleased = true;
    void releaseSlot(env, requestId);
  };

  const files = await loadFileMap(env, body);
  const meta = extractMeta(body, files);
  const signal = request.signal;
  const titlePromise = meta.wantsTitle
    ? generateTitle(candidates[0].group, env, candidates[0].model, meta.query)
    : Promise.resolve(null);

  // 记账与结算：始终使用实际尝试的候选（供应商 + 上游模型）。
  // 注意：结算只负责额度/用量账本；并发槽由最终响应结束时统一释放，避免候选切换时误放。
  const makeSettle = (provider: string, upstreamModel: string, startedAt: number) => {
    let settled = false;
    return async (status: 'success' | 'failed' | 'cancelled', usage: Usage | null) => {
      if (settled) return;
      settled = true;
      if (reservation) {
        await settleQuota(env, reservation, { status, usage, provider, model: upstreamModel }).catch(
          () => undefined
        );
      }
      await recordUsage(env, {
        provider,
        model: upstreamModel,
        usage: status === 'success' ? usage : null,
        status,
        latencyMs: Date.now() - startedAt,
        requestId,
        deviceId,
        userId: user ? String(user.id) : null,
        rawUsage: usage ?? null,
      }).catch(() => undefined);
    };
  };

  /**
   * 尝试一个候选，返回可直接给客户端的 Response。
   * 只有在「尚未向客户端产生任何内容」时抛错，才允许切换到下一个候选。
   */
  const attempt = async (index: number): Promise<Response> => {
    const candidate = candidates[index];
    const { group, model: upstreamModel } = candidate;
    const provider = group.provider;
    const startedAt = Date.now();
    const settle = makeSettle(provider, upstreamModel, startedAt);

    if (provider === 'deepseek') {
      let usageGetter: (() => Usage | null) | null = null;
      const onEnd = (status: 'success' | 'failed' | 'cancelled') => {
        const usage = status === 'success' ? usageGetter?.() ?? null : null;
        void settle(status, usage);
      };
      try {
        const resolved = resolveAnthropic(body, files);
        const upstream = await anthropicPassthrough(
          { baseUrl: group.apiBase || group.baseUrl, apiKey: group.apiKey },
          resolved.body,
          signal
        );
        const piped = pipeWithUsage(upstream.body!, onEnd);
        usageGetter = piped.usage;
        return new Response(piped.body, { headers: sseHeaders() });
      } catch (error) {
        // 连接失败、非 2xx：可以尝试下一个候选；否则上报。
        if (index < candidates.length - 1 && !signal.aborted && !(error instanceof UpstreamHttpError && error.status === 401)) {
          throw error;
        }
        void settle(signal.aborted ? 'cancelled' : 'failed', null);
        throw error;
      }
    }

    // OpenAI 兼容 / Command Code / Google：预拉首个事件判断是否可用，失败则切候选。
    const source = providerEvents(config, env, group, body, upstreamModel, files, signal);
    const iterator = source[Symbol.asyncIterator]();
    let firstEvent: IteratorResult<ProviderEvent>;
    try {
      firstEvent = await iterator.next();
    } catch (error) {
      if (index < candidates.length - 1 && !signal.aborted) throw error;
      void settle(signal.aborted ? 'cancelled' : 'failed', null);
      throw error;
    }

    async function* merged(): AsyncIterable<ProviderEvent> {
      let finishEvent: (ProviderEvent & { kind: 'finish' }) | null = null;
      let first = firstEvent;
      try {
        while (!first.done) {
          const event = first.value;
          if (event.kind === 'finish') finishEvent = event;
          yield event;
          first = await iterator.next();
        }
        await settle('success', finishEvent?.usage ?? null);
      } catch (error) {
        await settle(signal.aborted ? 'cancelled' : 'failed', null);
        throw error;
      }
    }

    const stream = anthropicStream(merged(), { model, title: titlePromise });
    return new Response(stream, { headers: sseHeaders() });
  };

  let lastError: unknown = null;
  for (let index = 0; index < candidates.length; index += 1) {
    try {
      const response = await attempt(index);
      // 最终响应：流结束或取消时释放并发槽。
      if (!response.body) {
        releaseOnce();
        return response;
      }
      const reader = response.body.getReader();
      const released = new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            const { value, done } = await reader.read();
            if (done) {
              releaseOnce();
              controller.close();
              return;
            }
            controller.enqueue(value);
          } catch (error) {
            releaseOnce();
            controller.error(error);
          }
        },
        cancel(reason) {
          releaseOnce();
          return reader.cancel(reason);
        },
      });
      return new Response(released, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      });
    } catch (error) {
      lastError = error;
      // 客户端取消、鉴权错误等不应继续换供应商。
      if (signal.aborted) {
        releaseOnce();
        return fail('请求已取消', 499, 'ABORTED');
      }
      if (error instanceof UpstreamHttpError && (error.status === 401 || error.status === 403)) {
        releaseOnce();
        return fail(error.message, error.status, 'UPSTREAM_ERROR');
      }
    }
  }
  releaseOnce();
  if (lastError instanceof UpstreamHttpError) {
    return fail(lastError.message, lastError.status, 'UPSTREAM_ERROR');
  }
  if ((lastError as Error)?.name === 'AbortError') return fail('请求已取消', 499, 'ABORTED');
  return fail(
    (lastError as Error)?.message || '所有候选供应商均请求失败',
    502,
    'UPSTREAM_ERROR'
  );
};

/** /api/meta：站点状态与能力可用性 */
export const handleMeta = async (env: Env): Promise<Response> => {
  const config = await readConfig(env);
  const ds = deepseekGroup(config);
  const dsKey = ds?.apiKey || (env.DEEPSEEK_API_KEY_FALLBACK ?? '').trim();
  return json({
    ok: true,
    name: 'DeepSeek Chat',
    adminRequired: Boolean((env.ADMIN_PASSWORD ?? '').trim()),
    accessRequired: Boolean((env.ACCESS_PASSWORD ?? '').trim()),
    /** 是否开启账号体系；登录后可查看套餐额度 */
    accountEnabled: Boolean(env.NEXTAI_DB),
    /** 是否允许未登录聊天；默认关闭 */
    anonymousChat: String(env.ANONYMOUS_CHAT ?? 'false').toLowerCase() === 'true',
    configured: config.groups.some((group) => group.apiKey),
    groups: config.groups.length,
    search: {
      provider: dsKey ? 'deepseek' : config.searchFallback ? 'fallback' : 'none',
      available: Boolean(dsKey) || config.searchFallback,
      fallbackEnabled: config.searchFallback,
    },
    speech: {
      provider: dsKey ? 'deepseek' : 'none',
      available: Boolean(dsKey),
      reason: dsKey ? null : '语音需要在管理台配置 DeepSeek 官方 API Key',
    },
  });
};

/** /api/models：仅启用模型（附带 provider 能力标记） */
export const handleModels = async (env: Env): Promise<Response> => {
  const config = await readConfig(env);
  const dsKey = deepseekGroup(config)?.apiKey || (env.DEEPSEEK_API_KEY_FALLBACK ?? '').trim();
  const models = enabledModels(config).map((model) => ({
    groupId: model.groupId,
    groupName: model.groupName,
    provider: model.provider,
    id: model.id,
    displayName: model.displayName || prettyModelName(model.id),
    vision: model.provider !== 'deepseek',
    speech: Boolean(dsKey),
    search: model.provider === 'deepseek' ? Boolean(dsKey) : Boolean(dsKey),
  }));
  return json({ models });
};
