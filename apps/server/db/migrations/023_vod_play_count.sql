-- 023_vod_play_count.sql：修复 internal_error —— vod-store.ts 的 COLS 一直在 SELECT play_count，
-- 但 011_vod.sql 建表时漏了该列（012~022 也未补），导致 /admin/vod/list 与 /vod/list 全部 500。
-- 幂等：8.0 无 ADD COLUMN IF NOT EXISTS，用 information_schema 判断。
SET @col_exists = (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'vod_sources' AND COLUMN_NAME = 'play_count'
);
SET @ddl = IF(@col_exists = 0,
  'ALTER TABLE vod_sources ADD COLUMN play_count INT NOT NULL DEFAULT 0',
  'SELECT ''play_count already exists, skip'' AS note');
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;
