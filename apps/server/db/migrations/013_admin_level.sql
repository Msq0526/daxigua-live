-- 013_admin_level.sql：admin（超管）充值等级拉满 VIP10 —— 幂等 + 跨月自动续期
-- 执行：mysql -uroot starlive < apps/server/db/migrations/013_admin_level.sql
-- 说明：
--   * 只对超管账号生效（users.is_super_admin=1 或 role_id='super_admin'），普通用户等级仍由充值流水驱动。
--   * 可重复执行：每月跑一次即可把超管 period_key 续到当月（数据层兜底；
--     代码层 level-store 另有超管短路，行过期/清空也不影响，见 isLevelActive/getLevelMe/buildEntryEffect）。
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
