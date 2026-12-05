/**
 * Worker 入口：
 *   /api/*               → 公共 API（meta / models / chat / files / speech / conversations / share）
 *   /api/admin/*         → 管理接口（x-admin-password）
 *   /anthropic/v1/*      → upstream demo 的 Files / Messages 兼容端点
 *   /admin               → 管理台（静态页面）
 *   其余                 → ASSETS 静态资源（SPA 回退）
 */

import type { Env } from './types.js';
import { corsHeaders, fail, json } from './lib/http.js';
import { isAccessAllowed, isAdmin, adminRequired } from './middleware/auth.js';
import { readConfig } from './store/config.js';
import { handleChat, handleMeta, handleModels } from './routes/chat.js';
import { handleFileDelete, handleFileUpload } from './routes/files.js';
import { handleAsr, handleTts } from './routes/speech.js';
import { handleConversations, handleShareCreate, handleShareGet } from './routes/sync.js';
import { handleAdmin } from './routes/admin.js';
import { handleAccount, isAccountAdmin } from './services/accounts.js';
import { handleBillingAdmin } from './services/billing.js';

const route = (pathname: string): string[] =>
  pathname.split('/').filter(Boolean).map((segment) => decodeURIComponent(segment));

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const segments = route(url.pathname);
    const method = request.method.toUpperCase();

    // 管理台静态页
    if (segments[0] === 'admin' && segments.length === 1) {
      return env.ASSETS.fetch(new URL('/admin.html', url).toString());
    }

    // 分享页（/share?id=...）；同时兼容 /share.html
    if ((segments[0] === 'share' || segments[0] === 'share.html') && segments.length === 1) {
      return env.ASSETS.fetch(new URL('/share.html', url).toString());
    }

    // Anthropic 兼容端点（upstream demo 直接用）
    if (segments[0] === 'anthropic') {
      return handleAnthropic(request, env, segments, method);
    }

    // 语音工具的根路径兼容：/v1/tools/*
    if (segments[0] === 'v1' && segments[1] === 'tools') {
      const config = await readConfig(env);
      if (!isAccessAllowed(request, env)) return fail('需要访问密码', 401, 'ACCESS_REQUIRED');
      if (segments[2] === 'asr' && method === 'POST') return handleAsr(request, env, config);
      if (segments[2] === 'tts' && method === 'POST') return handleTts(request, env, config);
      return fail('接口不存在', 404, 'NOT_FOUND');
    }

    // /models 校验（前端校验 Key 时也可走这里；永远返回可用模型）
    if (segments[0] === 'models' && segments.length === 1 && method === 'GET') {
      return withCors(request, env, await handleModels(env));
    }

    if (segments[0] !== 'api') {
      return env.ASSETS.fetch(request);
    }

    if (method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders(request, env) });
    }


    let response: Response;
    try {
      response = await handleApi(request, env, segments.slice(1), method);
    } catch (error) {
      if ((error as Error).name === 'AbortError') {
        response = fail('请求已取消', 499, 'ABORTED');
      } else {
        response = fail((error as Error).message || '服务器内部错误', 500, 'INTERNAL');
      }
    }
    return withCors(request, env, response);
  },
};

const handleAnthropic = async (
  request: Request,
  env: Env,
  segments: string[],
  method: string
): Promise<Response> => {
  // /anthropic/v1/files
  if (segments[1] === 'v1' && segments[2] === 'files') {
    if (segments.length === 3 && method === 'POST') return handleFileUpload(request, env);
    if (segments.length === 4 && method === 'DELETE') return handleFileDelete(segments[3], env);
    return fail('接口不存在', 404, 'NOT_FOUND');
  }
  // /anthropic/v1/messages
  if (segments[1] === 'v1' && segments[2] === 'messages' && method === 'POST') {
    return handleChat(request, env);
  }
  return fail('接口不存在', 404, 'NOT_FOUND');
};

const handleApi = async (
  request: Request,
  env: Env,
  api: string[],
  method: string
): Promise<Response> => {
  const [first, second] = api;

  if (first === 'meta' && method === 'GET') return handleMeta(env);
  if (first === 'models' && method === 'GET') return handleModels(env);
  if (first === 'account') return handleAccount(request, env, api.slice(1));

  if (first === 'admin') {
    const accountAdmin = await isAccountAdmin(request, env);
    if (!isAdmin(request, env) && !accountAdmin) return fail('需要管理员登录或密码', 401, 'ADMIN_REQUIRED');
    if (api[1] === 'billing') {
      return handleBillingAdmin(request, env, api.slice(2));
    }
    if (api[1] === 'auth' && method === 'POST') {
      // 已通过 isAdmin；这里再确认一次密码正确性便于前端提示
      return json({ ok: true, role: 'admin', required: adminRequired(env) });
    }
    return handleAdmin(request, env, api.slice(1));
  }

  if (!isAccessAllowed(request, env)) {
    return fail('需要访问密码', 401, 'ACCESS_REQUIRED');
  }

  if (first === 'chat' && method === 'POST') return handleChat(request, env);
  if (first === 'files' && method === 'POST') return handleFileUpload(request, env);

  if (first === 'speech' && method === 'POST') {
    const config = await readConfig(env);
    if (second === 'asr') return handleAsr(request, env, config);
    if (second === 'tts') return handleTts(request, env, config);
  }

  if (first === 'conversations') return handleConversations(request, env);

  if (first === 'share') {
    if (method === 'POST' && !second) return handleShareCreate(request, env);
    if (method === 'GET' && second) return handleShareGet(second, env);
  }

  return fail('接口不存在', 404, 'NOT_FOUND');
};

const withCors = (request: Request, env: Env, response: Response): Response => {
  const cors = corsHeaders(request, env);
  if (!Object.keys(cors).length) return response;
  const headers = new Headers(response.headers);
  for (const [key, value] of Object.entries(cors)) headers.set(key, value);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
};
