-- 042_vod_upload_audit.sql：视频库精细化（上传来源 / 本地路径导入 / 追加式审计事件）
-- 1) vod_uploads 增加来源列：source_type = web（网页分片上传） / local_import（服务器本地目录导入）
-- 2) 新建 vod_upload_events 追加式审计表：视频删除后事件仍保留；每次上传从创建到处理完成都有时间线
-- 3) 幂等回填历史 vod_uploads：每条老记录补一条 upload_create 事件（已有则不补）

ALTER TABLE vod_uploads ADD COLUMN source_type VARCHAR(16) NOT NULL DEFAULT 'web' COMMENT '来源：web 网页上传 / local_import 服务器本地导入';

ALTER TABLE vod_uploads ADD COLUMN source_path VARCHAR(512) DEFAULT NULL COMMENT '本地导入时的源文件相对路径（相对导入根目录）';

ALTER TABLE vod_uploads ADD COLUMN delete_source TINYINT(1) NOT NULL DEFAULT 0 COMMENT '本地导入成功后是否删除服务器上的源文件（0 否 / 1 是）';

CREATE TABLE IF NOT EXISTS vod_upload_events (
  id             BIGINT       NOT NULL AUTO_INCREMENT,
  upload_id      VARCHAR(40)  DEFAULT NULL COMMENT 'vod_uploads.id（视频删除后仍保留）',
  vod_id         VARCHAR(40)  DEFAULT NULL COMMENT 'vod_sources.id（已入库时有）',
  title          VARCHAR(255) NOT NULL DEFAULT '' COMMENT '事件发生时的标题快照',
  file_name      VARCHAR(255) NOT NULL DEFAULT '' COMMENT '事件发生时的文件名快照',
  action         VARCHAR(48)  NOT NULL COMMENT '事件类型：upload_create / local_import / upload_complete / ...',
  actor_id       VARCHAR(64)  DEFAULT NULL COMMENT '操作人用户 id；系统 / 后台处理器事件为 NULL',
  actor_name     VARCHAR(128) NOT NULL DEFAULT '' COMMENT '操作人昵称快照',
  actor_username VARCHAR(64)  NOT NULL DEFAULT '' COMMENT '操作人用户名快照',
  detail         TEXT         DEFAULT NULL COMMENT '事件详情（JSON 字符串）',
  ip             VARCHAR(64)  DEFAULT NULL COMMENT '请求来源 IP（best-effort）',
  created_at     BIGINT       NOT NULL COMMENT '事件时间（毫秒时间戳）',
  PRIMARY KEY (id),
  KEY idx_vue_upload_created (upload_id, created_at),
  KEY idx_vue_actor_created (actor_id, created_at),
  KEY idx_vue_action_created (action, created_at),
  KEY idx_vue_created (created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='视频库上传审计事件（追加式，删除视频不删事件）';

INSERT INTO vod_upload_events (upload_id, vod_id, title, file_name, action, actor_id, actor_name, actor_username, detail, ip, created_at)
SELECT vu.id,
       vu.vod_id,
       vu.title,
       vu.file_name,
       'upload_create',
       vu.uploaded_by,
       COALESCE(u.name, ''),
       COALESCE(u.username, ''),
       JSON_OBJECT('backfilled', TRUE, 'source', 'web', 'sourceType', vu.source_type),
       NULL,
       vu.created_at
FROM vod_uploads vu
LEFT JOIN users u ON u.id = vu.uploaded_by
WHERE NOT EXISTS (
  SELECT 1 FROM vod_upload_events e WHERE e.upload_id = vu.id AND e.action = 'upload_create'
);
