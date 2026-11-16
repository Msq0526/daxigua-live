-- 开播权限收口：用户级权限表 + 开播申请审批流
-- 执行：mysql -uroot starlive < apps/server/db/migrations/007_broadcaster_perm.sql
-- 权限键约定：
--   broadcast       可开播（建房 / 推流）
--   external_source 可添加免费直播源（外部直播源）

-- ---------- 1. 用户级权限（管理员在后台勾选授权，不经 roles 表） ----------
CREATE TABLE IF NOT EXISTS user_permissions (
  user_id    VARCHAR(64) NOT NULL,
  perm       VARCHAR(32) NOT NULL,
  granted_by VARCHAR(64) NULL,
  created_at BIGINT      NOT NULL,
  PRIMARY KEY (user_id, perm)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- ---------- 2. 开播申请 / 审批流 ----------
CREATE TABLE IF NOT EXISTS broadcaster_applications (
  id            VARCHAR(64) NOT NULL PRIMARY KEY,
  user_id       VARCHAR(64) NOT NULL,
  status        ENUM('pending','approved','rejected') NOT NULL DEFAULT 'pending',
  note          VARCHAR(255) NULL,
  reject_reason VARCHAR(255) NULL,
  reviewed_by   VARCHAR(64) NULL,
  created_at    BIGINT      NOT NULL,
  reviewed_at   BIGINT      NULL,
  KEY idx_ba_user (user_id),
  KEY idx_ba_status (status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
