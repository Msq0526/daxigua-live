-- 041_moments_title.sql：瓜友圈帖子增加标题（论坛式列表：标题 + 正文）
-- 老帖子没有标题，保持空串，前端展示时会回退到正文首行。

SET @c = (SELECT COUNT(*) FROM information_schema.COLUMNS
          WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'moments_posts' AND COLUMN_NAME = 'title');
SET @ddl = IF(@c = 0, 'ALTER TABLE moments_posts ADD COLUMN title VARCHAR(100) NOT NULL DEFAULT '''' COMMENT ''帖子标题'' AFTER user_id', 'SELECT ''moments_posts.title exists'' AS note');
PREPARE stmt FROM @ddl; EXECUTE stmt; DEALLOCATE PREPARE stmt;
