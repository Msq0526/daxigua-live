-- 037_rooms_last_ok.sql：房间最近一次确认能正常播放的时间
-- 背景：直播广场的导入直播间按人气排，人气相同按「最近恢复的时间」排——刚恢复的排前面，
--       长期没人看、又一直没更新过的排后面。这个时间只在「恢复 / 开播」时写，不是每次巡检都写。
--   last_ok_at  房间从不正常变成正常（探活恢复、开播）的时刻；毫秒时间戳，没记录过为 NULL
-- 幂等：加列用 information_schema 判断。

SET @c = (SELECT COUNT(*) FROM information_schema.COLUMNS
          WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'rooms' AND COLUMN_NAME = 'last_ok_at');
SET @ddl = IF(@c = 0, 'ALTER TABLE rooms ADD COLUMN last_ok_at BIGINT DEFAULT NULL COMMENT ''最近一次确认能正常播放的时间（恢复 / 开播时写）''', 'SELECT ''rooms.last_ok_at exists'' AS note');
PREPARE stmt FROM @ddl; EXECUTE stmt; DEALLOCATE PREPARE stmt;
