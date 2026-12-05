-- 0003: 限流
--   rate_limits：按 scope（如 group:<id>）与时间窗口计数的原子计数器，用于每分钟请求数（RPM）。
--   窗口以秒为单位的起始时间戳（window_start），插入即 UPSERT 自增，可跨 isolate 一致。

CREATE TABLE IF NOT EXISTS rate_limits (
  scope TEXT NOT NULL,
  window_start INTEGER NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (scope, window_start)
);

CREATE INDEX IF NOT EXISTS idx_rate_limits_window ON rate_limits(window_start);

-- 并发槽：每个进行中的请求一行，按 user 统计未过期的行数得到当前并发；
-- 请求结束（或超过 TTL 被人为清理）即释放。
CREATE TABLE IF NOT EXISTS request_slots (
  request_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_request_slots_user ON request_slots(user_id, expires_at);
