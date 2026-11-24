-- 028_token_version.sql：登录态吊销
-- 背景：JWT 有效期 7 天且没有任何吊销手段——账号被封禁/禁用、密码被重置后，
--       已登录的 token 在到期前依然能用（礼物/钱包/会员/连麦等接口都不查封禁状态）。
-- 方案：users.token_version 记录「令牌版本」，签发 JWT 时写入当时的版本号（claim: tv）；
--       封禁 / 禁用 / 重置密码 / 修改密码 时把版本 +1，守卫比对不一致即拒绝（立即下线）。
-- 幂等：information_schema 判断列存在性。
SET @col_exists = (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' AND COLUMN_NAME = 'token_version'
);
SET @ddl = IF(@col_exists = 0,
  'ALTER TABLE users ADD COLUMN token_version INT NOT NULL DEFAULT 0 COMMENT ''登录令牌版本：+1 即让该用户全部登录态失效''',
  'SELECT ''token_version already exists, skip'' AS note');
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;
