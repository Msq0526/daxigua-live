-- 035_wallet_type_room_fee.sql：流水类型补上 room_fee（付费房按分钟扣费）
-- 背景：付费房的结算（vip.service.ts 的 billPaidRoom → transferCoins）写的是 room_fee，
-- 但 027 / 031 重写枚举时写成了 room_pay，而代码里没有任何地方写 room_pay。
-- 结果是观众看满一分钟结算时流水写入报错、转账整体回滚，之后每次心跳都失败，钱一直扣不成。
-- 这里把 room_fee 追加到枚举末尾：只在末尾追加枚举值 MySQL 8 不重建表，room_pay 原样保留。
-- 幂等：MODIFY ENUM 可重复执行。

ALTER TABLE wallet_transactions MODIFY COLUMN type
  ENUM('recharge','gift_send','gift_receive','redpacket_send','redpacket_receive','withdrawal','admin_adjust',
       'mic_pay','mic_income','mic_refund','vip_pay','room_pay',
       'pv_pay','pv_income','pv_refund','lottery_fee','lottery_income','redpacket_refund','room_fee')
  NOT NULL COMMENT '交易类型';
