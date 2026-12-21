-- 038_vod_upload_sha256.sql：后台上传视频的文件 SHA-256（64 位小写十六进制）
-- 用途：
--   1) 上传初始化时按哈希查重：平台上已有同内容的视频（上传中 / 处理中 / 已入库）直接拒绝，不传任何分片；
--   2) 处理阶段合并分片时服务端再算一遍哈希，核对浏览器声明的值并兜底查重（防客户端算错 / 绕过）。
-- 老记录为 NULL：应用启动后由后台任务给已入库的视频补算当前成品文件的哈希，之后重传同一文件也能拦住。
-- 幂等：加列 / 索引用 information_schema 判断。

SET @c = (SELECT COUNT(*) FROM information_schema.COLUMNS
          WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'vod_uploads' AND COLUMN_NAME = 'sha256');
SET @ddl = IF(@c = 0, 'ALTER TABLE vod_uploads ADD COLUMN sha256 CHAR(64) DEFAULT NULL COMMENT ''上传文件 SHA-256（小写十六进制）''', 'SELECT ''vod_uploads.sha256 exists'' AS note');
PREPARE stmt FROM @ddl; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @c = (SELECT COUNT(*) FROM information_schema.STATISTICS
          WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'vod_uploads' AND INDEX_NAME = 'idx_vu_sha256');
SET @ddl = IF(@c = 0, 'ALTER TABLE vod_uploads ADD INDEX idx_vu_sha256 (sha256)', 'SELECT ''vod_uploads.idx_vu_sha256 exists'' AS note');
PREPARE stmt FROM @ddl; EXECUTE stmt; DEALLOCATE PREPARE stmt;
