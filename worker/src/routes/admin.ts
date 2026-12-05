/**
 * 管理接口：分组增删改、模型同步、预设接入、能力开关。
 * Key 只存服务端；任何响应都只返回掩码。
 */

import type { Env, Group, ModelEntry, ProviderId, PublishedCandidate } from '../types.js';
import { fail, json, readJson, upstreamMessage, normalizeBase, joinUrl } from '../lib/http.js';
import {
  PRESETS,
  catalogFor,
  isCommandCodeOfficial,
  prettyModelName,
  presetModels,
  GOOGLE_MODELS_URL,
  GOOGLE_OPENAI_BASE,
} from '../lib/reusable/providers.js';
import { readConfig, writeConfig, publicGroup, enabledModels } from '../store/config.js';
import { deepseekGroup } from '../store/config.js';

const modelUrls = (baseUrl: string): string[] => {
  const base = normalizeBase(baseUrl);
  if (!base) return [];
  if (/\/v\d+$/i.test(base)) return [joinUrl(base, '/models')];
  return Array.from(new Set([joinUrl(base, '/v1/models'), joinUrl(base, '/models')]));
};

interface RemoteModel {
  id: string;
}

const extractModels = (payload: unknown): RemoteModel[] => {
  const raw: unknown[] = Array.isArray(payload)
    ? payload
    : Array.isArray((payload as { data?: unknown[] })?.data)
      ? (payload as { data: unknown[] }).data
      : Array.isArray((payload as { models?: unknown[] })?.models)
        ? (payload as { models: unknown[] }).models
        : [];
  const out: RemoteModel[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const id =
      typeof item === 'string'
        ? item
        : item && typeof item === 'object'
          ? ((item as Record<string, unknown>).id ??
            (item as Record<string, unknown>).name ??
            (item as Record<string, unknown>).model)
          : undefined;
    if (typeof id === 'string' && id && !seen.has(id)) {
      seen.add(id);
      out.push({ id });
    }
  }
  return out;
};

const fetchModelList = async (
  baseUrl: string,
  apiKey: string
): Promise<{ models: RemoteModel[]; resolvedBase: string; tried: string[] }> => {
  const tried: string[] = [];
  let lastError = '';
  for (const url of modelUrls(baseUrl)) {
    tried.push(url);
    let response: Response;
    try {
      response = await fetch(url, {
        headers: { authorization: `Bearer ${apiKey}`, accept: 'application/json' },
      });
    } catch (error) {
      lastError = `无法连接 ${url}：${(error as Error).message}`;
      continue;
    }
    const text = await response.text();
    if (!response.ok) {
      lastError = upstreamMessage(response.status, text);
      continue;
    }
    let payload: unknown;
    try {
      payload = JSON.parse(text);
    } catch {
      lastError = `${url} 返回的不是 JSON，可能不是 OpenAI 兼容接口`;
      continue;
    }
    const list = extractModels(payload);
    if (!list.length) {
      lastError = `${url} 返回的模型列表为空`;
      continue;
    }
    return { models: list, resolvedBase: url.replace(/\/models$/i, ''), tried };
  }
  const error = new Error(lastError || '无法获取模型列表') as Error & { tried?: string[] };
  error.tried = tried;
  throw error;
};

const normalizeModels = (models: ModelEntry[] | undefined): ModelEntry[] => {
  if (!Array.isArray(models)) return [];
  const seen = new Set<string>();
  const out: ModelEntry[] = [];
  for (const model of models) {
    const id = typeof model?.id === 'string' ? model.id.trim() : '';
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({ id, displayName: (model.displayName ?? '').trim(), enabled: model.enabled !== false });
  }
  return out;
};

const providerOf = (value: unknown): ProviderId =>
  value === 'deepseek' || value === 'commandcode' || value === 'google' ? value : 'openai';

/**
 * Google AI Studio 的原生 models 接口需要 x-goog-api-key，且返回 { models: [{ name: 'models/...' }] }。
 * 统一转成 OpenAI 风格的 { id }，并过滤掉不支持对话生成的模型。
 */
const fetchGoogleModels = async (
  apiKey: string
): Promise<{ models: { id: string; displayName: string }[]; resolvedBase: string; tried: string[] }> => {
  const url = GOOGLE_MODELS_URL;
  let response: Response;
  try {
    response = await fetch(url, {
      headers: { 'x-goog-api-key': apiKey, accept: 'application/json' },
    });
  } catch (error) {
    throw new Error(`无法连接 Google AI Studio：${(error as Error).message}`);
  }
  const text = await response.text();
  if (!response.ok) throw new Error(upstreamMessage(response.status, text));
  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    throw new Error('Google 返回的不是 JSON');
  }
  const raw = Array.isArray((payload as { models?: unknown[] })?.models)
    ? (payload as { models: unknown[] }).models
    : [];
  const models: { id: string; displayName: string }[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const record = item as Record<string, unknown>;
    const name = typeof record.name === 'string' ? record.name : '';
    const id = name.replace(/^models\//, '');
    if (!id || seen.has(id)) continue;
    const methods = Array.isArray(record.supportedGenerationMethods)
      ? (record.supportedGenerationMethods as unknown[])
      : [];
    if (methods.length && !methods.includes('generateContent')) continue;
    seen.add(id);
    models.push({ id, displayName: prettyModelName(id) });
  }
  if (!models.length) throw new Error('Google 返回的模型列表为空');
  return { models, resolvedBase: GOOGLE_OPENAI_BASE, tried: [url] };
};

export const handleAdmin = async (
  request: Request,
  env: Env,
  segments: string[]
): Promise<Response> => {
  const method = request.method.toUpperCase();
  const config = await readConfig(env);
  const path = segments;

  /** GET /api/admin/config */
  if (path[0] === 'config' && path.length === 1 && method === 'GET') {
    const ds = deepseekGroup(config);
    const dsKey = ds?.apiKey || (env.DEEPSEEK_API_KEY_FALLBACK ?? '').trim();
    return json({
      groups: config.groups.map(publicGroup),
      models: enabledModels(config),
      publishedModels: config.publishedModels,
      searchFallback: config.searchFallback,
      capabilities: {
        deepseekKey: Boolean(dsKey),
        deepseekFromEnv: Boolean(!ds?.apiKey && (env.DEEPSEEK_API_KEY_FALLBACK ?? '').trim()),
        search: Boolean(dsKey) || config.searchFallback,
        speech: Boolean(dsKey),
      },
      presets: Object.values(PRESETS).map((preset) => ({
        id: preset.id,
        name: preset.name,
        hint: preset.hint,
        keyPlaceholder: preset.keyPlaceholder,
        baseUrl: preset.baseUrl,
        models: preset.models.map((m) => ({ id: m.id, displayName: m.displayName })),
        catalog: preset.catalog,
      })),
    });
  }

  /** POST /api/admin/settings —— 能力开关 */
  if (path[0] === 'settings' && path.length === 1 && method === 'POST') {
    const body = await readJson<{ searchFallback?: boolean }>(request);
    if (typeof body.searchFallback === 'boolean') config.searchFallback = body.searchFallback;
    await writeConfig(env, config);
    return json({ ok: true, searchFallback: config.searchFallback });
  }

  /** POST /api/admin/presets —— 一键接入官方供应商（只需 Key，URL 自动） */
  if (path[0] === 'presets' && path.length === 1 && method === 'POST') {
    const body = await readJson<{ provider?: string; apiKey?: string; name?: string }>(request);
    const provider = providerOf(body.provider);
    if (provider !== 'deepseek' && provider !== 'commandcode' && provider !== 'google') {
      return fail('该预设不可用，请使用「新增分组」手动配置', 400, 'BAD_REQUEST');
    }
    const apiKey = (body.apiKey ?? '').trim();
    if (!apiKey) return fail('请填写 API Key');
    if (config.groups.some((group) => group.provider === provider && group.apiKey === apiKey)) {
      return fail('该密钥已经添加过了', 400, 'DUPLICATE');
    }
    const preset = PRESETS[provider];
    const now = Date.now();

    // Google：接入时必须成功拉取真实模型，否则直接报错（避免建出空壳分组）。
    // 拉到的模型全部放进 available 池，但默认不启用，由管理员按需勾选上架。
    let models = presetModels(provider);
    let available = preset.catalog.slice();
    if (provider === 'google') {
      try {
        const fetched = await fetchGoogleModels(apiKey);
        models = [];
        available = fetched.models.map((model) => model.id);
      } catch (error) {
        return fail(
          `获取 Google 模型失败，请检查 API Key：${(error as Error).message}`,
          400,
          'GOOGLE_MODELS_FAILED'
        );
      }
    }

    const group: Group = {
      id: crypto.randomUUID(),
      name: (body.name ?? '').trim() || preset.name,
      provider,
      apiKey,
      baseUrl: preset.baseUrl,
      apiBase: provider === 'deepseek' || provider === 'google' ? preset.baseUrl : '',
      models,
      available,
      createdAt: now,
      updatedAt: now,
    };
    config.groups.push(group);
    await writeConfig(env, config);
    return json({ group: publicGroup(group) }, 201);
  }

  /** POST /api/admin/groups */
  if (path[0] === 'groups' && path.length === 1 && method === 'POST') {
    const body = await readJson<{
      name?: string;
      provider?: string;
      apiKey?: string;
      baseUrl?: string;
      models?: ModelEntry[];
      available?: string[];
      rpm?: number;
    }>(request);
    const name = (body.name ?? '').trim();
    const baseUrl = (body.baseUrl ?? '').trim();
    const apiKey = (body.apiKey ?? '').trim();
    if (!name) return fail('请填写分组名称');
    if (!baseUrl) return fail('请填写请求 URL');
    if (!apiKey) return fail('请填写 API Key');
    const now = Date.now();
    const group: Group = {
      id: crypto.randomUUID(),
      name,
      provider: providerOf(body.provider),
      apiKey,
      baseUrl,
      apiBase: '',
      models: normalizeModels(body.models),
      available: Array.isArray(body.available) ? body.available : [],
      rpm: typeof body.rpm === 'number' && body.rpm > 0 ? Math.floor(body.rpm) : undefined,
      createdAt: now,
      updatedAt: now,
    };
    config.groups.push(group);
    await writeConfig(env, config);
    return json({ group: publicGroup(group) }, 201);
  }

  /** /api/admin/groups/:id */
  if (path[0] === 'groups' && path[1]) {
    const index = config.groups.findIndex((group) => group.id === path[1]);
    if (index < 0) return fail('分组不存在', 404, 'NOT_FOUND');
    const group = config.groups[index];

    if (path.length === 2 && method === 'PUT') {
      const body = await readJson<{
        name?: string;
        apiKey?: string;
        baseUrl?: string;
        apiBase?: string;
        provider?: string;
        models?: ModelEntry[];
        available?: string[];
        rpm?: number;
      }>(request);
      if (body.name !== undefined) {
        const name = body.name.trim();
        if (!name) return fail('分组名称不能为空');
        group.name = name;
      }
      if (body.rpm !== undefined) {
        group.rpm = typeof body.rpm === 'number' && body.rpm > 0 ? Math.floor(body.rpm) : undefined;
      }
      if (body.baseUrl !== undefined) {
        const baseUrl = body.baseUrl.trim();
        if (!baseUrl) return fail('请求 URL 不能为空');
        if (baseUrl !== group.baseUrl) group.apiBase = '';
        group.baseUrl = baseUrl;
      }
      if (body.apiBase !== undefined) group.apiBase = body.apiBase.trim();
      if (body.provider !== undefined) group.provider = providerOf(body.provider);
      if (body.apiKey !== undefined && body.apiKey.trim()) group.apiKey = body.apiKey.trim();
      if (body.models !== undefined) group.models = normalizeModels(body.models);
      if (body.available !== undefined) group.available = body.available;
      group.updatedAt = Date.now();
      config.groups[index] = group;
      await writeConfig(env, config);
      return json({ group: publicGroup(group) });
    }

    if (path.length === 2 && method === 'DELETE') {
      config.groups.splice(index, 1);
      await writeConfig(env, config);
      return json({ ok: true });
    }

    /** POST /api/admin/groups/:id/models */
    if (path[2] === 'models' && path.length === 3 && method === 'POST') {
      const body = await readJson<{
        action?: 'add' | 'remove' | 'toggle' | 'rename' | 'set-enabled';
        id?: string;
        ids?: string[];
        enabled?: boolean;
        displayName?: string;
      }>(request);

      // 新增的模型默认不上架（enabled: false），由管理员显式勾选，避免一次接入就全量开放。
      const applyAdd = (id: string) => {
        const modelId = id.trim();
        if (!modelId) return;
        if (group.models.some((m) => m.id === modelId)) return;
        group.models.push({ id: modelId, displayName: '', enabled: false });
        if (!group.available.includes(modelId)) group.available.push(modelId);
      };
      const targets = () => (body.ids?.length ? body.ids : body.id ? [body.id] : []);

      if (body.action === 'add') {
        const ids = targets();
        if (!ids.length) return fail('请指定要添加的模型');
        for (const id of ids) applyAdd(id);
      } else if (body.action === 'remove') {
        const ids = targets();
        if (!ids.length) return fail('请指定要删除的模型');
        group.models = group.models.filter((m) => !ids.includes(m.id));
      } else if (body.action === 'toggle') {
        const target = group.models.find((m) => m.id === body.id);
        if (!target) return fail('模型不存在', 404, 'NOT_FOUND');
        target.enabled = body.enabled !== false;
      } else if (body.action === 'set-enabled') {
        // 批量启停或批量上下架：ids 为空时作用于全部模型
        const ids = body.ids?.length ? body.ids : null;
        const enabled = body.enabled !== false;
        for (const model of group.models) {
          if (!ids || ids.includes(model.id)) model.enabled = enabled;
        }
      } else if (body.action === 'rename') {
        const target = group.models.find((m) => m.id === body.id);
        if (!target) return fail('模型不存在', 404, 'NOT_FOUND');
        target.displayName = (body.displayName ?? '').trim().slice(0, 40);
      } else {
        return fail('未知操作', 400, 'BAD_REQUEST');
      }

      group.updatedAt = Date.now();
      config.groups[index] = group;
      await writeConfig(env, config);
      return json({ group: publicGroup(group) });
    }
  }

  /** /api/admin/published —— 上架模型（公开模型 → 多候选供应商）管理 */
  if (path[0] === 'published') {
    const normalizeCandidates = (input: unknown): PublishedCandidate[] => {
      if (!Array.isArray(input)) return [];
      return input
        .filter((c): c is PublishedCandidate => Boolean(c) && typeof c.groupId === 'string' && typeof c.model === 'string')
        .map((c) => ({ groupId: c.groupId, model: c.model, priority: typeof c.priority === 'number' ? c.priority : undefined }));
    };

    if (path.length === 1 && method === 'GET') {
      return json({ publishedModels: config.publishedModels });
    }

    if (path.length === 1 && method === 'POST') {
      const body = await readJson<{
        id?: string; displayName?: string; provider?: ProviderId;
        candidates?: unknown; enabled?: boolean;
      }>(request);
      const id = (body.id ?? '').trim();
      if (!/^[A-Za-z0-9._:-]{1,80}$/.test(id)) return fail('模型 id 非法');
      const candidates = normalizeCandidates(body.candidates);
      if (!candidates.length) return fail('至少需要一个候选供应商模型');
      const now = Date.now();
      const existing = config.publishedModels.find((item) => item.id === id);
      if (existing) {
        existing.displayName = body.displayName?.trim() || existing.displayName;
        if (body.provider) existing.provider = body.provider;
        existing.candidates = candidates;
        existing.enabled = body.enabled !== false;
        existing.updatedAt = now;
      } else {
        config.publishedModels.push({
          id,
          displayName: body.displayName?.trim() || id,
          provider: body.provider,
          candidates,
          enabled: body.enabled !== false,
          createdAt: now,
          updatedAt: now,
        });
      }
      await writeConfig(env, config);
      return json({ publishedModels: config.publishedModels });
    }

    if (path.length === 2 && method === 'DELETE') {
      config.publishedModels = config.publishedModels.filter((item) => item.id !== path[1]);
      await writeConfig(env, config);
      return json({ ok: true });
    }
  }

  /** POST /api/admin/sync */
  if (path[0] === 'sync' && method === 'POST') {
    const body = await readJson<{ groupId?: string; baseUrl?: string; apiKey?: string }>(request);
    let baseUrl = (body.baseUrl ?? '').trim();
    let apiKey = (body.apiKey ?? '').trim();
    let group: Group | undefined;
    if (body.groupId) {
      group = config.groups.find((g) => g.id === body.groupId);
      if (!group) return fail('分组不存在', 404, 'NOT_FOUND');
      baseUrl = baseUrl || group.baseUrl;
      apiKey = apiKey || group.apiKey;
    }
    if (!baseUrl) return fail('请先填写请求 URL');
    if (!apiKey) return fail('请先填写 API Key');
    const provider = group?.provider ?? 'openai';

    // Google AI Studio：走原生 models 接口（x-goog-api-key），一键刷新全部 Gemini 模型
    if (provider === 'google') {
      try {
        const result = await fetchGoogleModels(apiKey);
        if (group) {
          const remoteIds = result.models.map((m) => m.id);
          group.available = remoteIds.slice();
          // 只更新模型清单；已启用/已改名的保留，新出现的模型一律不自动启用，由管理员显式勾选。
          const existing = new Map(group.models.map((m) => [m.id, m]));
          group.models = result.models.map((remote) => ({
            id: remote.id,
            displayName: existing.get(remote.id)?.displayName || remote.displayName,
            enabled: existing.get(remote.id)?.enabled === true,
          }));
          group.apiBase = result.resolvedBase;
          group.updatedAt = Date.now();
          await writeConfig(env, config);
        }
        return json({
          models: result.models,
          resolvedBase: result.resolvedBase,
          tried: result.tried,
          source: 'remote',
          group: group ? publicGroup(group) : null,
        });
      } catch (error) {
        return json(
          { error: { message: (error as Error).message, code: 'SYNC_FAILED', tried: [] } },
          502
        );
      }
    }

    if (provider === 'commandcode' && isCommandCodeOfficial(baseUrl)) {
      const catalog = catalogFor('commandcode');
      if (group) {
        group.available = catalog.slice();
        group.updatedAt = Date.now();
        await writeConfig(env, config);
      }
      return json({
        models: catalog.map((id) => ({ id })),
        resolvedBase: baseUrl,
        tried: [],
        source: 'catalog',
        group: group ? publicGroup(group) : null,
      });
    }

    try {
      const result = await fetchModelList(baseUrl, apiKey);
      if (group) {
        const remoteIds = result.models.map((m) => m.id);
        group.available = Array.from(new Set([...remoteIds, ...group.models.map((m) => m.id)]));
        // 同步只更新可用模型池，不自动上架；新模型需管理员显式启用。
        group.apiBase = result.resolvedBase;
        group.updatedAt = Date.now();
        await writeConfig(env, config);
      }
      return json({
        models: result.models.map((m) => ({ id: m.id, displayName: prettyModelName(m.id) })),
        resolvedBase: result.resolvedBase,
        tried: result.tried,
        source: 'remote',
        group: group ? publicGroup(group) : null,
      });
    } catch (error) {
      const tried = (error as Error & { tried?: string[] }).tried ?? [];
      return json({ error: { message: (error as Error).message, code: 'SYNC_FAILED', tried } }, 502);
    }
  }

  return fail('未知的管理接口', 404, 'NOT_FOUND');
};
