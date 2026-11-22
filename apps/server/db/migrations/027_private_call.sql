-- 027_private_call.sql：1v1 私密视频通话（仿连麦；视频仅双方+管理后台可见，不进直播间混流）
CREATE TABLE IF NOT EXISTS private_calls (
  id           VARCHAR(40)  NOT NULL,
  room_id      VARCHAR(64)  NOT NULL,
  user_id      VARCHAR(40)  NOT NULL,
  user_name    VARCHAR(64)  DEFAULT NULL,
  minutes      INT          NOT NULL DEFAULT 30,
  price_coins  BIGINT       NOT NULL DEFAULT 0,
  status       ENUM('pending','active','ended','rejected') NOT NULL DEFAULT 'pending',
  created_at   BIGINT       NOT NULL,
  approved_at  BIGINT       DEFAULT NULL,
  expires_at   BIGINT       DEFAULT NULL COMMENT '通话到期时间（approve 时 = now + minutes）',
  ended_at     BIGINT       DEFAULT NULL,
  ended_by     VARCHAR(40)  DEFAULT NULL,
  PRIMARY KEY (id),
  KEY idx_room_status (room_id, status),
  KEY idx_user (user_id, status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='1v1 私密视频通话记录';

-- 钱包流水类型扩展：pv_pay（用户扣款）/ pv_income（主播入账）/ pv_refund（拒绝退款）
ALTER TABLE wallet_transactions MODIFY COLUMN type
  ENUM('recharge','gift_send','gift_receive','redpacket_send','redpacket_receive','withdrawal','admin_adjust',
       'mic_pay','mic_income','mic_refund','vip_pay','room_pay',
       'pv_pay','pv_income','pv_refund')
  NOT NULL COMMENT '交易类型';

-- 默认配置由 config-store DEFAULTS 兜底（pv_enabled/pv_packages），
-- 不在此 INSERT：system_config 'config' 是整包 JSON，整写会覆盖已有键。
