-- 016_tags.sql：标签体系（内容 ↔ 标签 多对多）
-- 执行：mysql -uroot starlive < apps/server/db/migrations/016_tags.sql
-- 说明：
--   * tags：标签字典（管理员后台「🏷 标签管理」可增/改名/删除；**全动态**——添加内容源时可就地新建标签，无内置不可删改限制）
--   * content_tags：内容↔标签映射，content_type 区分内容来源：
--       vod           = 影视点播（vod_sources.id）
--       external      = 免费直播源（external_sources.id）
--       tvbox_channel = TVBox 订阅导入的频道房（rooms.id）
--   * 幂等：CREATE TABLE IF NOT EXISTS + INSERT ... WHERE NOT EXISTS，可重复执行

USE starlive;

CREATE TABLE IF NOT EXISTS tags (
  id         VARCHAR(40) NOT NULL,
  name       VARCHAR(64) NOT NULL COMMENT '标签名（唯一）',
  created_at BIGINT      NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uk_tag_name (name)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='内容标签字典';

CREATE TABLE IF NOT EXISTS content_tags (
  content_type ENUM('vod','external','tvbox_channel') NOT NULL COMMENT '内容来源类型',
  content_id   VARCHAR(64) NOT NULL COMMENT 'vod_sources.id / external_sources.id / rooms.id',
  tag_id       VARCHAR(40) NOT NULL,
  PRIMARY KEY (content_type, content_id, tag_id),
  KEY idx_tag_lookup (content_type, tag_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='内容↔标签映射';

-- 预置内置标签（幂等；任一内置名已存在则整批跳过，防唯一键冲突）
INSERT INTO tags (id, name, created_at)
SELECT * FROM (
  SELECT 'tag_movie'   AS id, '电影'   AS name, 0 AS created_at
  UNION ALL SELECT 'tag_tv',      '电视剧', 0
  UNION ALL SELECT 'tag_variety', '综艺',   0
  UNION ALL SELECT 'tag_sports',  '体育',   0
  UNION ALL SELECT 'tag_cctv',    '央视卫视', 0
  UNION ALL SELECT 'tag_hmt',     '港澳台', 0
) AS seed
WHERE NOT EXISTS (
  SELECT 1 FROM tags WHERE name IN ('电影','电视剧','综艺','体育','央视卫视','港澳台')
);
