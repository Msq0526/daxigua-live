-- 024_external_origin_url.sql：external_sources 增加 origin_url——保存管理员的原始输入
-- （B站房间号/直播间链接等）。平台源（B站/虎牙/斗鱼/抖音）解析出的签名直链有效期短
-- （B站约 40min），断流重拉/恢复轮询时必须用原始输入重新解析拿新签名；
-- 旧逻辑拿签名直链重解析 → resolver 直接透传 → 403 秒退死循环。
-- 幂等：information_schema 判断列存在性。
SET @col_exists = (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'external_sources' AND COLUMN_NAME = 'origin_url'
);
SET @ddl = IF(@col_exists = 0,
  'ALTER TABLE external_sources ADD COLUMN origin_url VARCHAR(2048) NOT NULL DEFAULT ''''',
  'SELECT ''origin_url already exists, skip'' AS note');
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;
-- 存量回填：origin_url 为空的行为历史数据（origin 已不可考），用当前 source_url 尽力回填
UPDATE external_sources SET origin_url = source_url WHERE origin_url = '';
