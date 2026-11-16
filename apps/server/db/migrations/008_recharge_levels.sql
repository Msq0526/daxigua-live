-- 充值等级 VIP1~10：累计充值定级 + 自然月保持（严格续费制）+ 免费连麦福利
-- 执行：mysql -uroot starlive < apps/server/db/migrations/008_recharge_levels.sql
--
-- 设计（两套体系不合并，24h 会员 memberships 不动）：
--   * 等级 = 由 wallets.total_recharged（累计充值）按配置阈值计算，只升不降
--   * 标识归属自然月（period_key = 'YYYY-MM'）：
--       - 达到等级的当月内标识有效
--       - 严格续费制：次月需当月累计充值 ≥ 该级阈值才重新激活
--         （status 行存 period_recharge=当月累计充值额，充值入账时同步累加）
--       - 未续费则标识次月 1 日失效（isLevelActive=false，前端按此隐藏徽标）
--   * 福利：每月 free_mic_total 次免费连麦，先扣免费次数、不扣币、房主无收入

-- ---------- 1. mic_applications：标记本次申请是否用了免费次数（0=付费，1=免费） ----------
ALTER TABLE mic_applications
  ADD COLUMN free_mic TINYINT(1) NOT NULL DEFAULT 0 COMMENT '本次连麦申请是否使用免费次数(0=付费,1=免费)' AFTER price_coins;

-- ---------- 2. 充值等级状态表（每用户一行，跨月原位重置） ----------
CREATE TABLE IF NOT EXISTS recharge_level_status (
  user_id         VARCHAR(64) NOT NULL PRIMARY KEY,
  level           TINYINT     NOT NULL DEFAULT 0 COMMENT '当前等级 0~10（0=未达 VIP1）',
  achieved_at     BIGINT      NOT NULL COMMENT '最近一次达标时间（毫秒）',
  period_key      VARCHAR(7)  NOT NULL COMMENT '标识归属自然月 YYYY-MM',
  period_recharge BIGINT      NOT NULL DEFAULT 0 COMMENT '当月累计充值额（严格续费制判定用）',
  free_mic_left   INT         NOT NULL DEFAULT 0 COMMENT '当月剩余免费连麦次数',
  free_mic_total  INT         NOT NULL DEFAULT 0 COMMENT '当月免费连麦总次数（按等级）',
  updated_at      BIGINT      NOT NULL,
  KEY idx_period (period_key)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='充值等级 VIP 状态（累计充值定级 + 自然月保持 + 免费连麦）';
