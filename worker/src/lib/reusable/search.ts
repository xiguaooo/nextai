/**
 * 联网搜索
 *
 * 不依赖任何搜索 API Key：先用 Bing 的 RSS 输出（免密钥、结构稳定），
 * 失败再退回 DuckDuckGo 的 HTML 结果页。两条都失败就返回空，
 * 由上层在对话里如实说明「本次未能联网」，而不是伪造结果。
 */

export interface SearchResult {
  title: string;
  url: string;
  snippet: string;
}

export interface SearchOutcome {
  results: SearchResult[];
  engine: string;
  error?: string;
}

const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

function stripTags(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<[^>]+>/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function decodeEntities(text: string): string {
  return text
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x27;/g, "'")
    .replace(/&#(\d+);/g, (_m, code: string) => String.fromCodePoint(Number(code)))
    .replace(/&amp;/g, '&');
}

function unwrapCdata(text: string): string {
  return text.replace(/^<!\[CDATA\[/, '').replace(/\]\]>$/, '');
}

function clean(text: string): string {
  return decodeEntities(stripTags(unwrapCdata(text)));
}

async function fetchWithTimeout(url: string, timeoutMs: number): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      headers: {
        'user-agent': UA,
        accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
      },
      signal: controller.signal,
      redirect: 'follow',
    });
  } finally {
    clearTimeout(timer);
  }
}

async function bingRss(query: string, limit: number): Promise<SearchResult[]> {
  const url = `https://www.bing.com/search?format=rss&count=${limit + 3}&q=${encodeURIComponent(
    query
  )}`;
  const response = await fetchWithTimeout(url, 7000);
  if (!response.ok) throw new Error(`Bing ${response.status}`);
  const xml = await response.text();
  const results: SearchResult[] = [];
  const itemRe = /<item>([\s\S]*?)<\/item>/gi;
  let match: RegExpExecArray | null;
  while ((match = itemRe.exec(xml)) && results.length < limit) {
    const item = match[1];
    const pick = (tag: string) => {
      const found = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, 'i').exec(item);
      return found ? clean(found[1]) : '';
    };
    const title = pick('title');
    const link = pick('link');
    const description = pick('description');
    if (title && /^https?:\/\//i.test(link)) {
      results.push({ title, url: link, snippet: description.slice(0, 400) });
    }
  }
  return results;
}

function unwrapDuckUrl(href: string): string {
  const normalized = href.startsWith('//') ? `https:${href}` : href;
  try {
    const parsed = new URL(normalized, 'https://duckduckgo.com');
    const target = parsed.searchParams.get('uddg');
    if (target) return decodeURIComponent(target);
    return parsed.toString();
  } catch {
    return normalized;
  }
}

async function duckHtml(query: string, limit: number): Promise<SearchResult[]> {
  const response = await fetchWithTimeout(
    `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`,
    8000
  );
  if (!response.ok) throw new Error(`DuckDuckGo ${response.status}`);
  const html = await response.text();

  const results: SearchResult[] = [];
  const linkRe =
    /<a[^>]+class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  const snippetRe =
    /<a[^>]+class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/a>/gi;

  const snippets: string[] = [];
  let snippetMatch: RegExpExecArray | null;
  while ((snippetMatch = snippetRe.exec(html))) snippets.push(clean(snippetMatch[1]));

  let linkMatch: RegExpExecArray | null;
  let index = 0;
  while ((linkMatch = linkRe.exec(html)) && results.length < limit) {
    const url = unwrapDuckUrl(decodeEntities(linkMatch[1]));
    const title = clean(linkMatch[2]);
    if (!title || !/^https?:\/\//i.test(url)) {
      index += 1;
      continue;
    }
    results.push({ title, url, snippet: (snippets[index] ?? '').slice(0, 400) });
    index += 1;
  }
  return results;
}

/**
 * 把「帮我总结一下 XXX 是什么」这类指令句收紧成可检索的关键词。
 * 只是启发式：拿不准时退回原文，宁可搜得宽也不搜错。
 */
export function normalizeQuery(raw: string): string {
  const text = raw.replace(/\s+/g, ' ').trim();
  if (!text) return '';
  let query = text
    .replace(/^(请|麻烦|帮我|帮忙|劳驾|能不能|能否|可以|你)+/u, '')
    .replace(/^(再|先)?(帮我|给我)?(总结|分析|解释|介绍|整理|概括|翻译|梳理|看看|看一下|说说|讲讲|聊聊)(一下|下|一遍)?/u, '')
    .replace(/[，,。.！!？?；;：:]+$/u, '')
    .trim();
  // 砍完太短说明原句本身就是关键词，用回原文
  if (query.length < 2) query = text;
  return query.slice(0, 120);
}

export async function webSearch(query: string, limit = 5): Promise<SearchOutcome> {
  const trimmed = normalizeQuery(query);
  if (!trimmed) return { results: [], engine: 'none', error: '搜索词为空' };

  const engines: Array<{ name: string; run: (q: string, n: number) => Promise<SearchResult[]> }> = [
    { name: 'bing', run: bingRss },
    { name: 'duckduckgo', run: duckHtml },
  ];

  let lastError = '';
  for (const engine of engines) {
    try {
      const results = await engine.run(trimmed, limit);
      if (results.length) return { results, engine: engine.name };
      lastError = `${engine.name} 没有返回结果`;
    } catch (error) {
      lastError = `${engine.name}: ${(error as Error).message}`;
    }
  }
  return { results: [], engine: 'none', error: lastError || '搜索失败' };
}

/** 把搜索结果拼成给模型的系统上下文 */
export function buildSearchContext(results: SearchResult[]): string {
  const lines = results.map((item, index) => {
    const source = `${index + 1}. ${item.title}\n   ${item.url}\n   ${item.snippet}`;
    return source;
  });
  return [
    '你已开启联网搜索。下面是刚刚检索到的网页摘要，是回答问题的主要依据。',
    '回答时请优先使用这些信息；如果摘要不足以回答，请明确说明，不要编造。',
    '正文里引用某条来源时，用 [序号] 标注。',
    '',
    ...lines,
  ].join('\n');
}

/** 取最后一条用户消息的纯文本作为搜索词 */
export function searchQueryFrom(messages: any[]): string {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (message?.role !== 'user') continue;
    const content = message.content;
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
      return content
        .filter((part: any) => part?.type === 'text')
        .map((part: any) => part.text)
        .join(' ');
    }
  }
  return '';
}
