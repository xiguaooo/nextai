/**
 * Files API 兼容：upstream demo 通过 POST /anthropic/v1/files 上传、DELETE 删除。
 * 这里把文件在 Worker 内解析并存入 KV，返回 Files API 形状的对象。
 */

import type { Env } from '../types.js';
import { fail, json } from '../lib/http.js';
import { deleteFile, newFileId, storeUpload } from '../lib/files.js';

const FILE_ID_RE = /^file-api-[A-Za-z0-9]+$/;

export const handleFileUpload = async (request: Request, env: Env): Promise<Response> => {
  const contentType = request.headers.get('content-type') ?? '';
  if (!contentType.includes('multipart/form-data')) {
    return fail('请使用 multipart/form-data 上传文件', 400, 'BAD_REQUEST');
  }
  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return fail('文件解析失败，请重试', 400, 'BAD_REQUEST');
  }
  const file = form.get('file');
  if (!file || typeof file === 'string') return fail('没有收到文件', 400, 'BAD_REQUEST');

  const id = newFileId();
  try {
    const { object } = await storeUpload(env, file, id);
    return json(object, 201);
  } catch (error) {
    return fail((error as Error).message || '文件解析失败', 400, 'BAD_REQUEST');
  }
};

export const handleFileDelete = async (id: string, env: Env): Promise<Response> => {
  if (!FILE_ID_RE.test(id)) return fail('非法的文件 ID', 400, 'BAD_REQUEST');
  await deleteFile(env, id);
  return json({ ok: true });
};
