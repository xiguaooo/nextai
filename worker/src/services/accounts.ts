/**
 * 账号与会话：
 *   - 密码使用 PBKDF2（10 万次）哈希，常量时间比较。
 *   - 首个注册账号不再自动成为 admin；管理员需携带 ADMIN_BOOTSTRAP_SECRET 注册，
 *     或由部署管理员通过该 secret 创建，避免并发注册抢占首个管理员。
 *   - 登录后绑定设备（x-client-id），会话同时支持 HttpOnly Cookie 与 x-session-token。
 */

import { fail, json } from '../lib/http.js';
import type { Env } from '../types.js';

const SESSION_COOKIE = 'nextai_session';
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const CLIENT_ID_RE = /^[A-Za-z0-9_-]{6,64}$/;

const now = () => new Date().toISOString();

const bytesToBase64 = (bytes: ArrayBuffer): string => {
  let binary = '';
  new Uint8Array(bytes).forEach((value) => { binary += String.fromCharCode(value); });
  return btoa(binary);
};

const base64ToBytes = (value: string): Uint8Array => {
  const binary = atob(value);
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
};

const hashPassword = async (password: string, salt: Uint8Array): Promise<string> => {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(password),
    'PBKDF2',
    false,
    ['deriveBits']
  );
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: salt as BufferSource, iterations: 100_000, hash: 'SHA-256' },
    key,
    256
  );
  return bytesToBase64(bits);
};

export const verifyPassword = async (password: string, encoded: string): Promise<boolean> => {
  const [saltText, expected] = encoded.split('.');
  if (!saltText || !expected) return false;
  const actual = await hashPassword(password, base64ToBytes(saltText));
  let diff = actual.length ^ expected.length;
  for (let i = 0; i < Math.max(actual.length, expected.length); i += 1) {
    diff |= (actual.charCodeAt(i) || 0) ^ (expected.charCodeAt(i) || 0);
  }
  return diff === 0;
};

const passwordRecord = async (password: string): Promise<string> => {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  return `${bytesToBase64(salt.buffer)}.${await hashPassword(password, salt)}`;
};

const sessionToken = (request: Request): string => {
  const header = request.headers.get('x-session-token')?.trim();
  if (header) return header;
  const cookie = request.headers.get('cookie') || '';
  const match = cookie.match(new RegExp(`(?:^|;\\s*)${SESSION_COOKIE}=([^;]+)`));
  return match ? decodeURIComponent(match[1]) : '';
};

const clientIdOf = (request: Request): string | null => {
  const raw = (request.headers.get('x-client-id') ?? '').trim();
  return CLIENT_ID_RE.test(raw) ? raw : null;
};

/** Cookie 只在 HTTPS 上加 Secure；本地 wrangler dev 用 http，不能加，否则浏览器丢弃 Cookie。 */
const sessionCookie = (request: Request, token: string, maxAge: number): string => {
  const secure = new URL(request.url).protocol === 'https:' ? '; Secure' : '';
  return `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`;
};

export interface AccountUser {
  id: string;
  userid: string;
  role: string;
  status: string;
  expires_at?: string;
}

export const currentUser = async (request: Request, env: Env): Promise<AccountUser | null> => {
  if (!env.NEXTAI_DB) return null;
  const token = sessionToken(request);
  if (!token) return null;
  const row = await env.NEXTAI_DB.prepare(
    `SELECT u.id,u.userid,u.role,u.status,s.expires_at
     FROM auth_sessions s JOIN users u ON u.id=s.user_id
     WHERE s.id=?1 AND s.revoked_at IS NULL`
  ).bind(token).first<AccountUser>();
  if (!row || row.status !== 'active' || new Date(row.expires_at ?? 0).getTime() <= Date.now()) {
    return null;
  }
  return row;
};

export const isAccountAdmin = async (request: Request, env: Env): Promise<boolean> => {
  const user = await currentUser(request, env);
  return Boolean(user && user.role === 'admin');
};

/** 登录/注册后把设备绑定到账号；同一 clientId 复用一行。 */
const bindDevice = async (env: Env, userId: string, clientId: string | null): Promise<void> => {
  if (!clientId) return;
  const stamp = now();
  const existing = await env.NEXTAI_DB.prepare(
    'SELECT id,user_id FROM devices WHERE legacy_client_id=?1'
  ).bind(clientId).first<{ id: string; user_id: string }>();
  if (existing) {
    await env.NEXTAI_DB.prepare(
      'UPDATE devices SET user_id=?1,last_seen_at=?2 WHERE id=?3'
    ).bind(userId, stamp, existing.id).run();
    return;
  }
  await env.NEXTAI_DB.prepare(
    'INSERT INTO devices (id,user_id,legacy_client_id,last_seen_at) VALUES (?1,?2,?3,?4)'
  ).bind(crypto.randomUUID(), userId, clientId, stamp).run();
};

/** 首次注册套餐初始化：免费套餐，含日/月额度与重置时间。 */
const startFreeSubscription = async (env: Env, userId: string): Promise<void> => {
  const plan = await env.NEXTAI_DB.prepare(
    'SELECT id,monthly_credits,daily_credits FROM plans WHERE id=?1'
  ).bind('free').first<{ id: string; monthly_credits: number; daily_credits: number }>();
  if (!plan) return;
  const start = new Date();
  const monthReset = new Date(start);
  monthReset.setUTCDate(1);
  monthReset.setUTCHours(0, 0, 0, 0);
  monthReset.setUTCMonth(monthReset.getUTCMonth() + 1);
  const dayReset = new Date(start);
  dayReset.setUTCHours(24, 0, 0, 0);
  await env.NEXTAI_DB.prepare(
    `INSERT INTO subscriptions
     (id,user_id,plan_id,period_start,period_end,status,credits_remaining,
      daily_credits_remaining,monthly_reset_at,daily_reset_at)
     VALUES (?1,?2,?3,?4,?5,'active',?6,?7,?8,?9)`
  ).bind(
    crypto.randomUUID(), userId, plan.id, start.toISOString(),
    new Date(start.getTime() + SESSION_TTL_MS).toISOString(),
    plan.monthly_credits, plan.daily_credits, monthReset.toISOString(), dayReset.toISOString()
  ).run();
};

/** 聊天页所需的账号态：用户 + 套餐 + 额度。 */
const sessionPayload = async (env: Env, user: AccountUser) => {
  const subscription = await env.NEXTAI_DB.prepare(
    `SELECT s.plan_id,p.name AS plan_name,s.status,s.credits_remaining,
      s.daily_credits_remaining,s.daily_reset_at,s.monthly_reset_at,p.daily_credits,p.monthly_credits
     FROM subscriptions s LEFT JOIN plans p ON p.id=s.plan_id WHERE s.user_id=?1`
  ).bind(user.id).first<Record<string, unknown>>();
  return {
    id: user.id,
    userid: user.userid,
    role: user.role,
    plan: subscription
      ? {
          id: subscription.plan_id,
          name: subscription.plan_name,
          monthlyCredits: subscription.monthly_credits,
          dailyCredits: subscription.daily_credits,
          creditsRemaining: subscription.credits_remaining,
          dailyCreditsRemaining: subscription.daily_credits_remaining,
          dailyResetAt: subscription.daily_reset_at,
          monthlyResetAt: subscription.monthly_reset_at,
          status: subscription.status,
        }
      : null,
  };
};

export const handleAccount = async (request: Request, env: Env, segments: string[]): Promise<Response> => {
  if (!env.NEXTAI_DB) return fail('D1 数据库未配置', 503, 'DB_NOT_CONFIGURED');
  const method = request.method.toUpperCase();

  if (segments[0] === 'session' && method === 'GET') {
    const user = await currentUser(request, env);
    if (!user) return json({ ok: true, user: null, account: null });
    return json({ ok: true, user, account: await sessionPayload(env, user) });
  }

  if (segments[0] === 'register' && method === 'POST') {
    const body = await request.json<{
      userid?: string; email?: string; password?: string; bootstrapSecret?: string;
    }>().catch(() => ({}) as { userid?: string; email?: string; password?: string; bootstrapSecret?: string });
    // 兼容旧字段 email；新客户端使用 userid（账号），不再要求邮箱格式。
    const userid = (body.userid ?? body.email ?? '').trim();
    if (!/^[A-Za-z0-9._-]{3,64}$/.test(userid)) {
      return fail('账号需为 3-64 位字母、数字或 . _ -');
    }
    if (!body.password || body.password.length < 8) return fail('密码至少需要 8 位');

    const existing = await env.NEXTAI_DB.prepare('SELECT id FROM users WHERE userid=?1')
      .bind(userid).first();
    if (existing) return fail('该账号已被注册', 409, 'USERID_EXISTS');

    const bootstrap = (env.ADMIN_BOOTSTRAP_SECRET ?? '').trim();
    const wantsAdmin = Boolean(bootstrap && body.bootstrapSecret && body.bootstrapSecret === bootstrap);
    if (body.bootstrapSecret && !wantsAdmin) {
      return fail('管理员引导密钥不正确', 403, 'BAD_BOOTSTRAP');
    }

    const id = crypto.randomUUID();
    const stamp = now();
    await env.NEXTAI_DB.prepare(
      'INSERT INTO users (id,userid,password_hash,role,status,created_at,updated_at) VALUES (?1,?2,?3,?4,?5,?6,?7)'
    ).bind(id, userid, await passwordRecord(body.password), wantsAdmin ? 'admin' : 'user', 'active', stamp, stamp).run();
    await startFreeSubscription(env, id);
    return json({ ok: true, user: { id, userid, role: wantsAdmin ? 'admin' : 'user' } }, 201);
  }

  if (segments[0] === 'login' && method === 'POST') {
    const body = await request.json<{ userid?: string; email?: string; password?: string }>()
      .catch(() => ({}) as { userid?: string; email?: string; password?: string });
    const userid = (body.userid ?? body.email ?? '').trim();
    const row = await env.NEXTAI_DB.prepare(
      'SELECT id,userid,password_hash,role,status FROM users WHERE userid=?1'
    ).bind(userid).first<{ id: string; userid: string; password_hash: string; role: string; status: string }>();
    if (!row || row.status !== 'active' || !(await verifyPassword(body.password ?? '', row.password_hash))) {
      return fail('账号或密码不正确', 401, 'INVALID_CREDENTIALS');
    }
    const token = crypto.randomUUID();
    await env.NEXTAI_DB.prepare(
      'INSERT INTO auth_sessions (id,user_id,expires_at,created_at) VALUES (?1,?2,?3,?4)'
    ).bind(token, row.id, new Date(Date.now() + SESSION_TTL_MS).toISOString(), now()).run();
    await bindDevice(env, row.id, clientIdOf(request)).catch(() => undefined);
    const user: AccountUser = { id: row.id, userid: row.userid, role: row.role, status: row.status };
    const response = json({ ok: true, token, user, account: await sessionPayload(env, user) });
    response.headers.set('set-cookie', sessionCookie(request, token, Math.floor(SESSION_TTL_MS / 1000)));
    return response;
  }

  if (segments[0] === 'logout' && method === 'POST') {
    const token = sessionToken(request);
    if (token) {
      await env.NEXTAI_DB.prepare('UPDATE auth_sessions SET revoked_at=?1 WHERE id=?2')
        .bind(now(), token).run();
    }
    const response = json({ ok: true });
    response.headers.set('set-cookie', sessionCookie(request, '', 0));
    return response;
  }

  return fail('接口不存在', 404, 'NOT_FOUND');
};
