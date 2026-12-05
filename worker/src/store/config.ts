/**
 * 配置存储：供应商分组、模型目录、能力开关都放在单个 KV key 里（v2）。
 * 旧的 v1（只有 groups）会被无损读取，下一次写入自动升级。
 */

import type {
  Config,
  Env,
  Group,
  ProviderId,
  PublicGroup,
  PublishedModel,
} from '../types.js';
import { maskKey } from '../lib/http.js';

const CONFIG_KEY = 'next-chat:config:v2';
const LEGACY_CONFIG_KEY = 'next-chat:config:v1';

const emptyConfig = (): Config => ({
  version: 2,
  groups: [],
  searchFallback: false,
  publishedModels: [],
});

const normalizePublished = (input: Partial<PublishedModel>): PublishedModel => ({
  id: String(input.id ?? ''),
  displayName: input.displayName ? String(input.displayName) : undefined,
  provider: input.provider,
  candidates: Array.isArray(input.candidates)
    ? input.candidates
        .filter((c) => c && typeof c.groupId === 'string' && typeof c.model === 'string')
        .map((c) => ({ groupId: c.groupId, model: c.model, priority: c.priority }))
    : [],
  enabled: input.enabled !== false,
  createdAt: input.createdAt ?? Date.now(),
  updatedAt: input.updatedAt ?? Date.now(),
});

const normalizeGroup = (group: Partial<Group>): Group => {
  const provider: ProviderId =
    group.provider === 'deepseek' ||
    group.provider === 'commandcode' ||
    group.provider === 'google'
      ? group.provider
      : 'openai';
  return {
    id: group.id ?? '',
    name: group.name ?? '',
    provider,
    apiKey: group.apiKey ?? '',
    baseUrl: group.baseUrl ?? '',
    apiBase: group.apiBase ?? '',
    models: (group.models ?? []).map((model) => ({
      id: model.id,
      displayName: model.displayName ?? '',
      enabled: model.enabled !== false,
    })),
    available: Array.isArray(group.available) ? group.available : [],
    rpm: typeof group.rpm === 'number' && group.rpm > 0 ? Math.floor(group.rpm) : undefined,
    createdAt: group.createdAt ?? Date.now(),
    updatedAt: group.updatedAt ?? Date.now(),
  };
};

export const readConfig = async (env: Env): Promise<Config> => {
  const raw = (await env.CONFIG_KV.get(CONFIG_KEY)) ?? (await env.CONFIG_KV.get(LEGACY_CONFIG_KEY));
  if (!raw) return emptyConfig();
  try {
    const parsed = JSON.parse(raw) as Partial<Config> & { groups?: unknown };
    if (!parsed || !Array.isArray(parsed.groups)) return emptyConfig();
    return {
      version: 2,
      groups: parsed.groups.map((group) => normalizeGroup(group as Partial<Group>)),
      searchFallback: parsed.searchFallback === true,
      publishedModels: Array.isArray((parsed as { publishedModels?: unknown }).publishedModels)
        ? ((parsed as { publishedModels: Partial<PublishedModel>[] }).publishedModels).map(normalizePublished)
        : [],
    };
  } catch {
    return emptyConfig();
  }
};

export const writeConfig = async (env: Env, config: Config): Promise<void> => {
  await env.CONFIG_KV.put(CONFIG_KEY, JSON.stringify({ ...config, version: 2 }));
};

export const publicGroup = (group: Group): PublicGroup => ({
  ...group,
  apiKey: maskKey(group.apiKey),
  hasKey: Boolean(group.apiKey),
});

/** 找到 DeepSeek 官方分组（优先有 Key 的）；否则回退到环境变量兜底 Key */
export const deepseekGroup = (config: Config): Group | undefined =>
  config.groups.find((group) => group.provider === 'deepseek' && group.apiKey);

export const deepseekKey = (config: Config, env: Env): string =>
  deepseekGroup(config)?.apiKey || (env.DEEPSEEK_API_KEY_FALLBACK ?? '').trim();

export const deepseekBase = (config: Config): string => {
  const group = deepseekGroup(config);
  if (group) return group.apiBase || group.baseUrl;
  return 'https://api.deepseek.com';
};

/** 按显式 groupId 或模型 id 定位分组；未指定时返回第一个有 Key 的分组 */
export const resolveGroup = (
  config: Config,
  model: string,
  groupId?: string
): Group | undefined => {
  if (groupId) {
    const byId = config.groups.find((group) => group.id === groupId);
    if (byId) return byId;
  }
  const byModel = config.groups.find((group) =>
    group.models.some((entry) => entry.id === model)
  );
  if (byModel) return byModel;
  return config.groups.find((group) => group.apiKey);
};

export interface RouteCandidate {
  group: Group;
  /** 上游真实模型 id（可能与公开模型 id 不同） */
  model: string;
}

const hasKey = (group: Group | undefined): boolean => Boolean(group && group.apiKey);

/**
 * 把用户请求的模型解析成有序候选路由：
 *   1) 命中上架模型 → 按其 candidates 顺序展开成 {group, upstreamModel}；
 *   2) 否则退化为单个分组解析（旧行为）。
 * 过滤掉没有分组或没有 Key 的候选，保证只返回可用的。
 */
export const resolveCandidates = (
  config: Config,
  model: string,
  groupId?: string
): RouteCandidate[] => {
  const published = config.publishedModels.find(
    (item) => item.id === model && item.enabled !== false
  );
  if (published) {
    const candidates = [...published.candidates]
      .map((candidate, index) => ({ candidate, index }))
      .sort((a, b) => (a.candidate.priority ?? a.index) - (b.candidate.priority ?? b.index))
      .map(({ candidate }) => {
        const group = config.groups.find((g) => g.id === candidate.groupId);
        return group ? { group, model: candidate.model } : null;
      })
      .filter((item): item is RouteCandidate => Boolean(item) && hasKey(item!.group));
    if (candidates.length) return candidates;
  }
  const group = resolveGroup(config, model, groupId);
  return group ? [{ group, model }] : [];
};

const toModel = (group: Group, id: string, displayName?: string) => ({
  groupId: group.id,
  groupName: group.name,
  provider: group.provider,
  id,
  displayName: displayName || id,
});

/** 聊天页可见模型：优先上架路由表；没配置时沿用分组内启用的模型。 */
export const enabledModels = (config: Config) => {
  const published = config.publishedModels.filter(
    (item) => item.enabled !== false && item.candidates.length > 0
  );
  if (published.length) {
    return published.map((item) => {
      const first = item.candidates
        .map((c) => config.groups.find((g) => g.id === c.groupId))
        .find(hasKey);
      return {
        groupId: first?.id ?? '',
        groupName: first?.name ?? '路由',
        provider: item.provider ?? first?.provider ?? 'openai',
        id: item.id,
        displayName: item.displayName || item.id,
      };
    });
  }
  return config.groups.flatMap((group) =>
    group.models
      .filter((model) => model.enabled !== false)
      .map((model) => toModel(group, model.id, model.displayName))
  );
};

export const isThinkingModel = (id: string): boolean =>
  /reasoner|thinking|reasoning|-r1\b|o[1-4]-|deepseek-v4-(pro|flash)$/i.test(id);
