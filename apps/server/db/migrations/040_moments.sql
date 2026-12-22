-- 040_moments.sql：瓜友圈（一期：文字 + 图片，点赞 / 评论 / 举报 / 人工审核）
-- 所有帖子与评论提交后先进入 pending，管理员或持 moderation.moments 权限的账号审核通过后才公开显示。
-- 状态：pending 待审核 / approved 已通过 / rejected 已拒绝（帖子另有 deleted 由删除接口直接物理删除）。

CREATE TABLE IF NOT EXISTS moments_posts (
  id            VARCHAR(40)  NOT NULL COMMENT '帖子 ID',
  user_id       VARCHAR(40)  NOT NULL COMMENT '发布者',
  content       TEXT         NOT NULL COMMENT '文字内容',
  images_json   TEXT         NOT NULL COMMENT '图片相对地址 JSON 数组',
  status        VARCHAR(16)  NOT NULL DEFAULT 'pending' COMMENT 'pending / approved / rejected',
  reject_reason VARCHAR(200) NOT NULL DEFAULT '' COMMENT '拒绝原因',
  created_at    BIGINT       NOT NULL,
  updated_at    BIGINT       NOT NULL,
  reviewed_by   VARCHAR(40)  DEFAULT NULL,
  reviewed_at   BIGINT       DEFAULT NULL,
  PRIMARY KEY (id),
  KEY idx_moments_posts_status_created (status, created_at),
  KEY idx_moments_posts_user_created (user_id, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='瓜友圈帖子';

CREATE TABLE IF NOT EXISTS moments_likes (
  post_id    VARCHAR(40) NOT NULL,
  user_id    VARCHAR(40) NOT NULL,
  created_at BIGINT      NOT NULL,
  PRIMARY KEY (post_id, user_id),
  KEY idx_moments_likes_user (user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='瓜友圈点赞';

CREATE TABLE IF NOT EXISTS moments_comments (
  id            VARCHAR(40)  NOT NULL COMMENT '评论 ID',
  post_id       VARCHAR(40)  NOT NULL,
  user_id       VARCHAR(40)  NOT NULL,
  content       VARCHAR(500) NOT NULL,
  status        VARCHAR(16)  NOT NULL DEFAULT 'pending' COMMENT 'pending / approved / rejected',
  reject_reason VARCHAR(200) NOT NULL DEFAULT '',
  created_at    BIGINT       NOT NULL,
  updated_at    BIGINT       NOT NULL,
  reviewed_by   VARCHAR(40)  DEFAULT NULL,
  reviewed_at   BIGINT       DEFAULT NULL,
  PRIMARY KEY (id),
  KEY idx_moments_comments_post_status (post_id, status, created_at),
  KEY idx_moments_comments_status_created (status, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='瓜友圈评论';

CREATE TABLE IF NOT EXISTS moments_reports (
  id           VARCHAR(40)  NOT NULL COMMENT '举报 ID',
  post_id      VARCHAR(40)  DEFAULT NULL,
  comment_id   VARCHAR(40)  DEFAULT NULL,
  reporter_id  VARCHAR(40)  NOT NULL,
  reason       VARCHAR(300) NOT NULL DEFAULT '',
  status       VARCHAR(16)  NOT NULL DEFAULT 'pending' COMMENT 'pending / resolved / dismissed',
  created_at   BIGINT       NOT NULL,
  processed_by VARCHAR(40)  DEFAULT NULL,
  processed_at BIGINT       DEFAULT NULL,
  PRIMARY KEY (id),
  KEY idx_moments_reports_status_created (status, created_at),
  KEY idx_moments_reports_target (post_id, comment_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='瓜友圈举报';
