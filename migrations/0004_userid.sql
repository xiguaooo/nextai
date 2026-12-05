-- 0004: 登录标识由 email 改为 userid
--   保留唯一约束；已有数据原样保留（旧邮箱值成为 userid）。
ALTER TABLE users RENAME COLUMN email TO userid;
