#!/usr/bin/env bash
# ============================================================
# 大西瓜直播 — Linux 全栈一键部署（新服务器从零到运转）
#
# 用法（在项目根目录执行，建议 root）：
#   bash apps/server/scripts/deploy-linux.sh
#
# 自动完成：
#   1. 系统依赖（node22/pnpm/mysql/redis/ffmpeg/xvfb/chromium）
#   2. MediaMTX 下载安装（项目配置）
#   3. pnpm install + build
#   4. .env 生成（JWT 自动生成；密码交互确认）
#   5. 数据库初始化（schema + 全部迁移）
#   6. systemd 服务：daxigua-server / mediamtx / suancaihu-sync（聚合站监控 24h）
#   7. 验收提示
#
# 幂等：重复执行安全（已装的跳过，配置文件已存在不覆盖）。
# ============================================================
set -uo pipefail

PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
cd "$PROJECT_DIR"

# ── 交互确认（非交互环境用环境变量跳过提问） ──
MYSQL_PASS="${MYSQL_PASSWORD:-}"
SYNC_BOT_PASS="${SYNC_BOT_PASS:-}"
ask() { # ask 变量名 提示语 默认值
  local var="$1" prompt="$2" def="${3:-}"
  if [ -n "${!var:-}" ]; then return; fi
  if [ -t 0 ]; then
    read -rp "$prompt" val; eval "$var=\"$val\""
  else
    eval "$var=\"$def\""
  fi
}
ask MYSQL_PASS   "设置 MySQL root 密码: "            "ChangeMe_$(date +%s)"
ask SYNC_BOT_PASS "设置同步机器人密码: "              "SyncBot_$(date +%s | tail -c 6)"
JWT_SECRET="$(openssl rand -hex 32 2>/dev/null || head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')"

echo "── 1/7 系统依赖 ─────────────────────────────"
apt-get update -y
apt-get install -y curl git mysql-server redis-server ffmpeg xvfb chromium-browser 2>/dev/null \
  || apt-get install -y curl git mysql-server redis-server ffmpeg xvfb chromium
systemctl enable --now mysql redis-server 2>/dev/null || systemctl enable --now mysqld redis 2>/dev/null || true
mysql -e "ALTER USER 'root'@'localhost' IDENTIFIED WITH mysql_native_password BY '${MYSQL_PASS}'; FLUSH PRIVILEGES;" 2>/dev/null || true
command -v node >/dev/null || { curl -fsSL https://deb.nodesource.com/setup_22.x | bash -; apt-get install -y nodejs; }
npm i -g pnpm 2>/dev/null || true
echo "   node $(node -v) / pnpm $(pnpm -v)"

echo "── 2/7 MediaMTX ─────────────────────────────"
if [ ! -x /opt/mediamtx/mediamtx ]; then
  MTX_VER="1.21.4"
  curl -fsSL "https://github.com/bluenviron/mediamtx/releases/download/v${MTX_VER}/mediamtx_v${MTX_VER}_linux_amd64.tar.gz" \
    | tar -xz -C /tmp && mkdir -p /opt/mediamtx && mv /tmp/mediamtx /tmp/mediamtx.yml /opt/mediamtx/
fi
cp "$PROJECT_DIR/infra/mediamtx.yml" /opt/mediamtx/mediamtx.yml 2>/dev/null || true
echo "   /opt/mediamtx 就绪"

echo "── 3/7 构建（pnpm install + build）──────────"
pnpm install
pnpm build

echo "── 4/7 .env ─────────────────────────────────"
if [ ! -f .env ]; then
  cat > .env <<EOF
REDIS_URL=redis://localhost:6379
JWT_SECRET=${JWT_SECRET}
MYSQL_HOST=127.0.0.1
MYSQL_PORT=3306
MYSQL_USER=root
MYSQL_PASSWORD=${MYSQL_PASS}
MYSQL_DATABASE=starlive
NODE_ENV=production
PORT=3000
STREAM_PROVIDER=selfhosted
MEDIAMTX_API=http://localhost:19997
MEDIAMTX_AUTH_HOOK=http://localhost:3000/api/stream/hook
FFMPEG_PATH=/usr/bin/ffmpeg
MAX_TOTAL_PULLS=12
EXTERNAL_RECOVER_MINUTES=5
EMAIL_VERIFY_DEV_BYPASS=false
COOKIE_SECURE=true
SUANCAIHU_URL=https://live.suancaihu.eu.org/
SUANCAIHU_PASSWORD=ghs
SYNC_INTERVAL_MINUTES=30
SYNC_BOT_USER=sync-bot
SYNC_BOT_PASS=${SYNC_BOT_PASS}
EOF
  chmod 600 .env
  echo "   .env 已生成（chmod 600）"
else
  echo "   .env 已存在，跳过（不覆盖）"
fi

echo "── 5/7 数据库初始化 ─────────────────────────"
mysql -e "CREATE DATABASE IF NOT EXISTS starlive DEFAULT CHARACTER SET utf8mb4;"
mysql starlive < apps/server/db/schema.sql
for f in apps/server/db/migrations/*.sql; do mysql starlive < "$f"; done
# 同步机器人账号
BOT_HASH=$(cd apps/server && node -e "console.log(require('bcryptjs').hashSync('${SYNC_BOT_PASS}', 10))")
mysql starlive -e "INSERT IGNORE INTO users (id, username, name, email, password_hash, is_super_admin, role_id, created_at, updated_at) VALUES ('u_sync_bot_1', 'sync-bot', '同步机器人', 'sync-bot@local.dev', '${BOT_HASH}', 1, 'super_admin', UNIX_TIMESTAMP()*1000, UNIX_TIMESTAMP()*1000);"
echo "   starlive 库 + 全部迁移 + sync-bot 账号就绪"

echo "── 6/7 systemd 服务（server / mediamtx / 同步机器人）──"
RUN_USER="${SUDO_USER:-root}"
cat > /etc/systemd/system/mediamtx.service <<EOF
[Unit]
Description=MediaMTX
After=network.target
[Service]
ExecStart=/opt/mediamtx/mediamtx /opt/mediamtx/mediamtx.yml
Restart=always
RestartSec=10
[Install]
WantedBy=multi-user.target
EOF
cat > /etc/systemd/system/daxigua-server.service <<EOF
[Unit]
Description=Daxigua-live web+api
After=network.target mysql.service redis-server.service
[Service]
WorkingDirectory=${PROJECT_DIR}
ExecStart=$(command -v node) apps/server/dist/main.js
Restart=always
RestartSec=10
Environment=NODE_ENV=production
[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable --now mediamtx daxigua-server

# 同步机器人（复用既有安装脚本：Xvfb + systemd + cookie jar）
bash "$PROJECT_DIR/apps/server/scripts/install-sync-linux.sh" 2>/dev/null || \
  echo "   ⚠️ 同步机器人安装未完成（可后补：bash apps/server/scripts/install-sync-linux.sh）"

echo "── 7/7 验收 ─────────────────────────────────"
sleep 5
curl -s "http://127.0.0.1:3000/api/health" | head -c 120 || echo "health 未就绪（等服务 30s 后重试）"
echo ""
systemctl --no-pager status daxigua-server mediamtx suancaihu-sync 2>/dev/null | grep -E "service|●|Active" | head -6

cat <<EOF

✅ 部署完成
  平台：   http://$(hostname -I | awk '{print $1}'):3000   （浏览器打开 → 创建管理员）
  日志：   journalctl -u daxigua-server -f
           journalctl -u suancaihu-sync -f
  后续：   nginx + certbot 上域名/HTTPS（见 docs/部署指南-快速命令版.md 第 6 步）
           APK 构建见 mobile/scripts/build-apk.ps1（Windows）或 build-apk.sh
EOF
