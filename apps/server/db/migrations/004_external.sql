-- 外部直播源聚合：把其他平台的直播源拉到本平台播放
-- 执行：mysql -uroot starlive < apps/server/db/migrations/004_external.sql

CREATE TABLE IF NOT EXISTS external_sources (
  id         VARCHAR(64)  NOT NULL PRIMARY KEY,
  room_id    VARCHAR(64)  NOT NULL,
  source_url VARCHAR(512) NOT NULL,
  consent    TINYINT(1)   NOT NULL DEFAULT 0,
  status     ENUM('pulling','stopped','error') NOT NULL DEFAULT 'stopped',
  created_by VARCHAR(40)  NULL,
  created_at BIGINT       NOT NULL,
  KEY idx_room (room_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
