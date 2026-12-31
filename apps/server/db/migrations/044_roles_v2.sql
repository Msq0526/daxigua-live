-- 044_roles_v2.sql：角色概念升级为「身份 + 权限 + 权益」多角色
-- 背景：
--   1. 一个账号可以有多个角色（user_roles 多对多），不再只靠 users.role_id 单角色；
--   2. 角色除了后台权限点，还能带特殊权益：会员（与充值VIP同等）、开播、免费直播源；
--   3. 内置 普通用户 / 会员 / 主播 / 管理员 / 超级管理员 五个系统角色，另可自定义角色。
-- 兼容：
--   - 旧的 users.role_id 迁移到 user_roles；超管标记也补一条 super_admin 角色；
--   - users.role_id / is_super_admin 继续保留（超管判定、旧代码兜底），由后台分配角色时同步。
-- 幂等：列/索引用 information_schema 判断，表用 IF NOT EXISTS。

SET @col_exists = (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'roles' AND COLUMN_NAME = 'description'
);
SET @ddl = IF(@col_exists = 0,
  'ALTER TABLE roles ADD COLUMN description VARCHAR(255) NOT NULL DEFAULT '''' COMMENT ''角色说明''',
  'SELECT ''roles.description already exists, skip'' AS note');
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SET @col_exists = (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'roles' AND COLUMN_NAME = 'grants_vip'
);
SET @ddl = IF(@col_exists = 0,
  'ALTER TABLE roles ADD COLUMN grants_vip TINYINT(1) NOT NULL DEFAULT 0 COMMENT ''是否授予会员（VIP）权益''',
  'SELECT ''roles.grants_vip already exists, skip'' AS note');
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SET @col_exists = (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'roles' AND COLUMN_NAME = 'grants_broadcast'
);
SET @ddl = IF(@col_exists = 0,
  'ALTER TABLE roles ADD COLUMN grants_broadcast TINYINT(1) NOT NULL DEFAULT 0 COMMENT ''是否授予开播权限''',
  'SELECT ''roles.grants_broadcast already exists, skip'' AS note');
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SET @col_exists = (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'roles' AND COLUMN_NAME = 'grants_external_source'
);
SET @ddl = IF(@col_exists = 0,
  'ALTER TABLE roles ADD COLUMN grants_external_source TINYINT(1) NOT NULL DEFAULT 0 COMMENT ''是否授予免费直播源权限''',
  'SELECT ''roles.grants_external_source already exists, skip'' AS note');
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SET @col_exists = (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'roles' AND COLUMN_NAME = 'is_system'
);
SET @ddl = IF(@col_exists = 0,
  'ALTER TABLE roles ADD COLUMN is_system TINYINT(1) NOT NULL DEFAULT 0 COMMENT ''系统内置角色，不可删除''',
  'SELECT ''roles.is_system already exists, skip'' AS note');
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SET @col_exists = (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'roles' AND COLUMN_NAME = 'sort_order'
);
SET @ddl = IF(@col_exists = 0,
  'ALTER TABLE roles ADD COLUMN sort_order INT NOT NULL DEFAULT 100 COMMENT ''角色展示排序''',
  'SELECT ''roles.sort_order already exists, skip'' AS note');
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

CREATE TABLE IF NOT EXISTS user_roles (
  user_id     VARCHAR(40) NOT NULL,
  role_id     VARCHAR(40) NOT NULL,
  granted_by  VARCHAR(40) DEFAULT NULL,
  created_at  BIGINT      NOT NULL,
  PRIMARY KEY (user_id, role_id),
  KEY idx_user_roles_role (role_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='用户-角色（一个账号可多个角色）';

-- 内置角色：超级管理员 / 管理员 / 会员 / 主播 / 普通用户
INSERT INTO roles (id, name, permissions, created_at, description, grants_vip, grants_broadcast, grants_external_source, is_system, sort_order)
VALUES
  ('super_admin', '超级管理员', JSON_ARRAY('system.*','users.*','stats.read','rooms.*','moderation.*','recordings.*','withdrawals.*','orders.*','content.*','audit.read'), 0, '平台最高权限，拥有全部权限与仅超管可用的功能', 0, 0, 0, 1, 10),
  ('admin', '管理员', JSON_ARRAY('system.*','users.*','stats.read','rooms.*','moderation.*','recordings.*','withdrawals.*','orders.*','content.*','audit.read'), 0, '后台管理员，可管理平台日常运营', 0, 0, 0, 1, 20),
  ('member', '会员', JSON_ARRAY(), 0, '享有与充值 VIP 相同的会员权益', 1, 0, 0, 1, 30),
  ('broadcaster', '主播', JSON_ARRAY(), 0, '可直接建房、开播（无需再单独申请开播权限）', 0, 1, 0, 1, 40),
  ('user', '普通用户', JSON_ARRAY(), 0, '平台默认身份，无额外特权', 0, 0, 0, 1, 50)
ON DUPLICATE KEY UPDATE
  name = VALUES(name),
  description = VALUES(description),
  grants_vip = VALUES(grants_vip),
  grants_broadcast = VALUES(grants_broadcast),
  grants_external_source = VALUES(grants_external_source),
  is_system = VALUES(is_system),
  sort_order = VALUES(sort_order);

-- 旧单角色字段迁移到多角色表
INSERT IGNORE INTO user_roles (user_id, role_id, granted_by, created_at)
SELECT id, role_id, NULL, created_at FROM users WHERE role_id IS NOT NULL AND role_id <> '';

-- 旧超管标记补一条 super_admin 角色
INSERT IGNORE INTO user_roles (user_id, role_id, granted_by, created_at)
SELECT id, 'super_admin', NULL, created_at FROM users WHERE is_super_admin = 1;
