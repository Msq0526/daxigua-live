-- 031_redpacket_refund.sql：红包过期退回 + 流水类型补全
-- 1) wallet_transactions.type 补上 lottery_fee / lottery_income：
--    代码在用这两个类型（抽奖第 4 次起收费），但枚举里没有 → 一到付费发起抽奖就入账失败；
--    新增 redpacket_refund（红包过期后退回未领部分）。
-- 2) redpackets.refunded_amount：过期后已退回的金额（0 = 尚未退回），保证只退一次；
--    加 expires_at 索引供定时清理扫描。
-- 幂等：MODIFY ENUM 可重复执行；加列 / 加索引用 information_schema 判断。

ALTER TABLE wallet_transactions MODIFY COLUMN type
  ENUM('recharge','gift_send','gift_receive','redpacket_send','redpacket_receive','withdrawal','admin_adjust',
       'mic_pay','mic_income','mic_refund','vip_pay','room_pay',
       'pv_pay','pv_income','pv_refund','lottery_fee','lottery_income','redpacket_refund')
  NOT NULL COMMENT '交易类型';

SET @c = (SELECT COUNT(*) FROM information_schema.COLUMNS
          WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'redpackets' AND COLUMN_NAME = 'refunded_amount');
SET @ddl = IF(@c = 0,
  'ALTER TABLE redpackets ADD COLUMN refunded_amount BIGINT NOT NULL DEFAULT 0 COMMENT ''过期后退回发送方的金额（0 = 尚未退回）''',
  'SELECT ''redpackets.refunded_amount exists'' AS note');
PREPARE stmt FROM @ddl; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @i = (SELECT COUNT(*) FROM information_schema.STATISTICS
          WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'redpackets' AND INDEX_NAME = 'idx_expires_refund');
SET @ddl = IF(@i = 0,
  'ALTER TABLE redpackets ADD INDEX idx_expires_refund (expires_at, refunded_amount)',
  'SELECT ''redpackets.idx_expires_refund exists'' AS note');
PREPARE stmt FROM @ddl; EXECUTE stmt; DEALLOCATE PREPARE stmt;
