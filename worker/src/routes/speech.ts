/**
 * 语音能力（ASR / TTS）——不依赖当前聊天模型，始终优先 DeepSeek 官方。
 * 未配置 DeepSeek 官方 Key 时明确报错，不静默降级。
 */

import type { Config, Env } from '../types.js';
import { deepseekBase, deepseekKey } from '../store/config.js';
import { fail, json, normalizeBase, stripVersion, upstreamMessage } from '../lib/http.js';

const toolsUrl = (baseUrl: string, path: '/v1/tools/asr' | '/v1/tools/tts'): string =>
  `${stripVersion(normalizeBase(baseUrl))}${path}`;

export const handleAsr = async (request: Request, env: Env, config: Config): Promise<Response> => {
  const apiKey = deepseekKey(config, env);
  if (!apiKey) {
    return fail(
      '语音识别需要配置 DeepSeek 官方 API Key，请在管理台添加 DeepSeek 官方分组',
      400,
      'NO_SPEECH'
    );
  }
  const contentType = request.headers.get('content-type') ?? '';
  if (!contentType.includes('multipart/form-data')) {
    return fail('请使用 multipart/form-data 上传音频', 400, 'BAD_REQUEST');
  }
  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return fail('音频上传失败，请重试', 400, 'BAD_REQUEST');
  }
  const file = form.get('file');
  if (!file || typeof file === 'string') return fail('没有收到音频文件', 400, 'BAD_REQUEST');

  const upstream = await fetch(toolsUrl(deepseekBase(config), '/v1/tools/asr'), {
    method: 'POST',
    headers: { authorization: `Bearer ${apiKey}` },
    body: form,
    signal: request.signal,
  });
  const text = await upstream.text();
  if (!upstream.ok) return fail(upstreamMessage(upstream.status, text), upstream.status, 'UPSTREAM_ERROR');
  try {
    return json(JSON.parse(text));
  } catch {
    return fail('语音识别返回了无法解析的内容', 502, 'UPSTREAM_ERROR');
  }
};

export const handleTts = async (request: Request, env: Env, config: Config): Promise<Response> => {
  const apiKey = deepseekKey(config, env);
  if (!apiKey) {
    return fail(
      '语音合成需要配置 DeepSeek 官方 API Key，请在管理台添加 DeepSeek 官方分组',
      400,
      'NO_SPEECH'
    );
  }
  let body: { text?: string; voice_id?: string; format?: string };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return fail('请求体不是合法的 JSON', 400, 'BAD_REQUEST');
  }
  const text = String(body.text ?? '').trim();
  if (!text) return fail('没有要朗读的文本', 400, 'BAD_REQUEST');

  const upstream = await fetch(toolsUrl(deepseekBase(config), '/v1/tools/tts'), {
    method: 'POST',
    headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      text,
      voice_id: body.voice_id === 'tide' ? 'tide' : 'stella',
      format: body.format === 'pcm' ? 'pcm' : 'wav',
      filter_markdown: true,
    }),
    signal: request.signal,
  });
  if (!upstream.ok) {
    const detail = await upstream.text();
    return fail(upstreamMessage(upstream.status, detail), upstream.status, 'UPSTREAM_ERROR');
  }
  if (!upstream.body) return fail('语音合成没有返回内容', 502, 'UPSTREAM_ERROR');
  const headers = new Headers();
  headers.set('content-type', upstream.headers.get('content-type') ?? 'audio/wav');
  headers.set('cache-control', 'no-store');
  return new Response(upstream.body, { headers });
};
