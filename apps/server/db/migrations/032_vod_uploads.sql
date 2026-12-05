-- 032_vod_uploads.sql：后台上传的视频（分片上传 → 后台处理 → 作为影视条目播放）
-- 一行 = 一次上传；id（vu_…）既是上传会话 id，也是文件目录名（VOD_DIR/files/<id>/…）。
-- 处理完成（status = ready）后才写入 vod_sources（url = 'local://<id>'）并绑定标签，用户这时才看得到；
-- 处理失败的只留在后台的「视频库」里（可重试 / 删除），前台不出现。
CREATE TABLE IF NOT EXISTS vod_uploads (
  id           VARCHAR(40)  NOT NULL PRIMARY KEY,
  vod_id       VARCHAR(32)  DEFAULT NULL COMMENT '对应 vod_sources.id（处理完成后写入）',
  file_name    VARCHAR(255) NOT NULL COMMENT '原始文件名',
  title        VARCHAR(128) NOT NULL COMMENT '影视条目名称（默认 = 文件名去掉扩展名，可改）',
  category     VARCHAR(32)  NOT NULL DEFAULT '电影',
  sort         INT          NOT NULL DEFAULT 0,
  tag_ids      VARCHAR(512) NOT NULL DEFAULT '' COMMENT '标签 id，逗号分隔（入库时写 content_tags）',
  ext          VARCHAR(16)  NOT NULL,
  mime         VARCHAR(64)  DEFAULT NULL,
  size         BIGINT       NOT NULL DEFAULT 0 COMMENT '原文件大小（字节）',
  chunk_size   INT          NOT NULL DEFAULT 0,
  status       ENUM('uploading','merging','processing','ready','failed') NOT NULL DEFAULT 'uploading',
  error        VARCHAR(255) DEFAULT NULL COMMENT '失败原因（给管理员看）',
  file_path    VARCHAR(255) DEFAULT NULL COMMENT '最终播放文件（相对 VOD_DIR）',
  file_size    BIGINT       DEFAULT NULL COMMENT '最终播放文件大小（字节）',
  duration_ms  INT          DEFAULT NULL,
  width        INT          DEFAULT NULL,
  height       INT          DEFAULT NULL,
  vcodec       VARCHAR(32)  DEFAULT NULL,
  acodec       VARCHAR(32)  DEFAULT NULL,
  transcoded   TINYINT(1)   NOT NULL DEFAULT 0 COMMENT '是否重新编码过（0 = 原样 / 只重新封装）',
  uploaded_by  VARCHAR(64)  DEFAULT NULL,
  created_at   BIGINT       NOT NULL,
  updated_at   BIGINT       NOT NULL,
  KEY idx_vu_vod (vod_id),
  KEY idx_vu_status_updated (status, updated_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='后台上传的视频文件';
