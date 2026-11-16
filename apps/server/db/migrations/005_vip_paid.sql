-- -- 会员(VIP) + 付费直播间：配置默认值 / memberships / rooms 付费列 / watch_trials / 流水类型扩展
-- 执行：mysql -uroot starlive < apps/server/db/migrations/005_vip_paid.sql

-- ---------- 1. wallet_transactions.type ENUM 追加 vip_pay / room_fee（必须带全现有值） ----------
ALTER TABLE wallet_transactions
  MODIFY COLUMN type ENUM(
    'recharge','gift_send','gift_receive','redpacket_send','redpacket_receive',
    'withdrawal','admin_adjust','mic_pay','mic_income','mic_refund',
    'vip_pay','room_fee'
  ) NOT NULL;

-- ---------- 2. rooms 付费直播列 ----------
ALTER TABLE rooms
  ADD COLUMN is_paid TINYINT(1) NOT NULL DEFAULT 0 COMMENT '付费直播间开关' AFTER banned,
  ADD COLUMN price_per_min_coins INT NOT NULL DEFAULT 0 COMMENT '付费房每分钟价格（币）' AFTER is_paid;

-- ---------- 3. memberships：VIP 会员记录（一次购买一行，续费新增行） ----------
CREATE TABLE IF NOT EXISTS memberships (
  id           VARCHAR(64)  NOT NULL PRIMARY KEY,
  user_id      VARCHAR(40)  NOT NULL,
  source       ENUM('purchase','admin') NOT NULL DEFAULT 'purchase',
  price_coins  INT          NOT NULL DEFAULT 0,
  starts_at    BIGINT       NOT NULL,
  expires_at   BIGINT       NOT NULL,
  created_at   BIGINT       NOT NULL,
  KEY idx_user_expires (user_id, expires_at),
  KEY idx_expires (expires_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='VIP 会员记录';

-- ---------- 4. watch_trials：免费房试看计时（唯一事实源，粘性过期永不清零） ----------
-- 联合主键 (user_id, room_id) 即天然按行互斥，UPSERT 一条语句原子累计，
-- 并发心跳不会双计/丢计；「先 SELECT 再 UPDATE」两步写法已禁止。
CREATE TABLE IF NOT EXISTS watch_trials (
  user_id         VARCHAR(64) NOT NULL,
  room_id         VARCHAR(64) NOT NULL,
  watched_seconds INT         NOT NULL DEFAULT 0,
  updated_at      BIGINT      NOT NULL,
  PRIMARY KEY (user_id, room_id)
) ENGINE=InnoDB COMMENT='免费房试看计时（持久化，重进/重登/Redis 重启均不重置）';
