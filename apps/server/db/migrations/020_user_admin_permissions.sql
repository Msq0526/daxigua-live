-- 账号级后台管理权限：用户直接持有后台权限点（不再强制经角色中转）
-- 联合主键 user_id+perm；仿 user_permissions 表结构
-- 执行：mysql -uroot starlive < apps/server/db/migrations/020_user_admin_permissions.sql

CREATE TABLE IF NOT EXISTS user_admin_permissions (
  user_id varchar(64) NOT NULL,
  perm varchar(64) NOT NULL,
  granted_by varchar(64) DEFAULT NULL,
  created_at bigint NOT NULL,
  PRIMARY KEY (user_id, perm)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
