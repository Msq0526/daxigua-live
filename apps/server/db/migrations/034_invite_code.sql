-- 034_invite_code.sql：注册邀请码（选填）
-- 背景：后台生成邀请码，注册时可以填（不填也能注册），填了必须是存在且没停用的码。
-- 后台按邀请码筛出注册的账号，看每个账号的充值和消费情况。
--   invite_codes        邀请码表。code 是主键、统一存大写，不分大小写。
--                       只停用不删除：删了会让已经用它注册的账号失去归属。
--   users.invite_code   账号注册时填的邀请码。没填、第三方登录建出来的账号都是 NULL。
-- 幂等：建表用 IF NOT EXISTS，加列 / 加索引用 information_schema 判断。

CREATE TABLE IF NOT EXISTS invite_codes (
  code        VARCHAR(32)  NOT NULL COMMENT '邀请码（统一大写）',
  remark      VARCHAR(200) NOT NULL DEFAULT '' COMMENT '备注',
  created_by  VARCHAR(40)  DEFAULT NULL COMMENT '创建它的管理员',
  disabled    TINYINT(1)   NOT NULL DEFAULT 0 COMMENT '1 = 已停用，不能再用来注册',
  created_at  BIGINT       NOT NULL,
  updated_at  BIGINT       NOT NULL,
  PRIMARY KEY (code)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='注册邀请码';

SET @c = (SELECT COUNT(*) FROM information_schema.COLUMNS
          WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' AND COLUMN_NAME = 'invite_code');
SET @ddl = IF(@c = 0, 'ALTER TABLE users ADD COLUMN invite_code VARCHAR(32) DEFAULT NULL COMMENT ''注册时填的邀请码（没填为 NULL）''', 'SELECT ''users.invite_code exists'' AS note');
PREPARE stmt FROM @ddl; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @i = (SELECT COUNT(*) FROM information_schema.STATISTICS
          WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' AND INDEX_NAME = 'idx_users_invite');
SET @ddl = IF(@i = 0, 'ALTER TABLE users ADD INDEX idx_users_invite (invite_code)', 'SELECT ''users.idx_users_invite exists'' AS note');
PREPARE stmt FROM @ddl; EXECUTE stmt; DEALLOCATE PREPARE stmt;
