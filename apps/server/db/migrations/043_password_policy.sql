-- 043_password_policy.sql：密码强度策略
-- 背景：密码策略开启后，注册 / 改密必须满足强度要求；老账号没有明文密码，无法直接
--       计算旧密码强度，只能在用户下次密码登录时核验。
-- 方案：password_strength 记录最近一次已知的核验结果：1 达标 / 0 不达标 / NULL 待核验
--       （OAuth 无密码账号也保持 NULL，后台展示为「无密码」）。password_checked_at 为最近核验时间。
-- 幂等：information_schema 判断列存在性。
SET @col_exists = (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' AND COLUMN_NAME = 'password_strength'
);
SET @ddl = IF(@col_exists = 0,
  'ALTER TABLE users ADD COLUMN password_strength TINYINT(1) NULL COMMENT ''密码强度：1达标 0不达标 NULL待核验/无密码''',
  'SELECT ''password_strength already exists, skip'' AS note');
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SET @col_exists = (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' AND COLUMN_NAME = 'password_checked_at'
);
SET @ddl = IF(@col_exists = 0,
  'ALTER TABLE users ADD COLUMN password_checked_at BIGINT NULL COMMENT ''密码强度最近核验时间（毫秒）''',
  'SELECT ''password_checked_at already exists, skip'' AS note');
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;
