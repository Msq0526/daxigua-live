#!/usr/bin/env bash
# ============================================================
# 大西瓜直播 — Linux 全栈一键部署（新服务器从零到运转）
#
# 用法（在项目根目录执行，建议 root）：
#   bash apps/server/scripts/deploy-linux.sh
#
# 自动完成：
#   1. 系统依赖（node22/pnpm/mysql/redis/ffmpeg/xvfb/chromium）
#   2. MediaMTX 下载安装（项目配置 + 自动生成并注入流鉴权回调密钥 STREAM_HOOK_KEY）
#   3. pnpm install + build
#   4. .env 生成（JWT 自动生成；密码交互确认）
#   5. 数据库初始化（schema + 全部迁移）
#   6. systemd 服务：daxigua-server / mediamtx / suancaihu-sync（聚合站监控 24h）
#   7. 验收提示
#
# 幂等：重复执行安全（已装的跳过，配置文件已存在不覆盖）。
# ============================================================
set -uo pipefail

# ── 命令行参数（全部可选；给了 --domain 就不再交互） ──
#   bash apps/server/scripts/deploy-linux.sh #        --domain live.example.com,backup.example.com --email you@example.com
DOMAINS="${DOMAINS:-}"
CERT_EMAIL="${CERT_EMAIL:-}"
while [ "$#" -gt 0 ]; do
  case "$1" in
    --domain|--domains) DOMAINS="${2:-}"; shift 2 ;;
    --email)            CERT_EMAIL="${2:-}"; shift 2 ;;
    --no-https)         DOMAINS=""; shift ;;
    -y|--yes)           ASSUME_YES=1; shift ;;
    *)                  shift ;;
  esac
done
# 域名列表规范化：去协议 / 去端口外的路径 / 去空白，逗号或空格分隔
if [ -n "$DOMAINS" ]; then
  DOMAINS="$(printf '%s' "$DOMAINS" | tr ',' ' ' | tr '，' ' ' | tr '
' ' ')"
fi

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
ask MYSQL_PASS   "设置 MySQL root 密码: "            "ChangeMe_$(openssl rand -hex 8 2>/dev/null || date +%s)"
# 机器人是超管账号：非交互默认值用随机串（时间戳可预测，不能当超管密码）
ask SYNC_BOT_PASS "设置同步机器人密码（超管账号，务必用强密码）: " "$(openssl rand -hex 12 2>/dev/null || head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n')"
JWT_SECRET="$(openssl rand -hex 32 2>/dev/null || head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')"
# 流服务器（MediaMTX）调用后端鉴权回调用的共享密钥：.env 里已有就沿用，否则生成。
# 没有它，后端只能靠「来源是本机回环且没经过反向代理」判断回调真伪，经过 nginx 的部署尤其危险。
STREAM_HOOK_KEY="$(grep -E '^STREAM_HOOK_KEY=' .env 2>/dev/null | tail -n1 | cut -d= -f2- | tr -d '"' | tr -d '\r')"
[ -n "$STREAM_HOOK_KEY" ] || STREAM_HOOK_KEY="$(openssl rand -hex 24 2>/dev/null || head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n')"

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
# 安装配置：仓库里的 mediamtx.yml，并把鉴权回调地址换成「带密钥」的形式（方式 A）——
# MediaMTX 会把地址里 用户:密钥@ 的密钥作为 Basic 认证头带给后端，后端按 STREAM_HOOK_KEY 比对。
mkdir -p /opt/mediamtx
sed "s|^authHTTPAddress:.*|authHTTPAddress: http://mtx:${STREAM_HOOK_KEY}@127.0.0.1:3000/api/stream/hook|" "$PROJECT_DIR/infra/mediamtx.yml" > /opt/mediamtx/mediamtx.yml.new
mv -f /opt/mediamtx/mediamtx.yml.new /opt/mediamtx/mediamtx.yml
chmod 600 /opt/mediamtx/mediamtx.yml   # 里面有密钥
echo "   /opt/mediamtx 就绪（鉴权回调已带密钥）"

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
STREAM_HOOK_KEY=${STREAM_HOOK_KEY}
FFMPEG_PATH=/usr/bin/ffmpeg
MAX_TOTAL_PULLS=12
EXTERNAL_RECOVER_MINUTES=5
EMAIL_VERIFY_DEV_BYPASS=false
COOKIE_SECURE=false
SUANCAIHU_URL=https://live.suancaihu.eu.org/
SUANCAIHU_PASSWORD=ghs
SYNC_INTERVAL_MINUTES=30
SYNC_BOT_USER=sync-bot
SYNC_BOT_PASS=${SYNC_BOT_PASS}
EOF
  chmod 600 .env
  echo "   .env 已生成（chmod 600）"
else
  # 已有 .env 不覆盖；只补后来新增、老部署里没有的变量
  grep -q '^STREAM_HOOK_KEY=' .env || echo "STREAM_HOOK_KEY=${STREAM_HOOK_KEY}" >> .env
  echo "   .env 已存在，跳过（不覆盖；缺失的 STREAM_HOOK_KEY 已补）"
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
# restart 而不是只 enable --now：重复部署时 MediaMTX 配置（回调密钥）和后端环境变量都要重新加载
systemctl enable mediamtx daxigua-server
systemctl restart mediamtx daxigua-server

# 同步机器人（复用既有安装脚本：Xvfb + systemd + cookie jar）
bash "$PROJECT_DIR/apps/server/scripts/install-sync-linux.sh" 2>/dev/null || \
  echo "   ⚠️ 同步机器人安装未完成（可后补：bash apps/server/scripts/install-sync-linux.sh）"

echo "── 6.5 域名 / HTTPS ─────────────────────────"
# 用法：
#   bash deploy-linux.sh --domain a.com,b.com --email you@x.com   （一次配好多域名，一张证书）
#   bash deploy-linux.sh                                          （交互询问，回车跳过）
if [ -z "$DOMAINS" ]; then
  ask CONFIG_DOMAIN "配置域名和 HTTPS？输入域名（多域名用逗号分隔，需已 A 记录解析到本机）: " ""
  DOMAINS="$CONFIG_DOMAIN"
fi
if [ -n "$DOMAINS" ]; then
  # 规范化：去掉协议 / 路径 / 末尾斜杠，只留主机名（可带端口之前的部分）
  NORM_DOMAINS=""
  for d in $DOMAINS; do
    d="${d#http://}"; d="${d#https://}"; d="${d%%/*}"; d="${d,,}"
    [ -n "$d" ] && NORM_DOMAINS="$NORM_DOMAINS $d"
  done
  DOMAINS="$(echo "$NORM_DOMAINS" | xargs)"
  PRIMARY_DOMAIN="${DOMAINS%% *}"
  CERTARGS=""
  SERVERNAMES=""
  for d in $DOMAINS; do
    CERTARGS="$CERTARGS -d $d"
    SERVERNAMES="$SERVERNAMES $d"
  done
  PUB_IP=$(curl -s --max-time 5 ifconfig.me 2>/dev/null || echo "未知")
  echo "   域名：$DOMAINS（首选 $PRIMARY_DOMAIN）"
  echo "   本机公网 IP: $PUB_IP —— 请确认以上域名的 A 记录都已指向它"
  apt-get install -y nginx certbot python3-certbot-nginx
  # nginx 反代：所有域名同一份配置（HTTP 8080? 不，80），证书由 certbot 统一签发（一张证书含多个 SAN）
  cat > /etc/nginx/sites-available/daxigua <<NGXEOF
server {
    listen 80;
    server_name${SERVERNAMES};
    client_max_body_size 30m;

    # WebSocket（弹幕/礼物/在线人数）需要 Upgrade 头
    location /socket.io/ {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Upgrade \$http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host \$host;
        proxy_set_header X-Forwarded-For \$remote_addr;
        proxy_set_header X-Forwarded-Proto \$scheme;
        proxy_read_timeout 600s;
    }

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_set_header Host \$host;
        proxy_set_header X-Forwarded-For \$remote_addr;
        proxy_set_header X-Forwarded-Proto \$scheme;
        proxy_read_timeout 300s;
    }

    # WebRTC 信令（WHIP 推流 / WHEP 拉流）：HTTPS 页面不能请求 http://:8889，走同域反代
    # 音视频媒体（ICE）不经 nginx，直连 8189（防火墙要放行）
    location ~ ^/[A-Za-z0-9_.-]+/(whip|whep)(/.*)?$ {
        proxy_pass http://127.0.0.1:8889;
        proxy_http_version 1.1;
        proxy_set_header Host \$host;
        proxy_set_header X-Forwarded-For \$remote_addr;
        proxy_read_timeout 300s;
    }
}
NGXEOF
  ln -sf /etc/nginx/sites-available/daxigua /etc/nginx/sites-enabled/daxigua
  rm -f /etc/nginx/sites-enabled/default
  nginx -t && systemctl reload nginx

  # HTTPS：一张证书覆盖全部域名；已有证书时 certbot 会续期/扩展 SAN（--expand）
  if [ -z "$CERT_EMAIL" ] && [ -t 0 ]; then
    ask CERT_EMAIL "Let's Encrypt 通知邮箱（回车跳过）: " ""
  fi
  if [ -n "$CERT_EMAIL" ]; then
    certbot --nginx $CERTARGS -m "$CERT_EMAIL" --agree-tos --non-interactive --expand --redirect
  else
    certbot --nginx $CERTARGS --register-unsafely-without-email --agree-tos --non-interactive --expand --redirect
  fi
  systemctl enable --now certbot.timer 2>/dev/null || true
  # HTTPS 生效后把会话 Cookie 标成 Secure（之前用 IP:3000 访问时必须是 false，否则浏览器不保存 Cookie）
  if grep -q '^COOKIE_SECURE=' .env; then
    sed -i 's/^COOKIE_SECURE=.*/COOKIE_SECURE=true/' .env
  else
    echo 'COOKIE_SECURE=true' >> .env
  fi

  # 站点对外地址（支付回调/播放地址基于此生成；后台 Redis 配置优先于此兜底）
  grep -q "APP_BASE_URL" .env || echo "APP_BASE_URL=https://${PRIMARY_DOMAIN}" >> .env
  # WHIP / WHEP 走同域反代（HTTPS）
  grep -q '^WEBRTC_BASE_URL=' .env || echo "WEBRTC_BASE_URL=https://${PRIMARY_DOMAIN}" >> .env

  # 多域名轮换：把其余域名写进后台「App 备用域名」——已安装的 App 下次启动会自动拿到并切换
  if [ "$(echo "$DOMAINS" | wc -w)" -gt 1 ]; then
    BACKUP_LIST=""
    FIRST=1
    for d in $DOMAINS; do
      if [ "$FIRST" = "1" ]; then FIRST=0; continue; fi
      BACKUP_LIST="$BACKUP_LIST,https://$d"
    done
    BACKUP_LIST="${BACKUP_LIST#,}"
    if node apps/server/scripts/set-backup-domains.mjs "$BACKUP_LIST"; then
      :
    else
      echo "   ⚠️ 备用域名写入失败（可在后台「站点设置 → App 备用域名」手动填：$BACKUP_LIST）"
    fi
  fi

  systemctl restart daxigua-server

  # 防火墙（只留必要端口）：8189 是 WebRTC 音视频媒体（ICE）
  if command -v ufw >/dev/null; then
    ufw allow 22/tcp; ufw allow 80/tcp; ufw allow 443/tcp; ufw allow 1935/tcp
    ufw allow 8189/udp; ufw allow 8189/tcp
    ufw --force enable
    echo "   防火墙已启用：22/80/443/1935 + WebRTC 媒体 8189（8888/8889/19997 不对公网开放）"
  fi
  echo "   ✅ HTTPS 就绪：$(for d in $DOMAINS; do printf 'https://%s ' "$d"; done)（证书自动续期）"
else
  echo "   跳过域名/HTTPS（之后可加：bash apps/server/scripts/deploy-linux.sh --domain 你的域名 --email 邮箱）"
fi

echo "── 6.6 App 自动同步（每 6 小时检测本地源码变化并重建 APK）──"
# 逻辑：git 有新提交 → pull → 注入服务器域名 → build-apk.sh（自动准备编译环境）
#       → APK 自动发布到 /app 下载页。编译环境（JDK17/Android SDK）由
#       build-apk.sh 首次运行自动下载到 .toolchain（约 3GB，一次性）。
APP_SYNC_INTERVAL="${APP_SYNC_INTERVAL_HOURS:-6}"
CRON_LINE="0 */${APP_SYNC_INTERVAL_HOURS:-6} * * * cd ${PROJECT_DIR} && bash apps/server/scripts/app-autosync.sh >> logs/app-autosync.log 2>&1"
( crontab -l 2>/dev/null | grep -v "app-autosync.sh" ; echo "$CRON_LINE" ) | crontab - 2>/dev/null && \
  echo "   已注册计划任务（每 ${APP_SYNC_INTERVAL_HOURS:-6} 小时；首次构建自动下载编译环境约 3GB）" || \
  echo "   ⚠️ crontab 注册失败（可手动：$CRON_LINE）"
# 立即跑一轮（当前代码构建首批 APK 上架下载页；服务器需 4GB+ 内存，构建约 10-20 分钟）
if [ "${APP_AUTOSYNC_NOW:-1}" = "1" ]; then
  bash "$PROJECT_DIR/apps/server/scripts/app-autosync.sh" 2>&1 | tail -4 || \
    echo "   ⚠️ 首轮 App 同步未完成（日志 logs/app-autosync.log；下轮 cron 自动重试）"
fi

echo "── 7/7 验收 ─────────────────────────────────"
sleep 5
curl -s "http://127.0.0.1:3000/api/health" | head -c 120 || echo "health 未就绪（等服务 30s 后重试）"
echo ""
systemctl --no-pager status daxigua-server mediamtx suancaihu-sync 2>/dev/null | grep -E "service|●|Active" | head -6

cat <<EOF

✅ 部署完成
  平台：   ${CONFIG_DOMAIN:+https://${CONFIG_DOMAIN}}${CONFIG_DOMAIN:-http://$(hostname -I | awk '{print $1}'):3000}   （浏览器打开 → 创建管理员）
  日志：   journalctl -u daxigua-server -f
           journalctl -u suancaihu-sync -f
  后续：   APK 发布（mobile/scripts/build-apk 脚本）→ apps/web/public/downloads/
           APK 构建见 mobile/scripts/build-apk.ps1（Windows）或 build-apk.sh
EOF
