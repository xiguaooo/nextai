/**
 * 鉴权：管理员密码用常量时间比较；站点访问密码可选，只保护公开接口。
 */

import type { Env } from '../types.js';

export const safeEqual = (a: string, b: string): boolean => {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
};

export const adminRequired = (env: Env): boolean => Boolean((env.ADMIN_PASSWORD ?? '').trim());

export const accessRequired = (env: Env): boolean => Boolean((env.ACCESS_PASSWORD ?? '').trim());

export const isAdmin = (request: Request, env: Env): boolean => {
  if (!adminRequired(env)) return true;
  const provided = request.headers.get('x-admin-password') ?? '';
  return safeEqual(provided, (env.ADMIN_PASSWORD ?? '').trim());
};

export const isAccessAllowed = (request: Request, env: Env): boolean => {
  if (!accessRequired(env)) return true;
  const provided =
    request.headers.get('x-access-password') ??
    request.headers.get('x-admin-password') ??
    '';
  return safeEqual(provided, (env.ACCESS_PASSWORD ?? '').trim());
};
