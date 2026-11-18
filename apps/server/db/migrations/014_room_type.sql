-- 014_room_type.sql：引流房体系 —— rooms.room_type 房间类型 + TVBox 订阅源表
-- 执行：mysql -uroot starlive < apps/server/db/migrations/014_room_type.sql
-- 说明：
--   * room_type：normal=普通直播间（主播开播）；redirect=内容源自动创建的观看房（外部直播源/TVBox 频道）
--   * MySQL 不支持 ADD COLUMN IF NOT EXISTS：用 information_schema 判存在 + 动态 SQL，可重复执行
--   * tvbox_subs：TVBox 订阅源登记（后台添加/删除）
--   * tvbox_sub_rooms：订阅源 → 其生成的 redirect 房间映射（删除订阅时级联删房）

-- ---------- 1. rooms.room_type（幂等：列已存在则跳过） ----------
SET @has_room_type := (
  SELECT COUNT(*) FROM information_schema.COLUMNS
   WHERE TABLE_SCHEMA = DATABASE()
     AND TABLE_NAME = 'rooms'
     AND COLUMN_NAME = 'room_type'
);
SET @ddl_room_type := IF(
  @has_room_type = 0,
  'ALTER TABLE rooms ADD COLUMN room_type ENUM(''normal'',''redirect'') NOT NULL DEFAULT ''normal'' COMMENT ''房间类型：normal=普通直播间 redirect=内容源观看房'' AFTER provider',
  'SELECT ''room_type 已存在，跳过'' AS note'
);
PREPARE stmt_room_type FROM @ddl_room_type;
EXECUTE stmt_room_type;
DEALLOCATE PREPARE stmt_room_type;

-- ---------- 2. TVBox 订阅源登记表 ----------
CREATE TABLE IF NOT EXISTS tvbox_subs (
  id            VARCHAR(64)  NOT NULL PRIMARY KEY,
  name          VARCHAR(128) NOT NULL COMMENT '订阅名称（后台自填）',
  sub_url       VARCHAR(512) NOT NULL COMMENT '订阅地址（TXT/M3U/config.json）',
  channel_count INT          NOT NULL DEFAULT 0 COMMENT '本次摄入成功创建的频道房间数',
  created_by    VARCHAR(40)  NULL COMMENT '操作管理员 userId',
  created_at    BIGINT       NOT NULL,
  KEY idx_created_at (created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='TVBox 订阅源（后台摄入登记）';

-- ---------- 3. 订阅源 → 频道房间映射（级联删除依据） ----------
CREATE TABLE IF NOT EXISTS tvbox_sub_rooms (
  sub_id  VARCHAR(64) NOT NULL,
  room_id VARCHAR(64) NOT NULL,
  PRIMARY KEY (sub_id, room_id),
  KEY idx_room (room_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='TVBox 订阅源生成的 redirect 房间映射';
