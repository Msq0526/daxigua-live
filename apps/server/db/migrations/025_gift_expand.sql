-- 025_gift_expand.sql：礼物扩充到 12 种（与 seed.service.ts DEFAULT_GIFTS 一致）。
-- MySQL gifts 表此前建而未用；这里 upsert 与 Redis 定义保持一致（幂等可重跑）。
-- 跑车价格 66 → 88 随本迁移更新。
INSERT INTO gifts (id, name, icon_url, price_coins, sort, enabled, created_at, updated_at) VALUES
  ('g_heart',     '小心心', NULL, 1,   1,  1, UNIX_TIMESTAMP()*1000, UNIX_TIMESTAMP()*1000),
  ('g_bomb',      '炸弹',   NULL, 1,   2,  1, UNIX_TIMESTAMP()*1000, UNIX_TIMESTAMP()*1000),
  ('g_kiss',      '飞吻',   NULL, 3,   3,  1, UNIX_TIMESTAMP()*1000, UNIX_TIMESTAMP()*1000),
  ('g_beer',      '啤酒',   NULL, 3,   4,  1, UNIX_TIMESTAMP()*1000, UNIX_TIMESTAMP()*1000),
  ('g_rose',      '玫瑰花', NULL, 5,   5,  1, UNIX_TIMESTAMP()*1000, UNIX_TIMESTAMP()*1000),
  ('g_car',       '跑车',   NULL, 88,  6,  1, UNIX_TIMESTAMP()*1000, UNIX_TIMESTAMP()*1000),
  ('g_fireworks', '烟花',   NULL, 88,  7,  1, UNIX_TIMESTAMP()*1000, UNIX_TIMESTAMP()*1000),
  ('g_loveyou',   '喜欢你', NULL, 88,  8,  1, UNIX_TIMESTAMP()*1000, UNIX_TIMESTAMP()*1000),
  ('g_plane',     '飞机',   NULL, 188, 9,  1, UNIX_TIMESTAMP()*1000, UNIX_TIMESTAMP()*1000),
  ('g_carteam',   '跑车队', NULL, 388, 10, 1, UNIX_TIMESTAMP()*1000, UNIX_TIMESTAMP()*1000),
  ('g_carnival',  '嘉年华', NULL, 888, 11, 1, UNIX_TIMESTAMP()*1000, UNIX_TIMESTAMP()*1000),
  ('g_arrow',     '穿云箭', NULL, 888, 12, 1, UNIX_TIMESTAMP()*1000, UNIX_TIMESTAMP()*1000)
ON DUPLICATE KEY UPDATE
  name = VALUES(name),
  price_coins = VALUES(price_coins),
  sort = VALUES(sort),
  enabled = 1,
  updated_at = UNIX_TIMESTAMP()*1000;

-- 旧礼物下架（历史记录保留，不再出现在货架）
UPDATE gifts SET enabled = 0 WHERE id IN ('heart', 'rose', 'car', 'rocket', 'crown');
