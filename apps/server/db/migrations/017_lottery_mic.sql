-- 抽奖奖品改连麦次数：房主超免费额度发起抽奖的扣费流水类型扩展
-- 执行：mysql -uroot starlive < apps/server/db/migrations/017_lottery_mic.sql

ALTER TABLE wallet_transactions
  MODIFY COLUMN type ENUM(
    'recharge','gift_send','gift_receive','redpacket_send','redpacket_receive',
    'withdrawal','admin_adjust','mic_pay','mic_income','mic_refund',
    'vip_pay','room_fee','lottery_fee','lottery_income'
  ) NOT NULL;
