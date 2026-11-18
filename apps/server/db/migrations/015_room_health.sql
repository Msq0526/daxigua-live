-- 015_room_health.sql：redirect 房死链健康检查标记列
-- 执行：mysql -uroot starlive < apps/server/db/migrations/015_room_health.sql
-- 说明：
--   * last_check_failed：room-health 定时探测 redirect 房 playback_url，
--     连续 2 次不可达置 1（广场列表接口不返回该房），任一次恢复可达清 0
--   * MySQL 不支持 ADD COLUMN IF NOT EXISTS：用 information_schema 判存在 + 动态 SQL，可重复执行

SET @has_last_check_failed := (
  SELECT COUNT(*) FROM information_schema.COLUMNS
   WHERE TABLE_SCHEMA = DATABASE()
     AND TABLE_NAME = 'rooms'
     AND COLUMN_NAME = 'last_check_failed'
);
SET @ddl_last_check_failed := IF(
  @has_last_check_failed = 0,
  'ALTER TABLE rooms ADD COLUMN last_check_failed TINYINT(1) NOT NULL DEFAULT 0 COMMENT ''死链健康检查：连续2次探测不可达=1（广场不返回）'' AFTER record_enabled',
  'SELECT ''last_check_failed 已存在，跳过'' AS note'
);
PREPARE stmt_last_check_failed FROM @ddl_last_check_failed;
EXECUTE stmt_last_check_failed;
DEALLOCATE PREPARE stmt_last_check_failed;
