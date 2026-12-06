-- 033_source_sync.sql：源目录自动同步——订阅记住「来自哪个文件 / 上次同步的结果」，点播条目记住「是哪个源带进来的」
-- 背景：把源文件放进项目的 sources/ 目录后，平台定时读取、拉取、探活，并让平台里的频道和源保持一致
-- （源里新增的建出来、换了地址的原地更新、源里没有的移除）。
--   auto_sync          是否定时同步
--   sync_source_file   源目录里的文件名（同一个文件始终对应同一条订阅；文件删掉后置空、停止同步）
--   next_sync_at       下次同步时间；last_* 上次同步的时间、结果、错误和计数
--   vod_sources.sub_id 点播条目是哪条订阅带进来的（手动添加的为空，不受同步影响）
-- 存量订阅 auto_sync = 0、行为不变。幂等：information_schema 判断列存在性。

SET @c = (SELECT COUNT(*) FROM information_schema.COLUMNS
          WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'tvbox_subs' AND COLUMN_NAME = 'auto_sync');
SET @ddl = IF(@c = 0, 'ALTER TABLE tvbox_subs ADD COLUMN auto_sync TINYINT(1) NOT NULL DEFAULT 0 COMMENT ''是否定时同步（源目录里的文件）''', 'SELECT ''tvbox_subs.auto_sync exists'' AS note');
PREPARE stmt FROM @ddl; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @c = (SELECT COUNT(*) FROM information_schema.COLUMNS
          WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'tvbox_subs' AND COLUMN_NAME = 'sync_source_file');
SET @ddl = IF(@c = 0, 'ALTER TABLE tvbox_subs ADD COLUMN sync_source_file VARCHAR(255) NULL COMMENT ''源目录里的文件名''', 'SELECT ''tvbox_subs.sync_source_file exists'' AS note');
PREPARE stmt FROM @ddl; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @c = (SELECT COUNT(*) FROM information_schema.COLUMNS
          WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'tvbox_subs' AND COLUMN_NAME = 'next_sync_at');
SET @ddl = IF(@c = 0, 'ALTER TABLE tvbox_subs ADD COLUMN next_sync_at BIGINT NULL COMMENT ''下次同步时间''', 'SELECT ''tvbox_subs.next_sync_at exists'' AS note');
PREPARE stmt FROM @ddl; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @c = (SELECT COUNT(*) FROM information_schema.COLUMNS
          WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'tvbox_subs' AND COLUMN_NAME = 'last_sync_at');
SET @ddl = IF(@c = 0, 'ALTER TABLE tvbox_subs ADD COLUMN last_sync_at BIGINT NULL COMMENT ''上次同步时间''', 'SELECT ''tvbox_subs.last_sync_at exists'' AS note');
PREPARE stmt FROM @ddl; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @c = (SELECT COUNT(*) FROM information_schema.COLUMNS
          WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'tvbox_subs' AND COLUMN_NAME = 'last_sync_ok');
SET @ddl = IF(@c = 0, 'ALTER TABLE tvbox_subs ADD COLUMN last_sync_ok TINYINT(1) NULL COMMENT ''上次同步是否成功''', 'SELECT ''tvbox_subs.last_sync_ok exists'' AS note');
PREPARE stmt FROM @ddl; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @c = (SELECT COUNT(*) FROM information_schema.COLUMNS
          WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'tvbox_subs' AND COLUMN_NAME = 'last_sync_error');
SET @ddl = IF(@c = 0, 'ALTER TABLE tvbox_subs ADD COLUMN last_sync_error VARCHAR(512) NULL COMMENT ''上次同步的错误''', 'SELECT ''tvbox_subs.last_sync_error exists'' AS note');
PREPARE stmt FROM @ddl; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @c = (SELECT COUNT(*) FROM information_schema.COLUMNS
          WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'tvbox_subs' AND COLUMN_NAME = 'last_sync_summary');
SET @ddl = IF(@c = 0, 'ALTER TABLE tvbox_subs ADD COLUMN last_sync_summary TEXT NULL COMMENT ''上次同步的计数（JSON）''', 'SELECT ''tvbox_subs.last_sync_summary exists'' AS note');
PREPARE stmt FROM @ddl; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @c = (SELECT COUNT(*) FROM information_schema.COLUMNS
          WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'vod_sources' AND COLUMN_NAME = 'sub_id');
SET @ddl = IF(@c = 0, 'ALTER TABLE vod_sources ADD COLUMN sub_id VARCHAR(64) NULL COMMENT ''由哪条订阅的自动同步带入（手动添加为空）''', 'SELECT ''vod_sources.sub_id exists'' AS note');
PREPARE stmt FROM @ddl; EXECUTE stmt; DEALLOCATE PREPARE stmt;
