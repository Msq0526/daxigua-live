-- 注册邮箱验证码：验证码只存哈希（sha256+盐），注册成功后删除验证行，同邮箱重复发送覆盖。
-- 执行：mysql -uroot starlive < apps/server/db/migrations/010_email_verify.sql
CREATE TABLE IF NOT EXISTS verify_codes (
  email      VARCHAR(128) NOT NULL,
  code_hash  VARCHAR(128) NOT NULL,
  expires_at BIGINT       NOT NULL,
  attempts   TINYINT      NOT NULL DEFAULT 0,
  created_at BIGINT       NOT NULL,
  PRIMARY KEY (email)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
