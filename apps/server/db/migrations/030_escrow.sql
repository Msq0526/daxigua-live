-- 030_escrow.sql：连麦 / 私密通话的资金托管标记
-- 背景：旧流程在「申请」时就把钱直接转进主播的可用余额；主播把钱花掉或提现后再拒绝 / 超时，
--       退款就失败了（私密通话会一直卡在待审批，连麦则静默不退、人工补）。
-- 方案：申请时只把付款方的币「冻结」在自己钱包里（escrowCoins），履约完成才结算给主播，
--       未履约直接解冻退回——钱从未离开付款方，退款不可能因为主播余额不足而失败。
--   escrowed  这笔记录的钱是否走了托管（1 = 是；0 = 升级前创建的存量记录，沿用旧的「反向转账退款」）
--   owner_id  申请时的房主（结算给谁）；房间之后被删除也能正确结算
-- 存量数据保持 escrowed = 0，按旧逻辑处理，升级不改变在途订单的资金状态。幂等：information_schema 判断列存在性。

SET @c = (SELECT COUNT(*) FROM information_schema.COLUMNS
          WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'mic_applications' AND COLUMN_NAME = 'escrowed');
SET @ddl = IF(@c = 0, 'ALTER TABLE mic_applications ADD COLUMN escrowed TINYINT(1) NOT NULL DEFAULT 0 COMMENT ''费用是否走资金托管''', 'SELECT ''mic_applications.escrowed exists'' AS note');
PREPARE stmt FROM @ddl; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @c = (SELECT COUNT(*) FROM information_schema.COLUMNS
          WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'mic_applications' AND COLUMN_NAME = 'owner_id');
SET @ddl = IF(@c = 0, 'ALTER TABLE mic_applications ADD COLUMN owner_id VARCHAR(40) NULL COMMENT ''申请时的房主（结算对象）''', 'SELECT ''mic_applications.owner_id exists'' AS note');
PREPARE stmt FROM @ddl; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @c = (SELECT COUNT(*) FROM information_schema.COLUMNS
          WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'private_calls' AND COLUMN_NAME = 'escrowed');
SET @ddl = IF(@c = 0, 'ALTER TABLE private_calls ADD COLUMN escrowed TINYINT(1) NOT NULL DEFAULT 0 COMMENT ''费用是否走资金托管''', 'SELECT ''private_calls.escrowed exists'' AS note');
PREPARE stmt FROM @ddl; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @c = (SELECT COUNT(*) FROM information_schema.COLUMNS
          WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'private_calls' AND COLUMN_NAME = 'owner_id');
SET @ddl = IF(@c = 0, 'ALTER TABLE private_calls ADD COLUMN owner_id VARCHAR(40) NULL COMMENT ''申请时的房主（结算对象）''', 'SELECT ''private_calls.owner_id exists'' AS note');
PREPARE stmt FROM @ddl; EXECUTE stmt; DEALLOCATE PREPARE stmt;
