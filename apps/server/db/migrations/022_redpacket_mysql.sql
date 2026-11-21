-- C3 修复：红包资金从 Redis 迁回 MySQL（与 wallets/wallet_transactions 同一账本，可事务可对账）
-- 执行：mysql -uroot starlive < apps/server/db/migrations/022_redpacket_mysql.sql
--
-- 说明：
--   1) redpackets.amounts 为发红包时拆好的金额数组（JSON），按 seq 序号逐个领取；
--      remaining_count 是剩余份数（抢完 = 0）。
--   2) redpacket_claims 以 (redpacket_id, user_id) 为主键：DB 层唯一约束兜底「同一用户重复领取」，
--      (redpacket_id, seq) 唯一键兜底「同一份金额被并发领两次」（双花）。
--   3) 历史 Redis 红包数据不做回填（发红包时资金已从 MySQL 扣除但账本在 Redis，
--      存量未领完金额如需退回请走人工 admin_adjust 流水），新红包全部落本表。

CREATE TABLE IF NOT EXISTS redpackets (
  id              VARCHAR(64)  NOT NULL PRIMARY KEY,
  room_id         VARCHAR(64)  NOT NULL,
  sender_id       VARCHAR(64)  NOT NULL,
  total           BIGINT       NOT NULL COMMENT '总金额（币）',
  count           INT          NOT NULL COMMENT '份数',
  mode            ENUM('random','equal') NOT NULL DEFAULT 'random',
  amounts         JSON         NOT NULL COMMENT '拆分金额数组（按 seq 顺序领取）',
  remaining_count INT          NOT NULL DEFAULT 0 COMMENT '剩余可领份数',
  created_at      BIGINT       NOT NULL,
  expires_at      BIGINT       NOT NULL,
  KEY idx_room_time (room_id, created_at),
  KEY idx_sender (sender_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='红包（资金事实源，与 wallets 同一 MySQL 账本）';

CREATE TABLE IF NOT EXISTS redpacket_claims (
  redpacket_id VARCHAR(64) NOT NULL,
  user_id      VARCHAR(64) NOT NULL,
  amount       BIGINT      NOT NULL COMMENT '本次领取金额（币）',
  seq          INT         NOT NULL COMMENT '领取的份数序号（amounts 数组下标）',
  created_at   BIGINT      NOT NULL,
  PRIMARY KEY (redpacket_id, user_id),
  UNIQUE KEY uk_packet_seq (redpacket_id, seq)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='红包领取记录（唯一约束防重复领取/双花）';
