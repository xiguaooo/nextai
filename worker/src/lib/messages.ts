/**
 * 请求翻译：把 upstream demo 发来的 Anthropic 兼容请求体解析成两种形态：
 *   1) resolveAnthropic：直接把附件内联后转发给 DeepSeek 官方 Anthropic 接口；
 *   2) toOpenAi：翻译成 OpenAI chat/completions 的消息数组，供兼容接口与 Command Code 使用。
 *
 * 附件由本 Worker 在 /anthropic/v1/files 解析并存入 KV；这里按 file_id 取回内容，
 * 图片内联为 base64，文档内联为文本。
 */

import type { Env } from '../types.js';
import { getFile, type StoredFile } from './files.js';

type AnyRecord = Record<string, unknown>;

export interface IncomingBody {
  model: string;
  groupId?: string;
  system?: string;
  messages: AnyRecord[];
  thinking?: { type: 'enabled' | 'disabled' };
  tools?: Array<{ type: string; name: string }>;
  title?: { enabled: boolean };
  [key: string]: unknown;
}

export interface RequestMeta {
  thinking: boolean;
  wantsSearch: boolean;
  wantsRead: boolean;
  wantsTitle: boolean;
  query: string;
  hasImage: boolean;
}

const isRecord = (value: unknown): value is AnyRecord =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

export const collectFileIds = (body: IncomingBody): string[] => {
  const ids = new Set<string>();
  for (const message of Array.isArray(body.messages) ? body.messages : []) {
    if (!Array.isArray(message.content)) continue;
    for (const block of message.content) {
      if (!isRecord(block)) continue;
      const source = block.source;
      if (isRecord(source) && source.type === 'file' && typeof source.file_id === 'string') {
        ids.add(source.file_id);
      }
    }
  }
  return [...ids];
};

export const loadFiles = async (env: Env, body: IncomingBody): Promise<Map<string, StoredFile>> => {
  const map = new Map<string, StoredFile>();
  await Promise.all(
    collectFileIds(body).map(async (id) => {
      const file = await getFile(env, id);
      if (file) map.set(id, file);
    })
  );
  return map;
};

const dataUrlPayload = (dataUrl: string): { mediaType: string; data: string } => {
  const comma = dataUrl.indexOf(',');
  const head = dataUrl.slice(0, comma);
  const media = head.slice(5).split(';')[0] || 'image/png';
  return { mediaType: media, data: dataUrl.slice(comma + 1) };
};

/** 纯文本抽取：字符串或 text 块拼接，附加文档内容 */
export const messageText = (content: unknown, files: Map<string, StoredFile>): string => {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content) {
    if (!isRecord(block)) continue;
    if (block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text);
      continue;
    }
    if ((block.type === 'image' || block.type === 'document') && isRecord(block.source)) {
      const source = block.source;
      const file = typeof source.file_id === 'string' ? files.get(source.file_id) : undefined;
      if (!file) continue;
      if (block.type === 'document') {
        if (file.text) parts.push(`\n\n【文件：${file.name}】\n${file.text}`);
      } else if (file.text) {
        parts.push(`\n\n【图片：${file.name}】`);
      }
    }
  }
  return parts.join('\n');
};

export const extractMeta = (body: IncomingBody, files: Map<string, StoredFile>): RequestMeta => {
  const tools = Array.isArray(body.tools) ? body.tools : [];
  let query = '';
  let hasImage = false;
  for (const message of body.messages ?? []) {
    if (message.role !== 'user') continue;
    const text = messageText(message.content, files);
    if (text.trim()) query = text.trim();
    if (Array.isArray(message.content)) {
      for (const block of message.content) {
        if (isRecord(block) && block.type === 'image') {
          const source = block.source;
          const file = isRecord(source) && typeof source.file_id === 'string' ? files.get(source.file_id) : undefined;
          if (file?.dataUrl || isRecord(source)) hasImage = true;
        }
      }
    }
  }
  return {
    thinking: body.thinking?.type === 'enabled',
    wantsSearch: tools.some((tool) => tool?.name === 'deepseek_web_search' || tool?.type === 'deepseek_web_search'),
    wantsRead: tools.some((tool) => tool?.name === 'deepseek_read_url' || tool?.type === 'deepseek_read_url'),
    wantsTitle: body.title?.enabled === true,
    query,
    hasImage,
  };
};

/** 供 DeepSeek 官方 Anthropic 接口使用：附件内联，其余字段原样保留 */
export const resolveAnthropic = (
  body: IncomingBody,
  files: Map<string, StoredFile>
): { body: AnyRecord; hasImage: boolean } => {
  let hasImage = false;
  const messages = (Array.isArray(body.messages) ? body.messages : []).map((message) => {
    if (!Array.isArray(message.content)) return message;
    const content: AnyRecord[] = [];
    for (const block of message.content) {
      if (!isRecord(block)) continue;
      if ((block.type === 'image' || block.type === 'document') && isRecord(block.source)) {
        const source = block.source;
        const file = typeof source.file_id === 'string' ? files.get(source.file_id) : undefined;
        if (!file) continue;
        if (block.type === 'image' && file.dataUrl) {
          const { mediaType, data } = dataUrlPayload(file.dataUrl);
          hasImage = true;
          content.push({ type: 'image', source: { type: 'base64', media_type: mediaType, data } });
        } else {
          content.push({ type: 'text', text: `【文件：${file.name}】\n${file.text ?? ''}` });
        }
        continue;
      }
      content.push(block);
    }
    return { ...message, content };
  });

  const { groupId: _groupId, ...rest } = body;
  return { body: { ...rest, messages, stream: true }, hasImage };
};

/** 供 OpenAI 兼容接口 / Command Code 使用 */
export const toOpenAi = (
  body: IncomingBody,
  files: Map<string, StoredFile>,
  meta: RequestMeta
): { system: string; messages: AnyRecord[]; hasImage: boolean } => {
  const systemParts: string[] = [];
  if (body.system) systemParts.push(body.system);
  const messages: AnyRecord[] = [];
  let hasImage = false;

  for (const message of body.messages ?? []) {
    if (message.role === 'latest_reminder') {
      const reminder = messageText(message.content, files);
      if (reminder) systemParts.push(`当前信息：${reminder}`);
      continue;
    }
    if (message.role === 'assistant') {
      const text = messageText(message.content, files);
      messages.push({ role: 'assistant', content: text });
      continue;
    }
    if (message.role !== 'user') continue;

    const text = messageText(message.content, files);
    const images: string[] = [];
    if (Array.isArray(message.content)) {
      for (const block of message.content) {
        if (!isRecord(block) || block.type !== 'image' || !isRecord(block.source)) continue;
        const source = block.source;
        const file = typeof source.file_id === 'string' ? files.get(source.file_id) : undefined;
        if (file?.dataUrl) images.push(file.dataUrl);
      }
    }
    if (images.length === 0) {
      messages.push({ role: 'user', content: text });
    } else {
      hasImage = true;
      const parts: AnyRecord[] = [];
      if (text) parts.push({ type: 'text', text });
      for (const url of images) parts.push({ type: 'image_url', image_url: { url } });
      messages.push({ role: 'user', content: parts });
    }
  }

  if (meta.wantsSearch) {
    systemParts.push(
      '你已开启联网搜索。下面的「联网资料」是刚刚检索到的网页摘要，是回答问题的主要依据。' +
        '回答时优先使用这些信息；如果摘要不足以回答，请明确说明，不要编造。引用某条来源时用 [序号] 标注。'
    );
  }
  return { system: systemParts.join('\n\n'), messages, hasImage };
}
