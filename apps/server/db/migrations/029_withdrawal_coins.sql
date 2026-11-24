-- 029_withdrawal_coins.sql：提现按「币」记账，法币金额按充值比例换算
-- 背景：旧实现把提现金额写死成 1 币 = 1 元（amount_fen = 币数 × 100），而充值侧是
--       1 元 = gift_coin_ratio 币。只要比例 ≠ 1 就存在「充值 → 提现」套利；
--       更严重的是审核拒绝时解冻用的是「元」而不是「币」——比例 100 时冻结 100 币只退回 1 币。
-- 方案：
--   coins      冻结并提现的币数（钱包余额、解冻、退回都按它算）
--   coin_rate  申请当时的充值比例（1 元 = N 币），法币金额 = coins / coin_rate，随申请留存，
--              之后改比例不影响已有申请的审核与打款
-- 存量行：coins = 0 的旧行按 1 币 = 1 元回退（与旧逻辑一致）。幂等：information_schema 判断列存在性。

SET @c1 = (SELECT COUNT(*) FROM information_schema.COLUMNS
           WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'withdrawals' AND COLUMN_NAME = 'coins');
SET @ddl = IF(@c1 = 0,
  'ALTER TABLE withdrawals ADD COLUMN coins BIGINT NOT NULL DEFAULT 0 COMMENT ''冻结并提现的币数''',
  'SELECT ''withdrawals.coins already exists, skip'' AS note');
PREPARE stmt FROM @ddl; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @c2 = (SELECT COUNT(*) FROM information_schema.COLUMNS
           WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'withdrawals' AND COLUMN_NAME = 'coin_rate');
SET @ddl = IF(@c2 = 0,
  'ALTER TABLE withdrawals ADD COLUMN coin_rate INT NOT NULL DEFAULT 0 COMMENT ''申请时的充值比例（1 元 = N 币）''',
  'SELECT ''withdrawals.coin_rate already exists, skip'' AS note');
PREPARE stmt FROM @ddl; EXECUTE stmt; DEALLOCATE PREPARE stmt;
