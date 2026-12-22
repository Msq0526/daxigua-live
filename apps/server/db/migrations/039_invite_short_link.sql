-- 039_invite_short_link.sql：邀请码推广短链
-- 后台可为邀请码生成跳跳猫短链；短链失效 / 未配置时自动回落为长链 /register?invite=CODE。
-- 短链信息缓存在 invite_codes 上，避免每次复制都重复创建。

SET @c = (SELECT COUNT(*) FROM information_schema.COLUMNS
          WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'invite_codes' AND COLUMN_NAME = 'short_url');
SET @ddl = IF(@c = 0, 'ALTER TABLE invite_codes ADD COLUMN short_url VARCHAR(512) DEFAULT NULL COMMENT ''跳跳猫推广短链''', 'SELECT ''invite_codes.short_url exists'' AS note');
PREPARE stmt FROM @ddl; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @c = (SELECT COUNT(*) FROM information_schema.COLUMNS
          WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'invite_codes' AND COLUMN_NAME = 'short_url_id');
SET @ddl = IF(@c = 0, 'ALTER TABLE invite_codes ADD COLUMN short_url_id VARCHAR(64) DEFAULT NULL COMMENT ''跳跳猫短链记录 ID''', 'SELECT ''invite_codes.short_url_id exists'' AS note');
PREPARE stmt FROM @ddl; EXECUTE stmt; DEALLOCATE PREPARE stmt;
