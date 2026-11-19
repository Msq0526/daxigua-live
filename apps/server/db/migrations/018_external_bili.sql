-- B站房间号解析接入：外部源 source_url 放宽到 2048（B站解析出的 m3u8 带签名参数可能 >512）
-- 执行：mysql -uroot starlive < apps/server/db/migrations/018_external_bili.sql

ALTER TABLE external_sources
  MODIFY COLUMN source_url varchar(2048) NOT NULL;
