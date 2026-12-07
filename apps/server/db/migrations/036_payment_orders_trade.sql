-- 036_payment_orders_trade.sql：充值订单记下网关交易号和支付时间
-- 背景：订单入账时只在钱包流水备注里留了网关交易号，订单本身没有。后台核账要能直接看出
--       「客户用哪个通道发起、网关那边的交易号是多少、什么时候付的」，不用去翻流水。
--   trade_no  网关回调 / 查单带回来的交易号；收款码人工核账的记 admin_<管理员id>
--   paid_at   入账时间
-- 幂等：加列用 information_schema 判断。

SET @c = (SELECT COUNT(*) FROM information_schema.COLUMNS
          WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'payment_orders' AND COLUMN_NAME = 'trade_no');
SET @ddl = IF(@c = 0, 'ALTER TABLE payment_orders ADD COLUMN trade_no VARCHAR(80) DEFAULT NULL COMMENT ''网关交易号（入账时记）''', 'SELECT ''payment_orders.trade_no exists'' AS note');
PREPARE stmt FROM @ddl; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @c = (SELECT COUNT(*) FROM information_schema.COLUMNS
          WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'payment_orders' AND COLUMN_NAME = 'paid_at');
SET @ddl = IF(@c = 0, 'ALTER TABLE payment_orders ADD COLUMN paid_at BIGINT DEFAULT NULL COMMENT ''入账时间''', 'SELECT ''payment_orders.paid_at exists'' AS note');
PREPARE stmt FROM @ddl; EXECUTE stmt; DEALLOCATE PREPARE stmt;
