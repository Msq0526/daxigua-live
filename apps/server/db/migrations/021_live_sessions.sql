-- 直播场次收益表：每场直播一条记录，开播建、收礼物累加、关播封盘
-- 用于「每场直播收益记录」需求——test 每场收益可能不同，需按场次聚合
CREATE TABLE IF NOT EXISTS live_sessions (
  id             VARCHAR(48)  NOT NULL PRIMARY KEY,
  room_id        VARCHAR(48)  NOT NULL,
  owner_id       VARCHAR(40)  NOT NULL,
  title          VARCHAR(128) NULL,
  started_at     BIGINT       NOT NULL,
  ended_at       BIGINT       NULL,
  gift_total     BIGINT       NOT NULL DEFAULT 0,     -- 本场礼物总收入(币)
  gift_count     INT          NOT NULL DEFAULT 0,     -- 本场收到礼物次数
  status         VARCHAR(12)  NOT NULL DEFAULT 'live',-- live / ended
  meta           TEXT         NULL,
  created_at     BIGINT       NOT NULL,
  updated_at     BIGINT       NOT NULL,
  KEY idx_room_id (room_id),
  KEY idx_owner_id (owner_id),
  KEY idx_started_at (started_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
