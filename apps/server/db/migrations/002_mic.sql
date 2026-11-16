-- 付费连麦：麦位申请/审批/结束 全流程 + 钱包流水类型扩展
-- 执行：mysql -uroot starlive < apps/server/db/migrations/002_mic.sql

ALTER TABLE wallet_transactions
  MODIFY COLUMN type ENUM(
    'recharge','gift_send','gift_receive','redpacket_send','redpacket_receive',
    'withdrawal','admin_adjust','mic_pay','mic_income','mic_refund'
  ) NOT NULL;

CREATE TABLE IF NOT EXISTS mic_applications (
  id           VARCHAR(64)  NOT NULL PRIMARY KEY,
  room_id      VARCHAR(64)  NOT NULL,
  user_id      VARCHAR(40)  NOT NULL,
  user_name    VARCHAR(64)  NULL,
  seat_no      INT          NOT NULL DEFAULT 1,
  price_coins  INT          NOT NULL,
  status       ENUM('pending','active','ended','rejected') NOT NULL DEFAULT 'pending',
  created_at   BIGINT       NOT NULL,
  approved_at  BIGINT       NULL,
  ended_at     BIGINT       NULL,
  ended_by     VARCHAR(40)  NULL,
  KEY idx_room_status (room_id, status),
  KEY idx_user_status (user_id, status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
