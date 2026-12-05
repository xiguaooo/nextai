/**
 * 会话云同步与分享：沿用现有 KV 分片方案，payload 内加 schemaVersion 便于迁移。
 *   next-chat:conv:<clientId>:<convId>
 *   next-chat:share:<id>
 */

import type { Env } from '../types.js';
import { fail, json } from '../lib/http.js';

const CLIENT_ID_RE = /^[A-Za-z0-9_-]{6,64}$/;
const CONV_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const SHARE_ID_RE = /^[A-Za-z0-9_-]{6,40}$/;
const CONV_PREFIX = (clientId: string) => `next-chat:conv:${clientId}:`;
const SHARE_PREFIX = 'next-chat:share:';
const SHARE_TTL = 30 * 24 * 3600;
const CONV_MAX_BYTES = 400 * 1024;

const clientIdOf = (request: Request): string | null => {
  const raw = (request.headers.get('x-client-id') ?? '').trim();
  return CLIENT_ID_RE.test(raw) ? raw : null;
};

interface StoredMessage {
  role: string;
  content: string;
  reasoning?: string;
  sources?: unknown[];
  attachments?: Array<Record<string, unknown>>;
  thinkSeconds?: number;
}

interface StoredConversation {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  messages: StoredMessage[];
  truncated?: boolean;
  schemaVersion?: number;
}

const slimConversation = (input: unknown): StoredConversation | null => {
  const conv = input as Partial<StoredConversation> | null;
  if (!conv || typeof conv.id !== 'string' || !CONV_ID_RE.test(conv.id)) return null;
  if (!Array.isArray(conv.messages)) return null;

  const messages: StoredMessage[] = [];
  for (const item of conv.messages.slice(-200)) {
    const message = item as Partial<StoredMessage> | null;
    if (!message || (message.role !== 'user' && message.role !== 'assistant')) continue;
    const attachments = Array.isArray(message.attachments)
      ? message.attachments.slice(0, 6).map((file) => {
          const out: Record<string, unknown> = {
            kind: file.kind,
            name: file.name,
            mime: file.mime,
            size: file.size,
          };
          if (typeof file.text === 'string' && file.text) out.text = file.text.slice(0, 20000);
          if (typeof file.dataUrl === 'string' && file.dataUrl.length <= 120000) {
            out.dataUrl = file.dataUrl;
          }
          return out;
        })
      : undefined;
    messages.push({
      role: message.role,
      content: String(message.content ?? '').slice(0, 200000),
      reasoning:
        typeof message.reasoning === 'string' ? message.reasoning.slice(0, 200000) : undefined,
      sources: Array.isArray(message.sources) ? message.sources.slice(0, 20) : undefined,
      attachments,
      thinkSeconds: typeof message.thinkSeconds === 'number' ? message.thinkSeconds : undefined,
    });
  }

  const now = Date.now();
  const out: StoredConversation = {
    schemaVersion: 2,
    id: conv.id,
    title: String(conv.title ?? '新对话').slice(0, 200),
    createdAt: Number(conv.createdAt) || now,
    updatedAt: Number(conv.updatedAt) || now,
    messages,
  };

  if (JSON.stringify(out).length > CONV_MAX_BYTES) {
    out.messages = out.messages.map((message) => ({
      ...message,
      attachments: message.attachments?.map((file) => ({
        kind: file.kind,
        name: file.name,
        mime: file.mime,
        size: file.size,
        text: typeof file.text === 'string' ? file.text.slice(0, 4000) : undefined,
      })),
      content: message.content.slice(0, 20000),
      reasoning: message.reasoning ? message.reasoning.slice(0, 20000) : undefined,
    }));
    out.truncated = true;
  }

  return out;
};

export const handleConversations = async (request: Request, env: Env): Promise<Response> => {
  const clientId = clientIdOf(request);
  if (!clientId) return fail('缺少或非法的设备标识 x-client-id', 400, 'BAD_CLIENT');
  const prefix = CONV_PREFIX(clientId);
  const method = request.method.toUpperCase();

  if (method === 'GET') {
    const listed = await env.CONFIG_KV.list({ prefix, limit: 200 });
    const conversations = (
      await Promise.all(
        listed.keys.map(async (key) => {
          const raw = await env.CONFIG_KV.get(key.name);
          if (!raw) return null;
          try {
            return JSON.parse(raw) as StoredConversation;
          } catch {
            return null;
          }
        })
      )
    ).filter((conv): conv is StoredConversation => Boolean(conv));
    conversations.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    return json({
      ok: true,
      conversations,
      count: conversations.length,
      truncated: !listed.list_complete,
    });
  }

  if (method === 'POST') {
    let body: { upsert?: unknown[]; deleted?: unknown[] };
    try {
      body = (await request.json()) as typeof body;
    } catch {
      return fail('请求体不是合法的 JSON', 400, 'BAD_REQUEST');
    }
    const upsert = Array.isArray(body.upsert) ? body.upsert.slice(0, 50) : [];
    const deleted = Array.isArray(body.deleted) ? body.deleted.slice(0, 100) : [];
    let saved = 0;
    let removed = 0;
    for (const raw of upsert) {
      const conv = slimConversation(raw);
      if (!conv) continue;
      await env.CONFIG_KV.put(prefix + conv.id, JSON.stringify(conv));
      saved += 1;
    }
    for (const id of deleted) {
      if (typeof id !== 'string' || !CONV_ID_RE.test(id)) continue;
      await env.CONFIG_KV.delete(prefix + id);
      removed += 1;
    }
    return json({ ok: true, saved, removed, updatedAt: Date.now() });
  }

  if (method === 'DELETE') {
    const listed = await env.CONFIG_KV.list({ prefix, limit: 500 });
    for (const key of listed.keys) await env.CONFIG_KV.delete(key.name);
    return json({ ok: true, removed: listed.keys.length });
  }

  return fail('不支持的方法', 405, 'METHOD_NOT_ALLOWED');
};

export const handleShareCreate = async (request: Request, env: Env): Promise<Response> => {
  let body: { conversation?: unknown };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return fail('请求体不是合法的 JSON', 400, 'BAD_REQUEST');
  }
  const conv = slimConversation(body.conversation);
  if (!conv) return fail('会话内容为空或格式不合法', 400, 'BAD_REQUEST');
  if (!conv.messages.length) return fail('空对话不能分享', 400, 'BAD_REQUEST');

  const id = crypto.randomUUID().replace(/-/g, '').slice(0, 20);
  const payload = { ...conv, sharedAt: Date.now() };
  const bytes = new TextEncoder().encode(JSON.stringify(payload)).length;
  if (bytes > CONV_MAX_BYTES) return fail('对话内容过长，无法分享', 413, 'TOO_LARGE');
  await env.CONFIG_KV.put(SHARE_PREFIX + id, JSON.stringify(payload), {
    expirationTtl: SHARE_TTL,
  });
  return json({ ok: true, id, url: `/share?id=${id}` });
};

export const handleShareGet = async (id: string, env: Env): Promise<Response> => {
  if (!SHARE_ID_RE.test(id)) return fail('分享链接不存在或已过期', 404, 'NOT_FOUND');
  const raw = await env.CONFIG_KV.get(SHARE_PREFIX + id);
  if (!raw) return fail('分享链接不存在或已过期', 404, 'NOT_FOUND');
  try {
    return json({ ok: true, conversation: JSON.parse(raw) });
  } catch {
    return fail('分享内容已损坏', 404, 'NOT_FOUND');
  }
};
