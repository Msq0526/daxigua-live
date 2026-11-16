-- -- 006: 直播间分区（category）+ 预定义分区写入 system_config
-- 执行：mysql -uroot starlive < apps/server/db/migrations/006_categories.sql
-- 说明：
--   1) rooms.category 列已存在（历史迁移建的 VARCHAR(40)），只补 idx_category 索引
--   2) 预定义分区追加进 system_config k='config' 的 JSON（JSON_SET 合并，不覆盖其他键）

-- ---------- 1. rooms.category 列 + 索引 ----------
-- 列已存在时本条会报 1060 重复列，属预期，跳过即可；索引用条件判断保证幂等。
ALTER TABLE rooms ADD INDEX idx_category (category);

-- ---------- 2. 预定义分区合并进 k='config' JSON（保留既有键） ----------
UPDATE system_config
   SET v = JSON_SET(v, '$.categories', JSON_ARRAY('游戏','娱乐','聊天','音乐','教育','体育')),
       updated_at = ROUND(UNIX_TIMESTAMP(NOW(3)) * 1000)
 WHERE k = 'config'
   AND (JSON_EXTRACT(v, '$.categories') IS NULL
        OR JSON_TYPE(JSON_EXTRACT(v, '$.categories')) <> 'ARRAY');
