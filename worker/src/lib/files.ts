/**
 * 附件适配层：上游前端只认 Files API 的 {id, filename, ...} 形状，
 * 但这里不依赖 DeepSeek 官方 Files API——上传时在 Worker 内用 extract 解析，
 * 把「文本 / 图片 dataURL」存进 KV，对话时再内联进各家请求。
 * 这样 DeepSeek、OpenAI 兼容、Command Code 三种后端都能拿到同一份附件内容。
 */

import type { Env } from '../types.js';
import { extractFile, type Attachment } from './reusable/extract.js';

const FILE_PREFIX = 'file:';
/** 附件保留 30 天，与分享链接一致 */
const FILE_TTL = 30 * 24 * 3600;

export interface StoredFile extends Attachment {
  id: string;
  createdAt: number;
}

const key = (id: string) => `${FILE_PREFIX}${id}`;

export const newFileId = (): string =>
  `file-api-${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`;

/** 解析并保存上传文件，返回 Files API 形状的响应 */
export const storeUpload = async (
  env: Env,
  file: File,
  id: string
): Promise<{ file: StoredFile; object: Record<string, unknown> }> => {
  const attachment = await extractFile(file, { allowImage: true });
  const stored: StoredFile = { ...attachment, id, createdAt: Date.now() };
  await env.CONFIG_KV.put(key(id), JSON.stringify(stored), { expirationTtl: FILE_TTL });
  return {
    file: stored,
    object: {
      id,
      type: 'file',
      size_bytes: file.size,
      created_at: new Date(stored.createdAt).toISOString(),
      filename: file.name || attachment.name,
      mime_type: file.type || attachment.mime,
    },
  };
};

export const getFile = async (env: Env, id: string): Promise<StoredFile | null> => {
  if (!id) return null;
  const raw = await env.CONFIG_KV.get(key(id));
  if (!raw) return null;
  try {
    return JSON.parse(raw) as StoredFile;
  } catch {
    return null;
  }
};

export const deleteFile = async (env: Env, id: string): Promise<void> => {
  if (id) await env.CONFIG_KV.delete(key(id));
};
