/**
 * 计费与用量：
 *   - 原子预扣（reserve）/ 结算（settle）/ 退款（refund），避免并发超额与失败扣费。
 *   - 用量字段缺失时为 NULL（未知），不伪造为 0；据此区分 usage_status。
 *   - 套餐含日/月额度，按自然日、自然月重置。
 *   - 管理端：用量概览、时间线、套餐、倍率、用户、额度调整与审计。
 */

import { currentUser } from './accounts.js';
import { json, fail } from '../lib/http.js';
import type { Env } from '../types.js';
import type { Usage } from '../lib/anthropic.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_HOLD_CREDITS = 100;

/** 上游用量是否已知：任一 token 字段有值即可结算，否则视为未知。 */
export type UsageStatus = 'reported' | 'partial' | 'unknown';

const knownCount = (usage: Usage | null | undefined) => {
  if (!usage) return 0;
  return [
    usage.inputTokens,
    usage.outputTokens,
    usage.cachedInputTokens,
    usage.cacheCreationInputTokens,
    usage.reasoningTokens,
  ].filter((value) => typeof value === 'number').length;
};

export const usageStatusOf = (usage: Usage | null | undefined): UsageStatus => {
  const known = knownCount(usage);
  if (known === 0) return 'unknown';
  if (usage?.inputTokens !== undefined && usage?.outputTokens !== undefined) return 'reported';
  return 'partial';
};

interface ModelBilling {
  input_multiplier: number;
  cached_input_multiplier: number;
  output_multiplier: number;
  minimum_charge: number;
  enabled: number;
}

/**
 * 实际积分：输入（扣除缓存）× 输入倍率 + 缓存 × 缓存倍率 + 输出 × 输出倍率，
 * 向上取整并应用最低收费。未知用量返回 0（未知不应计费，结算时保持预扣）。
 */
export const computeCredits = (usage: Usage | null, billing: ModelBilling | null): number => {
  if (!billing || billing.enabled === 0) return 0;
  const input = usage?.inputTokens;
  const cached = usage?.cachedInputTokens ?? 0;
  const cacheCreation = usage?.cacheCreationInputTokens ?? 0;
  const output = usage?.outputTokens ?? 0;
  if (input === undefined && usage?.outputTokens === undefined) return 0;
  const uncached = Math.max(0, (input ?? 0) - cached);
  const raw =
    uncached * billing.input_multiplier +
    cached * billing.cached_input_multiplier +
    cacheCreation * billing.input_multiplier +
    output * billing.output_multiplier;
  return Math.max(Math.max(0, billing.minimum_charge), Math.ceil(raw));
};

const nowIso = () => new Date().toISOString();

const nextDailyReset = (from: Date): string => {
  const next = new Date(from);
  next.setUTCHours(24, 0, 0, 0);
  return next.toISOString();
};

const nextMonthlyReset = (from: Date): string => {
  const next = new Date(from);
  next.setUTCDate(1);
  next.setUTCHours(0, 0, 0, 0);
  next.setUTCMonth(next.getUTCMonth() + 1);
  return next.toISOString();
};

interface SubscriptionRow {
  id: string;
  user_id: string;
  plan_id: string;
  status: string;
  credits_remaining: number;
  daily_credits_remaining: number;
  reserved_credits: number;
  daily_reserved_credits: number;
  daily_reset_at: string | null;
  monthly_reset_at: string | null;
}

interface PlanRow {
  id: string;
  name: string;
  monthly_credits: number;
  daily_credits: number;
  max_concurrent_requests: number;
  max_output_tokens: number;
  enabled: number;
}

const loadSubscription = async (env: Env, userId: string): Promise<SubscriptionRow | null> =>
  env.NEXTAI_DB.prepare(
    `SELECT id,user_id,plan_id,status,credits_remaining,daily_credits_remaining,
     reserved_credits,daily_reserved_credits,daily_reset_at,monthly_reset_at
     FROM subscriptions WHERE user_id=?1`
  ).bind(userId).first<SubscriptionRow>();

const loadPlan = async (env: Env, planId: string): Promise<PlanRow | null> =>
  env.NEXTAI_DB.prepare('SELECT * FROM plans WHERE id=?1').bind(planId).first<PlanRow>();

export interface Reservation {
  userId: string;
  requestId: string;
  holdCredits: number;
  holdDailyCredits: number;
  plan: PlanRow;
}

export interface ReserveResult {
  ok: boolean;
  reservation?: Reservation;
  reason?: 'NO_PLAN' | 'QUOTA_EXCEEDED';
  remaining?: number;
}

/**
 * 原子预扣：日/月额度重置、可用性校验与扣减都在同一个 D1 批次（事务）内完成。
 * 使用 UPDATE ... WHERE 守卫，只有真正扣减成功（changes=1）才算预扣。
 */
export const reserveQuota = async (
  env: Env,
  userId: string,
  provider: string,
  model: string,
  requestId: string
): Promise<ReserveResult> => {
  const subscription = await loadSubscription(env, userId);
  if (!subscription || subscription.status !== 'active') return { ok: false, reason: 'NO_PLAN' };
  const plan = await loadPlan(env, subscription.plan_id);
  if (!plan || plan.enabled === 0) return { ok: false, reason: 'NO_PLAN' };

  const billing = await env.NEXTAI_DB.prepare(
    'SELECT * FROM model_billing WHERE provider=?1 AND model=?2'
  ).bind(provider, model).first<ModelBilling>();
  const holdCredits = Math.max(1, DEFAULT_HOLD_CREDITS, billing?.minimum_charge ?? 0);
  const dailyLimited = plan.daily_credits > 0;
  const holdDaily = dailyLimited ? Math.min(holdCredits, plan.daily_credits) : 0;

  const now = new Date();
  const stamp = now.toISOString();
  const dailyResetAt = nextDailyReset(now);
  const monthlyResetAt = nextMonthlyReset(now);

  const statements = [
    // 月额度重置
    env.NEXTAI_DB.prepare(
      `UPDATE subscriptions SET credits_remaining=?1, reserved_credits=0, monthly_reset_at=?2
       WHERE id=?3 AND (monthly_reset_at IS NULL OR monthly_reset_at<=?4)`
    ).bind(plan.monthly_credits, monthlyResetAt, subscription.id, stamp),
    // 日额度重置
    env.NEXTAI_DB.prepare(
      `UPDATE subscriptions SET daily_credits_remaining=?1, daily_reserved_credits=0, daily_reset_at=?2
       WHERE id=?3 AND daily_reset_at IS NOT NULL AND daily_reset_at<=?4`
    ).bind(dailyLimited ? plan.daily_credits : 0, dailyResetAt, subscription.id, stamp),
    // 预扣（守卫：月额度充足，且（无日限额或日额度充足））
    env.NEXTAI_DB.prepare(
      `UPDATE subscriptions
       SET credits_remaining=credits_remaining-?1, reserved_credits=reserved_credits+?1,
           daily_credits_remaining=daily_credits_remaining-?2, daily_reserved_credits=daily_reserved_credits+?2
       WHERE id=?3 AND credits_remaining>=?1 AND (daily_credits_remaining>=?2 OR ?2=0)`
    ).bind(holdCredits, holdDaily, subscription.id),
    // 预扣账本
    env.NEXTAI_DB.prepare(
      `INSERT INTO billing_requests
       (id,user_id,request_id,provider,model,reserved_credits,reserved_daily_credits,actual_credits,status,created_at,updated_at)
       VALUES (?1,?2,?3,?4,?5,?6,?7,0,'reserved',?8,?8)`
    ).bind(crypto.randomUUID(), userId, requestId, provider, model, holdCredits, holdDaily, stamp),
  ];

  const results = await env.NEXTAI_DB.batch(statements);
  const deducted = results[2]?.meta?.changes ?? 0;
  if (deducted !== 1) {
    const after = await loadSubscription(env, userId);
    return {
      ok: false,
      reason: (after?.credits_remaining ?? 0) <= 0 ? 'QUOTA_EXCEEDED' : 'QUOTA_EXCEEDED',
      remaining: after?.credits_remaining ?? 0,
    };
  }

  return {
    ok: true,
    reservation: { userId, requestId, holdCredits, holdDailyCredits: holdDaily, plan },
  };
};

export interface SettleInput {
  status: 'success' | 'failed' | 'cancelled';
  usage?: Usage | null;
  provider: string;
  model: string;
}

/**
 * 结算预扣：成功且有用量 → 收敛到实际积分（差额退还或补扣）；
 * 未知用量 → 保留预扣（至少最低收费）；失败/取消 → 全额退款。
 */
export const settleQuota = async (
  env: Env,
  reservation: Reservation,
  input: SettleInput
): Promise<void> => {
  const { userId, holdCredits, holdDailyCredits } = reservation;
  const billing = await env.NEXTAI_DB.prepare(
    'SELECT * FROM model_billing WHERE provider=?1 AND model=?2'
  ).bind(input.provider, input.model).first<ModelBilling>();
  const usageStatus = usageStatusOf(input.usage);

  let charge = holdCredits;
  if (input.status !== 'success') {
    charge = 0;
  } else if (usageStatus !== 'unknown') {
    charge = computeCredits(input.usage ?? null, billing);
  }

  const dailyCharge = holdDailyCredits > 0 ? Math.min(charge, holdDailyCredits) : 0;
  const delta = holdCredits - charge; // >0 退还，<0 补扣
  const dailyDelta = holdDailyCredits - dailyCharge;

  const statements = [
    env.NEXTAI_DB.prepare(
      `UPDATE subscriptions
       SET credits_remaining=MAX(0, credits_remaining + ?1),
           reserved_credits=MAX(0, reserved_credits - ?2),
           daily_credits_remaining=MAX(0, daily_credits_remaining + ?3),
           daily_reserved_credits=MAX(0, daily_reserved_credits - ?4)
       WHERE user_id=?5`
    ).bind(delta, holdCredits, dailyDelta, holdDailyCredits, userId),
    env.NEXTAI_DB.prepare(
      `UPDATE billing_requests SET status=?1, actual_credits=?2, updated_at=?3
       WHERE user_id=?4 AND request_id=?5 AND status='reserved'`
    ).bind('settled', charge, nowIso(), userId, reservation.requestId),
  ];
  await env.NEXTAI_DB.batch(statements);
};

/** 退款：请求在结算前异常中断时的兜底，等价于失败结算。 */
export const refundQuota = async (env: Env, reservation: Reservation): Promise<void> => {
  await settleQuota(env, reservation, {
    status: 'failed',
    provider: '',
    model: '',
  }).catch(() => undefined);
};

const numOrNull = (value: number | undefined): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null;

export interface UsageRecord extends SettleInput {
  latencyMs?: number;
  rawUsage?: unknown;
  requestId?: string;
  deviceId?: string;
  userId?: string | null;
  errorCode?: string | null;
  finishedAt?: string;
}

/** 写入用量明细与按日汇总。token 未知时写 NULL，绝不写 0。 */
export const recordUsage = async (env: Env, record: UsageRecord): Promise<void> => {
  if (!env.NEXTAI_DB) return;
  const finishedAt = record.finishedAt ?? nowIso();
  const day = finishedAt.slice(0, 10);
  const startedAt = new Date(Date.parse(finishedAt) - (record.latencyMs ?? 0)).toISOString();
  const usageStatus = usageStatusOf(record.usage);
  const userKey = record.userId ? String(record.userId) : '';

  const billing = await env.NEXTAI_DB.prepare(
    'SELECT * FROM model_billing WHERE provider=?1 AND model=?2'
  ).bind(record.provider, record.model).first<ModelBilling>();
  const credits = record.status === 'success' ? computeCredits(record.usage ?? null, billing) : 0;

  const usage = record.usage ?? {};
  await env.NEXTAI_DB.batch([
    env.NEXTAI_DB.prepare(
      `INSERT INTO usage_events
       (id,request_id,user_id,device_id,provider,model,input_tokens,cached_input_tokens,
        cache_creation_input_tokens,output_tokens,reasoning_tokens,usage_status,billed_credits,
        latency_ms,status,error_code,raw_usage_json,started_at,finished_at)
       VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,?19)`
    ).bind(
      crypto.randomUUID(),
      record.requestId ?? crypto.randomUUID(),
      userKey || null,
      record.deviceId ?? null,
      record.provider,
      record.model,
      numOrNull(usage.inputTokens),
      numOrNull(usage.cachedInputTokens),
      numOrNull(usage.cacheCreationInputTokens),
      numOrNull(usage.outputTokens),
      numOrNull(usage.reasoningTokens),
      usageStatus,
      credits,
      Math.max(0, Math.round(record.latencyMs ?? 0)),
      record.status,
      record.errorCode ?? null,
      record.rawUsage ? JSON.stringify(record.rawUsage).slice(0, 12000) : null,
      startedAt,
      finishedAt
    ),
    env.NEXTAI_DB.prepare(
      `INSERT INTO usage_daily
       (day,user_key,provider,model,requests,success_requests,failed_requests,cancelled_requests,
        unknown_usage_requests,input_tokens,cached_input_tokens,cache_creation_input_tokens,
        output_tokens,reasoning_tokens,billed_credits)
       VALUES (?1,?2,?3,?4,1,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14)
       ON CONFLICT(day,user_key,provider,model) DO UPDATE SET
         requests=requests+1,
         success_requests=success_requests+excluded.success_requests,
         failed_requests=failed_requests+excluded.failed_requests,
         cancelled_requests=cancelled_requests+excluded.cancelled_requests,
         unknown_usage_requests=unknown_usage_requests+excluded.unknown_usage_requests,
         input_tokens=input_tokens+excluded.input_tokens,
         cached_input_tokens=cached_input_tokens+excluded.cached_input_tokens,
         cache_creation_input_tokens=cache_creation_input_tokens+excluded.cache_creation_input_tokens,
         output_tokens=output_tokens+excluded.output_tokens,
         reasoning_tokens=reasoning_tokens+excluded.reasoning_tokens,
         billed_credits=billed_credits+excluded.billed_credits`
    ).bind(
      day,
      userKey,
      record.provider,
      record.model,
      record.status === 'success' ? 1 : 0,
      record.status === 'failed' ? 1 : 0,
      record.status === 'cancelled' ? 1 : 0,
      usageStatus === 'unknown' ? 1 : 0,
      usage.inputTokens ?? 0,
      usage.cachedInputTokens ?? 0,
      usage.cacheCreationInputTokens ?? 0,
      usage.outputTokens ?? 0,
      usage.reasoningTokens ?? 0,
      credits
    ),
  ]);
};

/* ---------------- 管理端 ---------------- */

const audit = async (
  env: Env,
  actor: string,
  action: string,
  target: string | null,
  detail: unknown
): Promise<void> => {
  await env.NEXTAI_DB.prepare(
    'INSERT INTO admin_audit (id,actor,action,target,detail_json,created_at) VALUES (?1,?2,?3,?4,?5,?6)'
  ).bind(
    crypto.randomUUID(),
    actor,
    action,
    target,
    detail ? JSON.stringify(detail).slice(0, 4000) : null,
    nowIso()
  ).run();
};

const adminActor = async (request: Request, env: Env): Promise<string> => {
  const user = await currentUser(request, env);
  return user ? `user:${String(user.userid)}` : 'admin-password';
};

const numberParam = (url: URL, key: string, fallback: number, min: number, max: number): number => {
  const raw = Number(url.searchParams.get(key));
  if (!Number.isFinite(raw)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(raw)));
};

const whereClause = (url: URL, alias = ''): { clause: string; binds: unknown[] } => {
  const parts: string[] = [];
  const binds: unknown[] = [];
  const col = (name: string) => (alias ? `${alias}.${name}` : name);
  const since = url.searchParams.get('since');
  const until = url.searchParams.get('until');
  const provider = url.searchParams.get('provider');
  const model = url.searchParams.get('model');
  const status = url.searchParams.get('status');
  const userId = url.searchParams.get('userId');
  if (since) {
    parts.push(`${col('started_at')}>=?`);
    binds.push(since);
  }
  if (until) {
    parts.push(`${col('started_at')}<=?`);
    binds.push(until);
  }
  if (provider) {
    parts.push(`${col('provider')}=?`);
    binds.push(provider);
  }
  if (model) {
    parts.push(`${col('model')}=?`);
    binds.push(model);
  }
  if (status) {
    parts.push(`${col('status')}=?`);
    binds.push(status);
  }
  if (userId) {
    parts.push(`${col('user_id')}=?`);
    binds.push(userId);
  }
  return { clause: parts.length ? `WHERE ${parts.join(' AND ')}` : '', binds };
};

/** D1 的 positional bind；把 where 参数顺序重排为 ?1..?n 便于追加其它参数。 */
const bindInOrder = (db: D1Database, sql: string, binds: unknown[]): D1PreparedStatement => {
  const statement = db.prepare(sql);
  return binds.length ? statement.bind(...binds) : statement;
};

export const handleBillingAdmin = async (
  request: Request,
  env: Env,
  segments: string[]
): Promise<Response> => {
  if (!env.NEXTAI_DB) return fail('D1 数据库未配置', 503, 'DB_NOT_CONFIGURED');
  const method = request.method.toUpperCase();
  const url = new URL(request.url);
  const actor = await adminActor(request, env);

  if (segments[0] === 'overview' && method === 'GET') {
    const { clause, binds } = whereClause(url);
    const totals = await bindInOrder(env.NEXTAI_DB, `SELECT
        COUNT(*) requests,
        COALESCE(SUM(CASE WHEN status='success' THEN 1 ELSE 0 END),0) success_requests,
        COALESCE(SUM(CASE WHEN status='failed' THEN 1 ELSE 0 END),0) failed_requests,
        COALESCE(SUM(CASE WHEN status='cancelled' THEN 1 ELSE 0 END),0) cancelled_requests,
        COALESCE(SUM(input_tokens),0) input_tokens,
        COALESCE(SUM(cached_input_tokens),0) cached_input_tokens,
        COALESCE(SUM(cache_creation_input_tokens),0) cache_creation_input_tokens,
        COALESCE(SUM(output_tokens),0) output_tokens,
        COALESCE(SUM(reasoning_tokens),0) reasoning_tokens,
        COALESCE(SUM(billed_credits),0) billed_credits
      FROM usage_events ${clause}`, binds).first();
    const byModel = await bindInOrder(env.NEXTAI_DB, `SELECT provider,model,COUNT(*) requests,
        COALESCE(SUM(input_tokens),0) input_tokens,
        COALESCE(SUM(cached_input_tokens),0) cached_input_tokens,
        COALESCE(SUM(output_tokens),0) output_tokens,
        COALESCE(SUM(reasoning_tokens),0) reasoning_tokens,
        COALESCE(SUM(billed_credits),0) billed_credits
      FROM usage_events ${clause} GROUP BY provider,model ORDER BY billed_credits DESC LIMIT 50`,
    binds).all();
    const byUser = await bindInOrder(env.NEXTAI_DB, `SELECT u.userid,COUNT(e.id) requests,
        COALESCE(SUM(e.input_tokens),0) input_tokens,
        COALESCE(SUM(e.output_tokens),0) output_tokens,
        COALESCE(SUM(e.billed_credits),0) billed_credits
      FROM usage_events e JOIN users u ON u.id=e.user_id
      ${whereClause(url, 'e').clause}
      GROUP BY u.id,u.userid ORDER BY billed_credits DESC LIMIT 50`, whereClause(url, 'e').binds).all();
    return json({ ok: true, totals, byModel: byModel.results, byUser: byUser.results });
  }

  if (segments[0] === 'timeline' && method === 'GET') {
    const days = numberParam(url, 'days', 30, 1, 365);
    const bucket = url.searchParams.get('granularity') === 'hour' ? 'hour' : 'day';
    const since = new Date(Date.now() - days * DAY_MS).toISOString();
    const bucketExpr = bucket === 'hour' ? 'substr(started_at,1,13)' : 'substr(started_at,1,10)';
    const { clause, binds } = whereClause(url);
    const extra = clause ? `AND ${clause.replace(/^WHERE /, '')}` : '';
    const result = await bindInOrder(env.NEXTAI_DB,
      `SELECT ${bucketExpr} bucket,COUNT(*) requests,
        COALESCE(SUM(CASE WHEN status='success' THEN 1 ELSE 0 END),0) success_requests,
        COALESCE(SUM(CASE WHEN status='failed' THEN 1 ELSE 0 END),0) failed_requests,
        COALESCE(SUM(input_tokens),0) input_tokens,
        COALESCE(SUM(cached_input_tokens),0) cached_input_tokens,
        COALESCE(SUM(cache_creation_input_tokens),0) cache_creation_input_tokens,
        COALESCE(SUM(output_tokens),0) output_tokens,
        COALESCE(SUM(reasoning_tokens),0) reasoning_tokens,
        COALESCE(SUM(billed_credits),0) billed_credits
      FROM usage_events WHERE started_at>=? ${extra}
      GROUP BY ${bucketExpr} ORDER BY bucket`,
      [since, ...binds]
    ).all();
    return json({ ok: true, granularity: bucket, timeline: result.results });
  }

  if (segments[0] === 'events' && method === 'GET') {
    const limit = numberParam(url, 'limit', 50, 1, 200);
    const offset = numberParam(url, 'offset', 0, 0, 1_000_000);
    const { clause, binds } = whereClause(url);
    const rows = await bindInOrder(env.NEXTAI_DB,
      `SELECT id,request_id,user_id,provider,model,input_tokens,cached_input_tokens,
        output_tokens,reasoning_tokens,usage_status,billed_credits,latency_ms,status,started_at
       FROM usage_events ${clause} ORDER BY started_at DESC LIMIT ${limit} OFFSET ${offset}`,
      binds
    ).all();
    return json({ ok: true, events: rows.results, limit, offset });
  }

  if (segments[0] === 'export' && method === 'GET') {
    const { clause, binds } = whereClause(url);
    const rows = await bindInOrder(env.NEXTAI_DB,
      `SELECT * FROM usage_events ${clause} ORDER BY started_at LIMIT 5000`, binds
    ).all();
    return json({ ok: true, events: rows.results, limitedTo: 5000 });
  }

  if (segments[0] === 'plans' && method === 'GET') {
    const result = await env.NEXTAI_DB.prepare('SELECT * FROM plans ORDER BY monthly_credits').all();
    return json({ ok: true, plans: result.results });
  }

  if (segments[0] === 'plans' && method === 'POST') {
    const body = await request.json<{
      id?: string;
      name?: string;
      monthly_credits?: number;
      daily_credits?: number;
      max_concurrent_requests?: number;
      max_output_tokens?: number;
      enabled?: number | boolean;
    }>();
    const id = (body.id ?? '').trim();
    if (!/^[a-z0-9_-]{2,32}$/i.test(id)) return fail('套餐 id 需为 2-32 位字母数字');
    if (!body.name?.trim()) return fail('需要套餐名称');
    const values: PlanRow = {
      id,
      name: body.name.trim(),
      monthly_credits: Math.max(0, Math.floor(Number(body.monthly_credits ?? 0))),
      daily_credits: Math.max(0, Math.floor(Number(body.daily_credits ?? 0))),
      max_concurrent_requests: Math.max(1, Math.floor(Number(body.max_concurrent_requests ?? 2))),
      max_output_tokens: Math.max(1, Math.floor(Number(body.max_output_tokens ?? 4096))),
      enabled: body.enabled === false ? 0 : 1,
    };
    await env.NEXTAI_DB.prepare(
      `INSERT INTO plans (id,name,monthly_credits,daily_credits,max_concurrent_requests,max_output_tokens,enabled)
       VALUES (?1,?2,?3,?4,?5,?6,?7)
       ON CONFLICT(id) DO UPDATE SET name=excluded.name,monthly_credits=excluded.monthly_credits,
       daily_credits=excluded.daily_credits,max_concurrent_requests=excluded.max_concurrent_requests,
       max_output_tokens=excluded.max_output_tokens,enabled=excluded.enabled`
    ).bind(values.id, values.name, values.monthly_credits, values.daily_credits,
      values.max_concurrent_requests, values.max_output_tokens, values.enabled).run();
    await audit(env, actor, 'plan.save', id, values);
    return json({ ok: true, plan: values });
  }

  if (segments[0] === 'model-multipliers' && method === 'GET') {
    const result = await env.NEXTAI_DB.prepare(
      'SELECT * FROM model_billing ORDER BY provider,model'
    ).all();
    return json({ ok: true, multipliers: result.results });
  }

  if (segments[0] === 'model-multipliers' && method === 'POST') {
    const body = await request.json<{
      provider?: string; model?: string; input_multiplier?: number;
      cached_input_multiplier?: number; output_multiplier?: number;
      minimum_charge?: number; enabled?: boolean;
    }>();
    if (!body.provider || !body.model) return fail('需要 provider 和 model');
    const clampNum = (value: unknown, fallback: number) => {
      const num = Number(value);
      if (!Number.isFinite(num) || num < 0) return fallback;
      return num;
    };
    await env.NEXTAI_DB.prepare(
      `INSERT INTO model_billing
       (provider,model,input_multiplier,cached_input_multiplier,output_multiplier,minimum_charge,enabled)
       VALUES (?1,?2,?3,?4,?5,?6,?7)
       ON CONFLICT(provider,model) DO UPDATE SET
       input_multiplier=excluded.input_multiplier,
       cached_input_multiplier=excluded.cached_input_multiplier,
       output_multiplier=excluded.output_multiplier,
       minimum_charge=excluded.minimum_charge,
       enabled=excluded.enabled`
    ).bind(
      body.provider,
      body.model,
      clampNum(body.input_multiplier, 1),
      clampNum(body.cached_input_multiplier, 0.5),
      clampNum(body.output_multiplier, 1),
      Math.max(0, Math.floor(clampNum(body.minimum_charge, 0))),
      body.enabled === false ? 0 : 1
    ).run();
    await audit(env, actor, 'multiplier.save', `${body.provider}/${body.model}`, body);
    return json({ ok: true });
  }

  if (segments[0] === 'users' && method === 'GET') {
    const limit = numberParam(url, 'limit', 100, 1, 500);
    const result = await env.NEXTAI_DB.prepare(
      `SELECT u.id,u.userid,u.role,u.status,u.created_at,
        s.plan_id,s.status AS subscription_status,s.credits_remaining,
        s.daily_credits_remaining,s.reserved_credits
       FROM users u LEFT JOIN subscriptions s ON s.user_id=u.id
       ORDER BY u.created_at DESC LIMIT ${limit}`
    ).all();
    return json({ ok: true, users: result.results });
  }

  // 分配套餐 / 调整额度 / 禁用用户：POST /api/admin/billing/users/:id
  if (segments[0] === 'users' && segments[1] && method === 'POST') {
    const userId = segments[1];
    const body = await request.json<{
      planId?: string; addCredits?: number; setCredits?: number; status?: 'active' | 'disabled';
    }>();
    const user = await env.NEXTAI_DB.prepare('SELECT id FROM users WHERE id=?1').bind(userId).first();
    if (!user) return fail('用户不存在', 404, 'NOT_FOUND');

    if (body.status === 'active' || body.status === 'disabled') {
      await env.NEXTAI_DB.prepare('UPDATE users SET status=?1,updated_at=?2 WHERE id=?3')
        .bind(body.status, nowIso(), userId).run();
      await audit(env, actor, 'user.status', userId, { status: body.status });
    }

    if (body.planId) {
      const plan = await loadPlan(env, body.planId);
      if (!plan) return fail('套餐不存在', 404, 'NOT_FOUND');
      const now = new Date();
      const existing = await loadSubscription(env, userId);
      if (existing) {
        await env.NEXTAI_DB.prepare(
          `UPDATE subscriptions SET plan_id=?1,status='active',credits_remaining=?2,
           daily_credits_remaining=?3,reserved_credits=0,daily_reserved_credits=0,
           monthly_reset_at=?4,daily_reset_at=?5,period_start=?6,period_end=?7 WHERE user_id=?8`
        ).bind(plan.id, plan.monthly_credits, plan.daily_credits, nextMonthlyReset(now),
          nextDailyReset(now), now.toISOString(),
          new Date(now.getTime() + 30 * DAY_MS).toISOString(), userId).run();
      } else {
        await env.NEXTAI_DB.prepare(
          `INSERT INTO subscriptions
           (id,user_id,plan_id,period_start,period_end,status,credits_remaining,
            daily_credits_remaining,monthly_reset_at,daily_reset_at)
           VALUES (?1,?2,?3,?4,?5,'active',?6,?7,?8,?9)`
        ).bind(crypto.randomUUID(), userId, plan.id, now.toISOString(),
          new Date(now.getTime() + 30 * DAY_MS).toISOString(), plan.monthly_credits,
          plan.daily_credits, nextMonthlyReset(now), nextDailyReset(now)).run();
      }
      await audit(env, actor, 'user.plan', userId, { planId: plan.id });
    }

    const delta = body.setCredits !== undefined
      ? Number(body.setCredits)
      : body.addCredits !== undefined ? Number(body.addCredits) : undefined;
    if (delta !== undefined && Number.isFinite(delta)) {
      if (body.setCredits !== undefined) {
        await env.NEXTAI_DB.prepare('UPDATE subscriptions SET credits_remaining=?1 WHERE user_id=?2')
          .bind(Math.max(0, Math.floor(delta)), userId).run();
      } else {
        await env.NEXTAI_DB.prepare(
          'UPDATE subscriptions SET credits_remaining=MAX(0,credits_remaining+?1) WHERE user_id=?2'
        ).bind(Math.floor(delta), userId).run();
      }
      await env.NEXTAI_DB.prepare(
        `INSERT INTO billing_adjustments (id,user_id,admin_user_id,amount,reason,created_at)
         VALUES (?1,?2,NULL,?3,?4,?5)`
      ).bind(crypto.randomUUID(), userId, Math.floor(delta),
        body.setCredits !== undefined ? 'admin_set' : 'admin_add', nowIso()).run();
      await audit(env, actor, 'user.credits', userId, { delta: Math.floor(delta), set: body.setCredits !== undefined });
    }

    return json({ ok: true });
  }

  if (segments[0] === 'audit' && method === 'GET') {
    const limit = numberParam(url, 'limit', 100, 1, 500);
    const result = await env.NEXTAI_DB.prepare(
      `SELECT * FROM admin_audit ORDER BY created_at DESC LIMIT ${limit}`
    ).all();
    return json({ ok: true, entries: result.results });
  }

  if (segments[0] === 'adjustments' && method === 'GET') {
    const result = await env.NEXTAI_DB.prepare(
      `SELECT a.*,u.userid FROM billing_adjustments a LEFT JOIN users u ON u.id=a.user_id
       ORDER BY a.created_at DESC LIMIT 200`
    ).all();
    return json({ ok: true, adjustments: result.results });
  }

  return fail('接口不存在', 404, 'NOT_FOUND');
};
