-- 012_room_record_enabled.sql：房间级录播开关 + admin 等级拉满
-- 执行：mysql -uroot starlive < apps/server/db/migrations/012_room_record_enabled.sql

-- ---------- 1. rooms 录播开关（默认关，Worker 侧开播时读取） ----------
-- 注意：迁移只跑一次（列已存在时会报 Duplicate column，属预期，不影响幂等 UPSERT 部分）
ALTER TABLE rooms
  ADD COLUMN record_enabled TINYINT(1) NOT NULL DEFAULT 0 COMMENT '房间级录播开关（admin 接口/Worker 读取）' AFTER banned;

-- ---------- 2. admin 账号充值等级拉满（VIP10 西瓜大帝，纯幂等 UPSERT） ----------
-- period_recharge 达 VIP10 阈值（1e12），free_mic_left=95（VIP10 每月 95 次）
-- 注意：只对 is_super_admin=1 的账号生效；普通用户等级仍由充值流水驱动，不受影响。
INSERT INTO recharge_level_status
  (user_id, level, achieved_at, period_key, period_recharge, free_mic_left, free_mic_total, updated_at)
SELECT u.id, 10,
       COALESCE(l.achieved_at, UNIX_TIMESTAMP(NOW()) * 1000),
       DATE_FORMAT(NOW(), '%Y-%m'),
       1000000000000,
       95, 95,
       UNIX_TIMESTAMP(NOW()) * 1000
FROM users u
LEFT JOIN recharge_level_status l ON l.user_id = u.id
WHERE u.is_super_admin = 1 OR u.role_id = 'super_admin'
ON DUPLICATE KEY UPDATE
  level = 10,
  period_key = DATE_FORMAT(NOW(), '%Y-%m'),
  period_recharge = 1000000000000,
  free_mic_left = 95,
  free_mic_total = 95,
  updated_at = UNIX_TIMESTAMP(NOW()) * 1000;
