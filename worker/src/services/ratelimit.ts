/**
 * 限流：
 *   - 分组 RPM：按 group:<id> 做每分钟窗口计数，跨 isolate 用 D1 原子 UPSERT。
 *   - 用户并发：按 user 统计未过期的进行中槽位，限制同时进行的请求数。
 * 两者都在真正调用上游前检查；并发槽必须在请求结束时释放。
 */

import type { Env, Group } from '../types.js';

const MINUTE = 60_000;
/** 并发槽默认 TTL：超过视为僵尸请求，自动失效释放。 */
const SLOT_TTL_MS = 5 * MINUTE;

export type RateLimitReason = 'GROUP_RPM' | 'USER_CONCURRENCY';

export interface RateLimitResult {
  ok: boolean;
  reason?: RateLimitReason;
  retryAfterSeconds?: number;
}

/**
 * 分组每分钟请求数。rpm<=0 表示不限。
 * 计数窗口按 UTC 分钟对齐，返回本窗口剩余额度的判断结果。
 */
export const checkGroupRpm = async (
  env: Env,
  group: Group
): Promise<RateLimitResult> => {
  const rpm = group.rpm ?? 0;
  if (!env.NEXTAI_DB || rpm <= 0) return { ok: true };

  const windowStart = Math.floor(Date.now() / MINUTE) * MINUTE;
  const scope = `group:${group.id}`;
  // 原子自增并回读当前计数。
  const row = await env.NEXTAI_DB.prepare(
    `INSERT INTO rate_limits (scope, window_start, count) VALUES (?1,?2,1)
     ON CONFLICT(scope, window_start) DO UPDATE SET count = count + 1
     RETURNING count`
  ).bind(scope, windowStart).first<{ count: number }>();

  // 顺带清理旧窗口，避免表无限增长（概率性，取模触发）。
  if (Math.random() < 0.02) {
    await env.NEXTAI_DB.prepare('DELETE FROM rate_limits WHERE window_start < ?1')
      .bind(windowStart - 5 * MINUTE)
      .run()
      .catch(() => undefined);
  }

  const count = row?.count ?? 1;
  if (count > rpm) {
    return { ok: false, reason: 'GROUP_RPM', retryAfterSeconds: 60 - Math.floor((Date.now() % MINUTE) / 1000) };
  }
  return { ok: true };
};

/** 用户并发：plan.max_concurrent_requests 限制同时进行的请求。 */
export const acquireSlot = async (
  env: Env,
  userId: string,
  requestId: string,
  maxConcurrent: number
): Promise<RateLimitResult> => {
  if (!env.NEXTAI_DB || maxConcurrent <= 0) return { ok: true };
  const now = Date.now();
  const expiresAt = now + SLOT_TTL_MS;

  const active = await env.NEXTAI_DB.prepare(
    'SELECT COUNT(*) AS count FROM request_slots WHERE user_id=?1 AND expires_at>?2'
  ).bind(userId, now).first<{ count: number }>();
  if ((active?.count ?? 0) >= maxConcurrent) {
    return { ok: false, reason: 'USER_CONCURRENCY' };
  }

  await env.NEXTAI_DB.prepare(
    `INSERT INTO request_slots (request_id,user_id,created_at,expires_at)
     VALUES (?1,?2,?3,?4)
     ON CONFLICT(request_id) DO UPDATE SET expires_at=excluded.expires_at`
  ).bind(requestId, userId, now, expiresAt).run();

  return { ok: true };
};

export const releaseSlot = async (env: Env, requestId: string): Promise<void> => {
  if (!env.NEXTAI_DB) return;
  await env.NEXTAI_DB.prepare('DELETE FROM request_slots WHERE request_id=?1')
    .bind(requestId)
    .run()
    .catch(() => undefined);
};
