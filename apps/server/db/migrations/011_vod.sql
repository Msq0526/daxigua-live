-- 内置影视点播（TVBox-lite 直连源版）：影视源由管理员在后台维护
-- 执行：mysql -uroot starlive < apps/server/db/migrations/011_vod.sql
-- 直连源：url 即可播地址（m3u8/mp4），无爬虫解析引擎（TVBox 播放解析不在本期范围）

CREATE TABLE IF NOT EXISTS vod_sources (
  id         VARCHAR(32)  NOT NULL PRIMARY KEY,
  name       VARCHAR(128) NOT NULL,
  url        VARCHAR(512) NOT NULL,
  cover      VARCHAR(512) NULL,
  category   VARCHAR(32)  NOT NULL DEFAULT '电视剧',
  sort       INT          NOT NULL DEFAULT 0,
  created_at BIGINT       NOT NULL,
  KEY idx_vod_sort (sort)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- 预置 3 条公开测试流（演示直连播放用，可后台删除）
INSERT INTO vod_sources (id, name, url, cover, category, sort, created_at)
SELECT * FROM (
  SELECT 'vod_bbb1' AS id, 'Big Buck Bunny' AS name,
         'https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8' AS url,
         NULL AS cover, '电视剧' AS category, 10 AS sort, 0 AS created_at
  UNION ALL SELECT 'vod_sintel2', 'Tears of Steel 开源电影', 'https://demo.unified-streaming.com/k8s/features/stable/video/tears-of-steel/tears-of-steel.ism/.m3u8', NULL, '电影', 20, 0
  UNION ALL SELECT 'vod_mp43', 'MP4 测试片（10 秒）', 'https://test-videos.co.uk/vids/bigbuckbunny/mp4/h264/720/Big_Buck_Bunny_720_10s_1MB.mp4', NULL, '电影', 30, 0
) AS seed
WHERE NOT EXISTS (SELECT 1 FROM vod_sources WHERE id IN ('vod_bbb1','vod_sintel2','vod_mp43'));
