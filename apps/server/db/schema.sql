-- ============================================================
-- StarLive 二开 · MySQL 业务库（P1）
-- 设计原则：
--   1) "钱"和"关系"进 MySQL（可事务、可对账、可查询）
--   2) 实时态（在线人数、弹幕广播、限流、分布式锁、JWT 黑名单）继续放 Redis
--   3) 主键沿用业务字符串 ID（u_xxx / room_xxx），便于与 Redis 时期数据、前端引用保持一致
--   4) 时间统一存毫秒 BIGINT（与原 Redis 里的 ts/createdAt 数字一致），避免时区坑
-- 用法：
--   mysql -uroot -p < schema.sql
-- ============================================================

CREATE DATABASE IF NOT EXISTS starlive
  DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci;

USE starlive;

-- ---------- 1. 用户 ----------
CREATE TABLE IF NOT EXISTS users (
  id            VARCHAR(40)  NOT NULL,
  username      VARCHAR(64)  NOT NULL COMMENT '登录账号',
  name          VARCHAR(64)  NOT NULL COMMENT '昵称',
  email         VARCHAR(128) DEFAULT NULL,
  password_hash VARCHAR(128) DEFAULT NULL COMMENT 'sha256，上游实现；后续可换 bcrypt',
  avatar_url    VARCHAR(512) DEFAULT NULL,
  oauth_id      VARCHAR(128) DEFAULT NULL COMMENT '第三方登录ID',
  oauth_name    VARCHAR(128) DEFAULT NULL COMMENT '第三方昵称',
  banned        TINYINT(1)   NOT NULL DEFAULT 0,
  muted         TINYINT(1)   NOT NULL DEFAULT 0,
  role_id       VARCHAR(40)  DEFAULT NULL COMMENT '关联 roles.id，NULL=普通用户',
  is_super_admin TINYINT(1)  NOT NULL DEFAULT 0,
  created_at    BIGINT       NOT NULL,
  updated_at    BIGINT       NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uk_username (username),
  UNIQUE KEY uk_email (email),
  KEY idx_created (created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='用户';

-- ---------- 2. 角色与权限 ----------
CREATE TABLE IF NOT EXISTS roles (
  id          VARCHAR(40)  NOT NULL,
  name        VARCHAR(64)  NOT NULL,
  permissions JSON         NOT NULL COMMENT '权限点数组，如 ["rooms.*","users.*"]',
  created_at  BIGINT       NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uk_name (name)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='角色（RBAC）';

-- ---------- 3. 直播间 ----------
CREATE TABLE IF NOT EXISTS rooms (
  id            VARCHAR(64)  NOT NULL,
  title         VARCHAR(120) NOT NULL,
  announcement  TEXT,
  owner_id      VARCHAR(40)  NOT NULL,
  is_public     TINYINT(1)   NOT NULL DEFAULT 1,
  password_hash VARCHAR(128) DEFAULT NULL COMMENT '私密房间密码哈希',
  category      VARCHAR(40)  DEFAULT NULL,
  tags          JSON         DEFAULT NULL,
  status        ENUM('idle','connected','active') NOT NULL DEFAULT 'idle' COMMENT '实时状态，写入 MySQL 仅供参考，真值以 MediaMTX API 为准',
  stream_id     VARCHAR(128) DEFAULT NULL,
  stream_key    VARCHAR(128) DEFAULT NULL COMMENT '推流 key（OBS/手机）',
  playback_id   VARCHAR(128) DEFAULT NULL,
  playback_url  VARCHAR(512) DEFAULT NULL,
  provider      VARCHAR(32)  NOT NULL DEFAULT 'selfhosted',
  room_type     ENUM('normal','redirect') NOT NULL DEFAULT 'normal' COMMENT '房间类型：normal=普通直播间 redirect=内容源观看房',
  banned        TINYINT(1)   NOT NULL DEFAULT 0,
  record_enabled TINYINT(1)  NOT NULL DEFAULT 0 COMMENT '房间级录播开关（admin 接口/Worker 读取）',
  created_at    BIGINT       NOT NULL,
  updated_at    BIGINT       NOT NULL,
  PRIMARY KEY (id),
  KEY idx_owner (owner_id),
  KEY idx_status_public (status, is_public),
  UNIQUE KEY uk_stream_key (stream_key)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='直播间';

-- ---------- 4. 钱包（一人一行） ----------
CREATE TABLE IF NOT EXISTS wallets (
  user_id         VARCHAR(40) NOT NULL,
  coins           BIGINT      NOT NULL DEFAULT 0 COMMENT '可用余额',
  frozen_coins    BIGINT      NOT NULL DEFAULT 0 COMMENT '提现冻结',
  total_recharged BIGINT      NOT NULL DEFAULT 0,
  total_withdrawn BIGINT      NOT NULL DEFAULT 0,
  total_received  BIGINT      NOT NULL DEFAULT 0 COMMENT '收到的礼物总额（主播收益）',
  updated_at      BIGINT      NOT NULL,
  PRIMARY KEY (user_id),
  CONSTRAINT ck_coins_nonneg CHECK (coins >= 0),
  CONSTRAINT ck_frozen_nonneg CHECK (frozen_coins >= 0)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='钱包余额';

-- ---------- 5. 资金流水（只增不改） ----------
CREATE TABLE IF NOT EXISTS wallet_transactions (
  id            VARCHAR(48) NOT NULL,
  user_id       VARCHAR(40) NOT NULL,
  type          ENUM('recharge','gift_send','gift_receive','redpacket_send','redpacket_receive','withdrawal','admin_adjust') NOT NULL,
  amount        BIGINT      NOT NULL COMMENT '正=入账，负=出账',
  balance_after BIGINT      NOT NULL COMMENT '变动后可用余额，便于对账',
  ref_id        VARCHAR(64) DEFAULT NULL COMMENT '关联订单/礼物/红包 ID',
  meta          TEXT        DEFAULT NULL COMMENT '附加信息（礼物ID/订单号等，原样存字符串）',
  created_at    BIGINT      NOT NULL,
  PRIMARY KEY (id),
  KEY idx_user_time (user_id, created_at),
  KEY idx_type_time (type, created_at),
  KEY idx_ref (ref_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='资金流水（对账依据）';

-- ---------- 6. 充值订单（含收款码人工核账） ----------
CREATE TABLE IF NOT EXISTS payment_orders (
  id            VARCHAR(48)  NOT NULL,
  user_id       VARCHAR(40)  NOT NULL,
  amount_fen    BIGINT       NOT NULL COMMENT '金额（分），避免浮点',
  coins         BIGINT       NOT NULL COMMENT '应到账币数（按下单时汇率快照）',
  rate          INT          NOT NULL COMMENT '汇率快照：1 元 = rate 币',
  provider      VARCHAR(32)  NOT NULL DEFAULT 'manual' COMMENT 'manual=收款码人工核账',
  status        ENUM('pending','pending_review','paid','failed','refunded','expired') NOT NULL DEFAULT 'pending',
  remark_code   VARCHAR(24)  NOT NULL COMMENT '转账备注码（后 6 位），用于人工匹配到账',
  payer_note    VARCHAR(255) DEFAULT NULL COMMENT '用户提交的付款说明/交易号',
  screenshot_url VARCHAR(512) DEFAULT NULL COMMENT '付款截图',
  reviewed_by   VARCHAR(40)  DEFAULT NULL,
  reviewed_at   BIGINT       DEFAULT NULL,
  created_at    BIGINT       NOT NULL,
  updated_at    BIGINT       NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uk_remark (remark_code),
  KEY idx_user_time (user_id, created_at),
  KEY idx_status_time (status, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='充值订单（收款码/网关共用）';

-- ---------- 7. 提现申请 ----------
CREATE TABLE IF NOT EXISTS withdrawals (
  id          VARCHAR(48) NOT NULL,
  user_id     VARCHAR(40) NOT NULL,
  amount_fen  BIGINT      NOT NULL COMMENT '申请金额（分）',
  fee_fen     BIGINT      NOT NULL DEFAULT 0 COMMENT '手续费（分）',
  net_fen     BIGINT      NOT NULL COMMENT '实际打款（分）',
  status      ENUM('pending','processing','completed','rejected') NOT NULL DEFAULT 'pending',
  account_info VARCHAR(255) DEFAULT NULL COMMENT '收款账号（脱敏存）',
  remark      VARCHAR(255) DEFAULT NULL,
  reviewed_by VARCHAR(40) DEFAULT NULL,
  reviewed_at BIGINT      DEFAULT NULL,
  created_at  BIGINT      NOT NULL,
  updated_at  BIGINT      NOT NULL,
  PRIMARY KEY (id),
  KEY idx_user_time (user_id, created_at),
  KEY idx_status_time (status, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='提现申请';

-- ---------- 8. 礼物定义（可后台改名字/换图标） ----------
CREATE TABLE IF NOT EXISTS gifts (
  id          VARCHAR(40)  NOT NULL,
  name        VARCHAR(64)  NOT NULL,
  icon_url    VARCHAR(512) DEFAULT NULL,
  animation_url VARCHAR(512) DEFAULT NULL COMMENT '礼物动效（lottie/webp）',
  price_coins BIGINT       NOT NULL,
  sort        INT          NOT NULL DEFAULT 0,
  enabled     TINYINT(1)   NOT NULL DEFAULT 1,
  created_at  BIGINT       NOT NULL,
  updated_at  BIGINT       NOT NULL,
  PRIMARY KEY (id),
  KEY idx_enabled_sort (enabled, sort)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='礼物定义';

-- ---------- 9. 关注关系 ----------
CREATE TABLE IF NOT EXISTS follows (
  follower_id VARCHAR(40) NOT NULL,
  streamer_id VARCHAR(40) NOT NULL,
  created_at  BIGINT      NOT NULL,
  PRIMARY KEY (follower_id, streamer_id),
  KEY idx_streamer (streamer_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='关注关系';

-- ---------- 10. 治理日志（房管操作/举报处理） ----------
CREATE TABLE IF NOT EXISTS moderation_logs (
  id             VARCHAR(48) NOT NULL,
  room_id        VARCHAR(64) DEFAULT NULL,
  operator_id    VARCHAR(40) NOT NULL,
  action         VARCHAR(32) NOT NULL COMMENT 'mute/unmute/ban/unban/kick/report_process/...',
  target_user_id VARCHAR(40) DEFAULT NULL,
  detail         JSON        DEFAULT NULL,
  created_at     BIGINT      NOT NULL,
  PRIMARY KEY (id),
  KEY idx_room_time (room_id, created_at),
  KEY idx_operator (operator_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='治理/审计日志';

-- ---------- 11. 系统配置（货币名字/图标/功能开关，满足"改名换图标"） ----------
CREATE TABLE IF NOT EXISTS system_config (
  k          VARCHAR(64) NOT NULL,
  v          JSON        NOT NULL,
  updated_at BIGINT      NOT NULL,
  PRIMARY KEY (k)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='系统配置 key-value（含货币名称/图标/汇率）';

-- 货币与礼物相关的默认配置（改名字、换图标只改这里）
INSERT INTO system_config (k, v, updated_at) VALUES
  ('currency', JSON_OBJECT('name','星币','symbol','SC','iconUrl','/assets/coin.svg','rate',100,'appVisible', FALSE), UNIX_TIMESTAMP()*1000),
  ('features', JSON_OBJECT('economy', FALSE, 'recording', FALSE, 'transcoding', FALSE, 'lottery', FALSE, 'registration', TRUE, 'publicList', TRUE), UNIX_TIMESTAMP()*1000)
ON DUPLICATE KEY UPDATE k = k;

-- 默认礼物（图标后续后台上传替换）
INSERT INTO gifts (id,name,icon_url,price_coins,sort,enabled,created_at,updated_at) VALUES
  ('g_heart','小心心',NULL,1,1,1,UNIX_TIMESTAMP()*1000,UNIX_TIMESTAMP()*1000),
  ('g_rose','玫瑰花',NULL,5,2,1,UNIX_TIMESTAMP()*1000,UNIX_TIMESTAMP()*1000),
  ('g_car','跑车',NULL,66,3,1,UNIX_TIMESTAMP()*1000,UNIX_TIMESTAMP()*1000)
ON DUPLICATE KEY UPDATE id = id;

-- ---------- 12. 内容标签（B方案标签体系：内容 ↔ 标签 多对多） ----------
CREATE TABLE IF NOT EXISTS tags (
  id         VARCHAR(40) NOT NULL,
  name       VARCHAR(64) NOT NULL COMMENT '标签名（唯一）',
  created_at BIGINT      NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uk_tag_name (name)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='内容标签字典';

CREATE TABLE IF NOT EXISTS content_tags (
  content_type ENUM('vod','external','tvbox_channel') NOT NULL COMMENT '内容来源类型',
  content_id   VARCHAR(64) NOT NULL COMMENT 'vod_sources.id / external_sources.id / rooms.id',
  tag_id       VARCHAR(40) NOT NULL,
  PRIMARY KEY (content_type, content_id, tag_id),
  KEY idx_tag_lookup (content_type, tag_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='内容↔标签映射';

-- 预置内置标签（幂等；任一内置名已存在则整批跳过，防唯一键冲突）
INSERT INTO tags (id, name, created_at)
SELECT * FROM (
  SELECT 'tag_movie'   AS id, '电影'   AS name, 0 AS created_at
  UNION ALL SELECT 'tag_tv',      '电视剧', 0
  UNION ALL SELECT 'tag_variety', '综艺',   0
  UNION ALL SELECT 'tag_sports',  '体育',   0
  UNION ALL SELECT 'tag_cctv',    '央视卫视', 0
  UNION ALL SELECT 'tag_hmt',     '港澳台', 0
) AS seed
WHERE NOT EXISTS (
  SELECT 1 FROM tags WHERE name IN ('电影','电视剧','综艺','体育','央视卫视','港澳台')
);
