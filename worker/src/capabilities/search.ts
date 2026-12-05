/**
 * 联网能力路由（产品契约）：
 *   1) 聊天模型本身是 DeepSeek 官方 → 走原生 server tools（由 deepseekPassthrough 完成）。
 *   2) 聊天模型不是 DeepSeek → 用 DeepSeek 官方能力检索，再把来源注入当前模型回答。
 *   3) 没配置 DeepSeek 官方 Key → 明确报错；仅当管理员显式开启 searchFallback 才走 Bing/DDG。
 */

import type { Config, Env, Group } from '../types.js';
import type { Source } from '../lib/anthropic.js';
import { deepseekBase, deepseekKey } from '../store/config.js';
import { searchSources } from '../providers/deepseek.js';
import { webSearch } from '../lib/reusable/search.js';

export type SearchMode =
  | { kind: 'deepseek-native' }
  | { kind: 'deepseek-orchestrated'; baseUrl: string; apiKey: string }
  | { kind: 'fallback' }
  | { kind: 'unavailable'; reason: string };

export const searchMode = (config: Config, env: Env, group: Group): SearchMode => {
  if (group.provider === 'deepseek' && group.apiKey) {
    return { kind: 'deepseek-native' };
  }
  const apiKey = deepseekKey(config, env);
  if (apiKey) {
    return { kind: 'deepseek-orchestrated', baseUrl: deepseekBase(config), apiKey };
  }
  if (config.searchFallback) {
    return { kind: 'fallback' };
  }
  return {
    kind: 'unavailable',
    reason:
      '联网搜索需要配置 DeepSeek 官方 API Key。请在管理台添加 DeepSeek 官方分组，或让管理员开启兜底搜索。',
  };
};

export interface SearchOutcome {
  sources: Source[];
  queries: string[];
  engine: string;
  error?: string;
}

export const runSearch = async (
  mode: SearchMode,
  query: string,
  signal: AbortSignal
): Promise<SearchOutcome> => {
  const queries = [query];
  if (mode.kind === 'deepseek-orchestrated') {
    const sources = await searchSources({ baseUrl: mode.baseUrl, apiKey: mode.apiKey }, query, signal);
    return { sources, queries, engine: 'deepseek' };
  }
  if (mode.kind === 'fallback') {
    const outcome = await webSearch(query, 5);
    return {
      sources: outcome.results.map((item) => ({
        title: item.title,
        url: item.url,
        snippet: item.snippet,
      })),
      queries,
      engine: outcome.engine,
      error: outcome.error,
    };
  }
  return { sources: [], queries, engine: 'none' };
};

/** 把来源拼成给当前模型 system 上下文的文本 */
export const buildSearchContext = (queries: string[], sources: Source[]): string => {
  const header = [
    '你已开启联网搜索。下面是刚刚检索到的网页摘要，是回答问题的主要依据。',
    '回答时优先使用这些信息；如果摘要不足以回答，请明确说明，不要编造。正文里引用某条来源时，用 [序号] 标注。',
    `搜索词：${queries.join(' / ')}`,
    '',
  ];
  const lines = sources.map(
    (source, index) => `${index + 1}. ${source.title}\n   ${source.url}\n   ${source.snippet ?? ''}`
  );
  return [...header, ...lines].join('\n');
};
