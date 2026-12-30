#!/usr/bin/env bash
# ============================================================
# 大西瓜-live — Linux 全栈一键部署（新服务器从零到运转）
#
# 用法（在项目根目录执行，建议 root）：
#   bash deploy.sh                                        # 先用 http://服务器IP:3000 跑起来
#   bash deploy.sh --domain a.com,b.com --email you@x.com  # 多域名 + HTTPS，一张证书
#   bash deploy.sh --domain a.com,b.com --nav-domain nav.c.com   # 再配一个「域名导航页」域名（见 --nav-domain）
#
# 自动完成：
#   1. 系统依赖（node22/pnpm/mysql/redis/ffmpeg/xvfb/chromium）
#   2. MediaMTX 下载安装（项目配置 + 自动生成并注入流鉴权回调密钥 STREAM_HOOK_KEY）
#   3. pnpm install + build
#   4. .env 生成（JWT 自动生成；密码交互确认）
#   5. 数据库初始化（建库 → 基线 → 迁移执行器 migrate.mjs，只执行没跑过的迁移）
#   6. systemd 服务：daxigua-server / daxigua-worker（录播）/ mediamtx / suancaihu-sync（聚合站同步）
#   7. 域名 / HTTPS（可选）+ App 自动构建计划任务 + 验收
#
# 幂等：重复执行安全（已装的跳过，配置文件已存在不覆盖，迁移只执行一次）。
# ============================================================
set -uo pipefail

PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
cd "$PROJECT_DIR"

# ── 命令行参数（全部可选；给了 --domain 就不再交互询问域名） ──
#   --nav-domain 域名   域名导航页：用这个域名打开首页时先显示「首用 / 备用 / 收藏域名」（60 秒无操作自动进首用域名）
DOMAINS="${DOMAINS:-}"
NAV_DOMAINS="${NAV_DOMAIN:-}"; NAV_GIVEN=0
CERT_EMAIL="${CERT_EMAIL:-}"
while [ "$#" -gt 0 ]; do
  case "$1" in
    --domain|--domains) DOMAINS="${2:-}"; shift 2 ;;
    --nav-domain|--nav-domains) NAV_DOMAINS="${2:-}"; NAV_GIVEN=1; shift 2 ;;
    --email)            CERT_EMAIL="${2:-}"; shift 2 ;;
    --no-https)         DOMAINS=""; shift ;;
    -y|--yes)           ASSUME_YES=1; shift ;;
    *)                  shift ;;
  esac
done
# 域名列表规范化：去协议 / 去路径 / 去空白，逗号或空格分隔
if [ -n "$DOMAINS" ]; then
  DOMAINS="$(printf '%s' "$DOMAINS" | tr ',，' '  ' | tr -d '\r\n' | xargs)"
fi
if [ -n "$NAV_DOMAINS" ]; then
  NAV_DOMAINS="$(printf '%s' "$NAV_DOMAINS" | tr ',，' '  ' | tr -d '\r\n' | xargs)"
fi

fail() { echo "❌ $*" >&2; exit 1; }

# env_of KEY：读 .env 里某一项的值（没有 .env / 没有这一项 → 空串）
env_of() { grep -E "^$1=" .env 2>/dev/null | tail -n1 | cut -d= -f2- | tr -d '\r'; }
# set_env KEY VALUE：.env 里有这一项就改，没有就追加（值按字面量写入，不经 shell / sed 转义）
set_env() {
  K="$1" V="$2" awk 'BEGIN { k = ENVIRON["K"]; v = ENVIRON["V"] }
    { if (index($0, k "=") == 1) { print k "=" v; done = 1 } else print }
    END { if (!done) print k "=" v }' .env > .env.tmp && cat .env.tmp > .env && rm -f .env.tmp
}
host_of() { printf '%s' "${1:-}" | tr 'A-Z' 'a-z' | sed -e 's#^https\?://##' -e 's#/.*$##' -e 's#:.*$##'; } # 取地址里的主机名（小写，去协议 / 路径 / 端口）
is_nav_host() { # is_nav_host 域名：这个域名是否在导航域名列表（NAV_DOMAINS）里——按主机名比较
  local d nd
  d="$(host_of "$1")"
  [ -n "$d" ] || return 1
  for nd in $(printf '%s' "${NAV_DOMAINS:-}" | tr ',，' '   '); do
    [ "$(host_of "$nd")" = "$d" ] && return 0
  done
  return 1
}

# ── 交互确认（非交互环境用环境变量 / 默认值） ──
ask() { # ask 变量名 提示语 默认值
  local var="$1" prompt="$2" def="${3:-}" val=""
  if [ -n "${!var:-}" ]; then return; fi
  if [ -t 0 ]; then
    read -rp "$prompt" val || val="$def"
  else
    val="$def"
  fi
  eval "$var=\"\$val\""
}
rand_hex() { openssl rand -hex "$1" 2>/dev/null || head -c "$1" /dev/urandom | od -An -tx1 | tr -d ' \n'; }

# MySQL 密码的来源优先级：命令行环境变量 MYSQL_PASSWORD > 已有 .env 里的值（老部署沿用，不重复设置）> 交互 / 随机
ENV_MYSQL_USER="$(env_of MYSQL_USER)"
if [ -n "${MYSQL_PASSWORD:-}" ]; then
  MYSQL_PASS="${MYSQL_PASSWORD}"
elif [ -n "$(env_of MYSQL_PASSWORD)" ]; then
  MYSQL_PASS="$(env_of MYSQL_PASSWORD)"
else
  MYSQL_PASS=""
fi
if [ -z "$MYSQL_PASS" ]; then
  ask MYSQL_PASS "设置 MySQL root 密码（至少 8 位；已装有 MySQL 的机器请填现有密码）: " "ChangeMe_$(rand_hex 8)"
fi
[ "${#MYSQL_PASS}" -ge 8 ] || fail "MySQL 密码至少 8 位（交互时直接回车是空密码，不安全）；也可以用 MYSQL_PASSWORD=... 传入"
# 机器人是超管账号：非交互默认值用随机串（时间戳可预测，不能当超管密码）
if [ -z "${SYNC_BOT_PASS:-}" ] && [ -n "$(env_of SYNC_BOT_PASS)" ]; then SYNC_BOT_PASS="$(env_of SYNC_BOT_PASS)"; fi
ask SYNC_BOT_PASS "设置同步机器人密码（超管账号，务必用强密码）: " "$(rand_hex 12)"
[ "${#SYNC_BOT_PASS}" -ge 12 ] || fail "同步机器人密码至少 12 位（超管账号）；也可以用 SYNC_BOT_PASS=... 传入"
JWT_SECRET="$(rand_hex 32)"
# 流服务器（MediaMTX）调用后端鉴权回调用的共享密钥：.env 里已有就沿用，否则生成。
# 没有它，后端只能靠「来源是本机回环且没经过反向代理」判断回调真伪，经过 nginx 的部署尤其危险。
STREAM_HOOK_KEY="$(grep -E '^STREAM_HOOK_KEY=' .env 2>/dev/null | tail -n1 | cut -d= -f2- | tr -d '"' | tr -d '\r')"
[ -n "$STREAM_HOOK_KEY" ] || STREAM_HOOK_KEY="$(rand_hex 24)"
DB_NAME="starlive"

echo "── 1/7 系统依赖 ─────────────────────────────"
export DEBIAN_FRONTEND=noninteractive
apt-get update -y
# 平台必需的依赖单独装：浏览器（只给聚合站同步机器人用）在某些云主机上是 snap 包、可能装不上，
# 不能让它拖垮 MySQL / Redis 这些核心组件的安装。
apt-get install -y curl git ca-certificates mysql-server redis-server ffmpeg unzip python3 || fail "核心依赖安装失败（apt-get）"
systemctl enable --now mysql redis-server 2>/dev/null || systemctl enable --now mysqld redis 2>/dev/null || true

# MySQL root：apt 装出来是「本机 socket 免密」（auth_socket）。这里改成密码登录（应用走 TCP 需要密码），
# 之后所有 mysql 命令都必须带密码——用 MYSQL_PWD 环境变量传给客户端，命令行里不出现明文。
# 老部署用的不是 root（自己建过账号）时不动 root 密码。
export MYSQL_PWD="${MYSQL_PASS}"
if [ -z "$ENV_MYSQL_USER" ] || [ "$ENV_MYSQL_USER" = "root" ]; then
  SQL_PASS="${MYSQL_PASS//\'/\'\'}"
  mysql -uroot -e "ALTER USER 'root'@'localhost' IDENTIFIED WITH mysql_native_password BY '${SQL_PASS}'; FLUSH PRIVILEGES;" 2>/dev/null || true
fi
if ! mysql -uroot -e "SELECT 1" >/dev/null 2>&1; then
  fail "MySQL root 无法用这个密码登录。全新安装不应出现；机器上原本就有 MySQL 的话，请把现有 root 密码通过 MYSQL_PASSWORD=... 传入再跑"
fi

# Node 22（pnpm 11 要求 Node >= 22.13）：没装、或版本太低都装 NodeSource 的 22
if ! command -v node >/dev/null 2>&1 || ! node -v 2>/dev/null | grep -qE '^v(2[2-9]|[3-9][0-9])\.'; then
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash- || fail "NodeSource 安装脚本执行失败（服务器需能访问 deb.nodesource.com）"
  apt-get install -y nodejs || fail "Node 22 安装失败"
fi
command -v pnpm >/dev/null 2>&1 || npm i -g pnpm 2>/dev/null || true
echo "   node $(node -v) / pnpm $(pnpm -v 2>/dev/null || echo 未装)"

echo "── 2/7 MediaMTX ─────────────────────────────"
if [ ! -x /opt/mediamtx/mediamtx ]; then
  MTX_VER="1.21.4"
  curl -fsSL "https://github.com/bluenviron/mediamtx/releases/download/v${MTX_VER}/mediamtx_v${MTX_VER}_linux_amd64.tar.gz" \
    | tar -xz -C /tmp || fail "MediaMTX 下载失败（服务器需能访问 github.com）"
  mkdir -p /opt/mediamtx && mv -f /tmp/mediamtx /tmp/mediamtx.yml /opt/mediamtx/
fi
# 安装配置：仓库里的 mediamtx.yml，并把鉴权回调地址换成「带密钥」的形式（方式 A）——
# MediaMTX 会把地址里 用户:密钥@ 的密钥作为 Basic 认证头带给后端，后端按 STREAM_HOOK_KEY 比对。
mkdir -p /opt/mediamtx
sed "s|^authHTTPAddress:.*|authHTTPAddress: http://mtx:${STREAM_HOOK_KEY}@127.0.0.1:3000/api/stream/hook|" "$PROJECT_DIR/infra/mediamtx.yml" > /opt/mediamtx/mediamtx.yml.new
mv -f /opt/mediamtx/mediamtx.yml.new /opt/mediamtx/mediamtx.yml
chmod 600 /opt/mediamtx/mediamtx.yml   # 里面有密钥
echo "   /opt/mediamtx 就绪（鉴权回调已带密钥）"

echo "── 3/7 构建（pnpm install + build）──────────"
pnpm install --frozen-lockfile || pnpm install || fail "依赖安装失败（pnpm install）"
pnpm build || fail "构建失败（pnpm build）"

echo "── 4/7 .env ─────────────────────────────────"
if [ ! -f .env ]; then
  cat > .env <<EOF
REDIS_URL=redis://localhost:6379
JWT_SECRET=${JWT_SECRET}
MYSQL_HOST=127.0.0.1
MYSQL_PORT=3306
MYSQL_USER=root
MYSQL_PASSWORD=${MYSQL_PASS}
MYSQL_DATABASE=${DB_NAME}
NODE_ENV=production
PORT=3000
STREAM_PROVIDER=selfhosted
MEDIAMTX_API=http://127.0.0.1:19997
MEDIAMTX_AUTH_HOOK=http://127.0.0.1:3000/api/stream/hook
STREAM_HOOK_KEY=${STREAM_HOOK_KEY}
FFMPEG_PATH=/usr/bin/ffmpeg
# 后台上传的视频存放目录（相对于服务工作目录 = 项目根目录；体量大，备份时单独打包）
VOD_DIR=./videos
MAX_TOTAL_PULLS=12
EXTERNAL_RECOVER_MINUTES=5
EMAIL_VERIFY_DEV_BYPASS=false
COOKIE_SECURE=false
SUANCAIHU_URL=https://live.suancaihu.eu.org/
SUANCAIHU_PASSWORD=ghs
SYNC_INTERVAL_MINUTES=30
SYNC_BOT_USER=sync-bot
SYNC_BOT_PASS=${SYNC_BOT_PASS}
# ── 本地支付接口（易支付回调，可选）────────────────
# 四项都填好后重新执行部署脚本，会安装 daxigua-payapi 服务（仅监听 127.0.0.1:3100），
# 后台「支付网关」里出现「易支付（本地接口）」；上游回调地址为 https://主域名/api/pay/notify。
# LOCALPAY_MID=上游商户号
# LOCALPAY_SECRET=上游商户密钥（同时用于回调验签，必须与上游一致）
# LOCALPAY_CHANNEL_CODE=通道编码
# LOCALPAY_API_KEY=本机接口访问密钥（随机长字符串，建议 openssl rand -hex 24）
# LOCALPAY_NOTIFY_URL=https://live.example.com/api/pay/notify
EOF
  chmod 600 .env
  echo "   .env 已生成（chmod 600）"
else
  # 已有 .env 不覆盖；只补后来新增、老部署里没有的变量
  grep -q '^STREAM_HOOK_KEY=' .env || echo "STREAM_HOOK_KEY=${STREAM_HOOK_KEY}" >> .env
  # 明确用 MYSQL_PASSWORD=... 传了新密码：root 密码已被改，.env 也要跟着改，否则应用连不上库
  if [ -n "${MYSQL_PASSWORD:-}" ] && [ "${ENV_MYSQL_USER:-root}" = "root" ] && [ "$MYSQL_PASS" != "$(env_of MYSQL_PASSWORD)" ]; then
    set_env MYSQL_PASSWORD "$MYSQL_PASS"
    echo "   MySQL 密码已按 MYSQL_PASSWORD 更新到 .env"
  fi
  echo "   .env 已存在，跳过（不覆盖；缺失的 STREAM_HOOK_KEY 已补）"
fi

echo "── 5/7 数据库初始化 ─────────────────────────"
# 建库 → 基线 → 迁移：全部交给迁移执行器（每个迁移只执行一次并登记，重复部署是空操作）
MYSQL_HOST=127.0.0.1 MYSQL_PORT=3306 MYSQL_USER=root MYSQL_PASSWORD="${MYSQL_PASS}" MYSQL_DATABASE="${DB_NAME}" \
  node apps/server/scripts/migrate.mjs || fail "数据库初始化 / 迁移失败（见上方 [migrate] 输出）"
# 同步机器人账号（超管）：密码以 .env 的 SYNC_BOT_PASS 为准
SYNC_BOT_USER="$(grep -E '^SYNC_BOT_USER=' .env | tail -n1 | cut -d= -f2- | tr -d '\r')"
SYNC_BOT_USER="${SYNC_BOT_USER:-sync-bot}" \
SYNC_BOT_PASS="${SYNC_BOT_PASS}" \
MYSQL_HOST=127.0.0.1 MYSQL_PORT=3306 MYSQL_USER=root MYSQL_PASSWORD="${MYSQL_PASS}" MYSQL_DATABASE="${DB_NAME}" \
  node apps/server/scripts/ensure-sync-bot.mjs || fail "同步机器人账号创建失败"
echo "   ${DB_NAME} 库 + 迁移 + sync-bot 账号就绪"

echo "── 6/7 systemd 服务（server / worker / mediamtx / 同步机器人）──"
NODE_BIN="$(command -v node)"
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
ExecStart=${NODE_BIN} apps/server/dist/main.js
Restart=always
RestartSec=10
Environment=NODE_ENV=production
[Install]
WantedBy=multi-user.target
EOF
# 录播 Worker：从队列取录制任务，用 ffmpeg 把流落盘到 recordings/（没有它，开了录播也不会有文件）
cat > /etc/systemd/system/daxigua-worker.service <<EOF
[Unit]
Description=Daxigua-live recording worker
After=network.target redis-server.service daxigua-server.service
[Service]
WorkingDirectory=${PROJECT_DIR}
ExecStart=${NODE_BIN} apps/worker/dist/main.js
Restart=always
RestartSec=10
Environment=NODE_ENV=production
Environment=RTSP_BASE_URL=rtsp://127.0.0.1:8554
Environment=RTMP_BASE_URL=rtmp://127.0.0.1:1935
[Install]
WantedBy=multi-user.target
EOF
# 本地支付接口（易支付回调）：.env 里四项 LOCALPAY_* 都配好才安装，未配置时不影响现有部署
LOCALPAY_READY=0
if [ -n "$(env_of LOCALPAY_MID)" ] && [ -n "$(env_of LOCALPAY_SECRET)" ] && [ -n "$(env_of LOCALPAY_CHANNEL_CODE)" ] && [ -n "$(env_of LOCALPAY_API_KEY)" ]; then
  LOCALPAY_READY=1
fi
if [ "$LOCALPAY_READY" = "1" ]; then
  mkdir -p "${PROJECT_DIR}/services/pay-local-api/data"
  chmod 700 "${PROJECT_DIR}/services/pay-local-api/data"
  cat > /etc/systemd/system/daxigua-payapi.service <<EOF
[Unit]
Description=Daxigua-live local payment callback API
After=network.target
[Service]
WorkingDirectory=${PROJECT_DIR}
# 让 pay-local-api 读取大西瓜 .env 里的 LOCALPAY_*（它只使用 LOCALPAY_* 前缀，不会误用大西瓜的 HOST/PORT）
Environment=PAYAPI_ENV_FILE=${PROJECT_DIR}/.env
Environment=LOCALPAY_HOST=127.0.0.1
Environment=LOCALPAY_PORT=3100
Environment=LOCALPAY_CALLBACK_FORWARD_URL=http://127.0.0.1:3000/api/payment/callback/localpay
ExecStart=${NODE_BIN} services/pay-local-api/src/server.js
Restart=always
RestartSec=10
Environment=NODE_ENV=production
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ReadWritePaths=${PROJECT_DIR}/services/pay-local-api/data
ProtectKernelTunables=true
ProtectKernelModules=true
ProtectControlGroups=true
RestrictSUIDSGID=true
LockPersonality=true
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX AF_NETLINK
UMask=0077
[Install]
WantedBy=multi-user.target
EOF
fi
systemctl daemon-reload
# restart 而不是只 enable --now：重复部署时 MediaMTX 配置（回调密钥）和后端环境变量都要重新加载
SERVICES="mediamtx daxigua-server daxigua-worker"
[ "$LOCALPAY_READY" = "1" ] && SERVICES="${SERVICES} daxigua-payapi"
systemctl enable $SERVICES 2>/dev/null || true
systemctl restart $SERVICES || fail "systemd 服务启动失败：journalctl -u daxigua-server -n 50"

# 同步机器人（可选组件：复用既有安装脚本，失败不影响平台本身）
if bash "$PROJECT_DIR/apps/server/scripts/install-sync-linux.sh"; then
  :
else
  echo "   ⚠️ 同步机器人安装未完成（只影响「聚合站自动同步」，平台本身不受影响；可后补：bash apps/server/scripts/install-sync-linux.sh）"
fi

echo "── 6.5 域名 / HTTPS ─────────────────────────"
# 用法：
#   bash deploy.sh --domain a.com,b.com --nav-domain nav.c.com --email you@x.com   （一次配好多域名 + 域名导航页，一张证书）
#   bash deploy.sh                                           （交互询问，回车跳过）
if [ -z "$DOMAINS" ]; then
  ask CONFIG_DOMAIN "配置域名和 HTTPS？输入域名（多域名用逗号分隔，需已 A 记录解析到本机）: " ""
  DOMAINS="$CONFIG_DOMAIN"
fi
# 导航域名：本次传了 --nav-domain 就以它为准（校验通过后写进 .env）；没传则沿用 .env 里的（证书与 nginx 配置都要带上它；
# 手工编辑的话可能是逗号分隔，这里统一成空格分隔）
if [ "$NAV_GIVEN" != "1" ]; then NAV_DOMAINS="$(printf '%s' "$(env_of NAV_DOMAIN)" | tr ',，' '  ' | xargs)"; fi
if [ -n "$NAV_DOMAINS" ] && [ -z "$DOMAINS" ]; then
  fail "配置了导航域名（$NAV_DOMAINS），但没有业务域名：请同时用 --domain 指定业务域名"
fi
if [ -n "$DOMAINS" ]; then
  PRIMARY_DOMAIN="$(host_of "${DOMAINS%% *}")"
  if is_nav_host "$PRIMARY_DOMAIN"; then
    fail "导航域名不能是主域名（$PRIMARY_DOMAIN）：主域名要直接进业务，请换一个二级域名做导航域名"
  fi
fi
if [ "$NAV_GIVEN" = "1" ]; then set_env NAV_DOMAIN "$NAV_DOMAINS"; fi
if [ -n "$DOMAINS" ]; then
  CERTARGS=""
  SERVERNAMES=""
  # 业务域名 + 导航域名同一张证书、同一份反代配置（列重复的只算一次）
  for d in $DOMAINS $NAV_DOMAINS; do
    d="$(host_of "$d")"
    [ -n "$d" ] || continue
    case " $SERVERNAMES " in *" $d "*) continue ;; esac
    CERTARGS="$CERTARGS -d $d"
    SERVERNAMES="$SERVERNAMES $d"
  done
  PUB_IP=$(curl -s --max-time 5 ifconfig.me 2>/dev/null || echo "未知")
  echo "   域名：$DOMAINS（首选 $PRIMARY_DOMAIN）"
  if [ -n "$NAV_DOMAINS" ]; then echo "   导航页域名：$NAV_DOMAINS"; fi
  echo "   本机公网 IP: $PUB_IP —— 请确认以上域名的 A 记录都已指向它"
  apt-get install -y nginx certbot python3-certbot-nginx || fail "nginx / certbot 安装失败"
  # nginx 反代：所有域名同一份配置，证书由 certbot 统一签发（一张证书含多个 SAN）
  cat > /etc/nginx/sites-available/daxigua <<NGXEOF
server {
    listen 80;
    server_name${SERVERNAMES};
    client_max_body_size 30m;

    # 本地支付接口（pay-local-api）异步回调：只公开这一个路径，调用本机 3100；
    # 下单 / 查单 / 余额接口不对公网暴露
    location = /api/pay/notify {
        limit_except POST { deny all; }
        proxy_pass http://127.0.0.1:3100/api/pay/notify;
        proxy_http_version 1.1;
        proxy_set_header Host \$host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto \$scheme;
        client_max_body_size 64k;
        proxy_connect_timeout 5s;
        proxy_read_timeout 30s;
        proxy_send_timeout 30s;
    }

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
  nginx -t && systemctl reload nginx || fail "nginx 配置有误（nginx -t）"

  # HTTPS：一张证书覆盖全部域名；已有证书时 certbot 会续期/扩展 SAN（--expand）
  if [ -z "$CERT_EMAIL" ] && [ -t 0 ]; then
    ask CERT_EMAIL "Let's Encrypt 通知邮箱（回车跳过）: " ""
  fi
  if [ -n "$CERT_EMAIL" ]; then
    certbot --nginx $CERTARGS -m "$CERT_EMAIL" --agree-tos --non-interactive --expand --redirect || fail "证书申请失败（域名是否已解析到本机？80 端口是否放行？）"
  else
    certbot --nginx $CERTARGS --register-unsafely-without-email --agree-tos --non-interactive --expand --redirect || fail "证书申请失败（域名是否已解析到本机？80 端口是否放行？）"
  fi
  systemctl enable --now certbot.timer 2>/dev/null || true

  # 站点对外地址（支付回调/播放地址基于此生成；后台 Redis 配置优先于此兜底）
  set_env APP_BASE_URL "https://${PRIMARY_DOMAIN}"
  # WHIP / WHEP 走同域反代（HTTPS）
  set_env WEBRTC_BASE_URL "https://${PRIMARY_DOMAIN}"
  # HTTPS 生效后把会话 Cookie 标成 Secure（之前用 IP:3000 访问时必须是 false，否则浏览器不保存 Cookie）
  set_env COOKIE_SECURE true
  # 站点在 nginx 后面：要读 X-Forwarded-For 才能拿到访客真实 IP。
  # 不设的话所有访客都会被当成 127.0.0.1，登录 / 注册 / 验证码 / 游客身份的限流变成「全站共用一个桶」
  # （全站每分钟只能登录 10 次、每小时只能发 3 封验证码）。
  set_env TRUST_PROXY true

  # 多域名轮换：把其余域名写进后台「App 备用域名」——已安装的 App 下次启动会自动拿到并切换
  if [ "$(echo "$DOMAINS" | wc -w)" -gt 1 ]; then
    BACKUP_LIST=""
    FIRST=1
    for d in $DOMAINS; do
      if [ "$FIRST" = "1" ]; then FIRST=0; continue; fi
      # 导航域名不进 App 的备用地址（App 切过去只会看到导航页）
      if is_nav_host "$d"; then continue; fi
      BACKUP_LIST="$BACKUP_LIST,https://$d"
    done
    BACKUP_LIST="${BACKUP_LIST#,}"
    node apps/server/scripts/set-backup-domains.mjs "$BACKUP_LIST" || \
      echo "   ⚠️ 备用域名写入失败（可在后台「站点设置 → App 备用域名」手动填：$BACKUP_LIST）"
  fi

  systemctl restart daxigua-server

  # 防火墙（只留必要端口）：8189 是 WebRTC 音视频媒体（ICE）
  if command -v ufw >/dev/null; then
    ufw allow 22/tcp; ufw allow 80/tcp; ufw allow 443/tcp; ufw allow 1935/tcp
    ufw allow 8189/udp; ufw allow 8189/tcp
    ufw --force enable
    echo "   防火墙已启用：22/80/443/1935 + WebRTC 媒体 8189（3000/8888/8889/19997 不对公网开放）"
  fi
  echo "   ✅ HTTPS 就绪：$(for d in $DOMAINS; do printf 'https://%s ' "$d"; done)（证书自动续期）"
  if [ -n "$NAV_DOMAINS" ]; then
    echo "   ✅ 域名导航页：https://${NAV_DOMAINS%% *}（备用 / 收藏域名在后台「站点与 OAuth 登录」维护）"
  fi
else
  echo "   跳过域名/HTTPS（之后可加：bash deploy.sh --domain 你的域名 --email 邮箱）"
fi

echo "── 6.6 App 自动同步（每 6 小时检测源码变化并重建 APK）──"
# 逻辑：native-android/ 源码哈希变化 → 用站点地址构建原生 APK（mobile/scripts/build-apk.sh 的 native 分支，
#       JDK17 / Android SDK 首次下载到 .toolchain，约 3GB；正式签名读取 signing/）→ APK 发布到 /app 下载页。
APP_SYNC_INTERVAL="${APP_SYNC_INTERVAL_HOURS:-6}"
CRON_LINE="0 */${APP_SYNC_INTERVAL} * * * cd ${PROJECT_DIR} && bash apps/server/scripts/app-autosync.sh >> logs/app-autosync.log 2>&1"
mkdir -p logs
# 后台上传的视频（VOD_DIR=./videos，见 .env）：先建好目录，免得服务第一次收到上传时才发现磁盘挂载不对
mkdir -p videos
( crontab -l 2>/dev/null | grep -v "app-autosync.sh" ; echo "$CRON_LINE" ) | crontab - 2>/dev/null && \
  echo "   已注册计划任务（每 ${APP_SYNC_INTERVAL} 小时）" || \
  echo "   ⚠️ crontab 注册失败（可手动：$CRON_LINE）"
# 立即跑一轮（首次会下载约 3GB 编译环境 + 构建，约 10~20 分钟；服务器需 4GB+ 内存）。
# 想跳过：APP_AUTOSYNC_NOW=0 bash deploy.sh ...
if [ "${APP_AUTOSYNC_NOW:-1}" = "1" ]; then
  bash "$PROJECT_DIR/apps/server/scripts/app-autosync.sh" 2>&1 | tail -4 || \
    echo "   ⚠️ 首轮 App 同步未完成（日志 logs/app-autosync.log；下轮 cron 自动重试）"
fi

echo "── 7/7 验收 ─────────────────────────────────"
sleep 5
curl -s "http://127.0.0.1:3000/api/health" | head -c 120 || echo "health 未就绪（等服务 30s 后重试）"
echo ""
systemctl --no-pager status daxigua-server daxigua-worker mediamtx suancaihu-sync 2>/dev/null | grep -E "service|●|Active" | head -8

SITE_URL="http://$(hostname -I | awk '{print $1}'):3000"
if [ -n "${PRIMARY_DOMAIN:-}" ]; then SITE_URL="https://${PRIMARY_DOMAIN}"; fi
cat <<EOF

✅ 部署完成
  平台：   ${SITE_URL}   （浏览器打开 → 创建管理员）
  日志：   journalctl -u daxigua-server -f
           journalctl -u daxigua-worker -f
           journalctl -u suancaihu-sync -f
  App：    每 ${APP_SYNC_INTERVAL} 小时检测 native-android/ 源码变化并重建 APK → ${SITE_URL}/app
           手动构建：bash apps/server/scripts/app-autosync.sh
           正式签名：首次自动生成到 ${PROJECT_DIR}/signing/，请备份；也可自带签名
EOF
