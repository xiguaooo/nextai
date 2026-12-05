-- 0002: 计费与用量硬化
--   * usage_events 的 token 列改为可空：NULL = 上游未上报，绝不伪造为 0。
--   * usage_daily 增加 user_key（空串代表匿名）与成功/失败/取消/未知用量计数，
--     修复 SQLite 中 PRIMARY KEY 含 NULL 时 UPSERT 永不命中的问题。
--   * subscriptions 增加日额度、周期重置时间与预留额度（原子预扣）。
--   * billing_requests 记录预扣/结算/退款，admin_audit 记录管理操作。

CREATE TABLE IF NOT EXISTS usage_events_v2 (
  id TEXT PRIMARY KEY,
  request_id TEXT NOT NULL,
  user_id TEXT,
  device_id TEXT,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  input_tokens INTEGER,
  cached_input_tokens INTEGER,
  cache_creation_input_tokens INTEGER,
  output_tokens INTEGER,
  reasoning_tokens INTEGER,
  usage_status TEXT NOT NULL DEFAULT 'unknown' CHECK (usage_status IN ('reported','partial','unknown')),
  billed_credits INTEGER NOT NULL DEFAULT 0,
  latency_ms INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL,
  error_code TEXT,
  raw_usage_json TEXT,
  started_at TEXT NOT NULL,
  finished_at TEXT NOT NULL
);

-- 旧数据没有可信 token 统计，按“未知用量”迁移，保留积分与状态。
INSERT INTO usage_events_v2
  (id,request_id,user_id,device_id,provider,model,input_tokens,cached_input_tokens,
   cache_creation_input_tokens,output_tokens,reasoning_tokens,usage_status,billed_credits,
   latency_ms,status,error_code,raw_usage_json,started_at,finished_at)
SELECT id,request_id,user_id,device_id,provider,model,NULL,NULL,NULL,NULL,NULL,'unknown',
       billed_credits,latency_ms,status,NULL,raw_usage_json,started_at,finished_at
FROM usage_events;

DROP TABLE usage_events;
ALTER TABLE usage_events_v2 RENAME TO usage_events;

CREATE TABLE IF NOT EXISTS usage_daily_v2 (
  day TEXT NOT NULL,
  user_key TEXT NOT NULL DEFAULT '',
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  requests INTEGER NOT NULL DEFAULT 0,
  success_requests INTEGER NOT NULL DEFAULT 0,
  failed_requests INTEGER NOT NULL DEFAULT 0,
  cancelled_requests INTEGER NOT NULL DEFAULT 0,
  unknown_usage_requests INTEGER NOT NULL DEFAULT 0,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  cached_input_tokens INTEGER NOT NULL DEFAULT 0,
  cache_creation_input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  reasoning_tokens INTEGER NOT NULL DEFAULT 0,
  billed_credits INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, user_key, provider, model)
);

INSERT INTO usage_daily_v2
  (day,user_key,provider,model,requests,input_tokens,output_tokens,billed_credits)
SELECT day,COALESCE(user_id,''),provider,model,requests,input_tokens,output_tokens,billed_credits
FROM usage_daily;

DROP TABLE usage_daily;
ALTER TABLE usage_daily_v2 RENAME TO usage_daily;

ALTER TABLE subscriptions ADD COLUMN daily_credits_remaining INTEGER NOT NULL DEFAULT 0;
ALTER TABLE subscriptions ADD COLUMN daily_reset_at TEXT;
ALTER TABLE subscriptions ADD COLUMN monthly_reset_at TEXT;
ALTER TABLE subscriptions ADD COLUMN reserved_credits INTEGER NOT NULL DEFAULT 0;
ALTER TABLE subscriptions ADD COLUMN daily_reserved_credits INTEGER NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS billing_requests (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  reserved_credits INTEGER NOT NULL,
  reserved_daily_credits INTEGER NOT NULL,
  actual_credits INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL CHECK (status IN ('reserved','settled','refunded')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS admin_audit (
  id TEXT PRIMARY KEY,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  target TEXT,
  detail_json TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_usage_events_user_time ON usage_events(user_id, started_at);
CREATE INDEX IF NOT EXISTS idx_usage_events_model_time ON usage_events(model, started_at);
CREATE INDEX IF NOT EXISTS idx_usage_events_status_time ON usage_events(status, started_at);
CREATE INDEX IF NOT EXISTS idx_usage_daily_day ON usage_daily(day);
CREATE INDEX IF NOT EXISTS idx_billing_requests_status ON billing_requests(status, created_at);
CREATE INDEX IF NOT EXISTS idx_admin_audit_time ON admin_audit(created_at);
