-- 收款码图片库：后台可视化上传/替换/多图历史切换 + 健康监测自动轮换
-- 执行：mysql -uroot starlive < apps/server/db/migrations/009_payment_qr.sql
CREATE TABLE IF NOT EXISTS payment_qr_images (
  id         VARCHAR(64)  NOT NULL PRIMARY KEY,
  channel    ENUM('alipay','wechat') NOT NULL,
  file_path  VARCHAR(255) NOT NULL,
  active     TINYINT      NOT NULL DEFAULT 0,
  note       VARCHAR(255) NULL,
  uploaded_by VARCHAR(64) NULL,
  created_at BIGINT       NOT NULL,
  KEY idx_pqr_channel_active (channel, active),
  KEY idx_pqr_channel_created (channel, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
