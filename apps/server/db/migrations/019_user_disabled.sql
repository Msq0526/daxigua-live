-- 管理员账号启用/禁用：users 表加 disabled 字段
-- admin（超管）账号不能被封禁/禁言，但可整体启用/禁用（禁用后无法登录）
-- 执行：mysql -uroot starlive < apps/server/db/migrations/019_user_disabled.sql

ALTER TABLE users
  ADD COLUMN disabled tinyint(1) NOT NULL DEFAULT 0 AFTER muted;
