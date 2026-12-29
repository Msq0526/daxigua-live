#!/usr/bin/env bash
# ============================================================
# 大西瓜直播 — Docker 一键部署（= 自动配好 .env，再 docker compose up -d --build）
#
#   bash deploy.sh docker --domain live.example.com,backup.example.com --email you@example.com
#   bash deploy.sh docker --domain live.example.com --nav-domain nav.example.com   # 另配一个域名导航页（见 --nav-domain）
#   bash deploy.sh docker                          # 不带域名：纯 HTTP，先跑起来
#   bash deploy.sh docker --domain a.com --data-dir /data/daxigua   # 数据全部放到数据盘（见 --data-dir）
#
# 自动完成：
#   1. 检查 Docker 与 compose
#   2. 生成 .env（已存在则不覆盖密钥；只更新本次传入的域名 / 邮箱）
#   3. docker compose up -d --build（MySQL / Redis / 应用（含流服务器与录播 Worker）/ Caddy）
#      容器启动时自动建库、执行没跑过的迁移、创建同步机器人账号
#   4. 等待服务就绪并做健康检查
#   5. 多域名：把备用域名写进后台「App 备用域名」
#   6. 构建原生 Android APK 发布到 /app 下载页（签名在 signing/；--no-apk 可跳过；源码没变自动跳过；失败不影响平台）
#
# 国内网络：构建时下载系统软件包 / Gradle 依赖失败，会自动改用国内镜像重试一次；
# 想固定下来就在 .env 里设 APT_MIRROR（apt 源）/ APK_MIRROR=1（构建 APK 用国内镜像）。
#
# 幂等：重复执行安全。升级 = git pull 之后重新执行本脚本：镜像重建、容器替换，
# 数据都在数据卷里（docker volume ls 里 daxigua-live_*），不会丢。
#
# 可选参数：
#   --data-dir 目录    数据盘：数据库、录像、视频、上传的文件、安装包、封面、同步机器人数据、构建缓存
#                      全部放到这个目录下（以后新生成的也在那里），系统盘上只留镜像本身。
#                      已经部署过的：第一次带上它时，脚本会先停服务，把系统盘上原有的数据复制过去、
#                      核对无误后再用新位置启动；任何一步不对都停在原地，原数据不动。
#   --nav-domain 域名  域名导航页：用这个域名打开首页时，先显示「首用 / 备用 / 收藏域名」导航页
#                      （60 秒无操作自动进首用域名），其余域名照常直接进业务；备用 / 收藏域名在后台维护
#   --jump-admin-domain 域名  短链跳转（跳跳猫）后台域名，如 jump.example.com（单独解析到本机，Caddy 自动签证书）
#   --jump-domains 根域名列表  短链跳转业务根域名（入口/中转/出口，英文逗号分隔），Caddy 把 *.根域名 的 HTTP 源站
#                              请求转给跳跳猫；访客侧 HTTPS 由 CDN 终止
#   --with-sync      同时启用聚合站同步机器人（COMPOSE_PROFILES 加 sync）
#   --no-apk         这次不构建 APK
#   --tls-internal   用本地自签证书代替 Let's Encrypt（内网 / 联调）
# ============================================================
set -euo pipefail

PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
cd "$PROJECT_DIR"

DOMAINS=""; NAV_DOMAINS=""; NAV_GIVEN=0; EMAIL=""; WITH_SYNC=0; DO_APK=1; TLS_INTERNAL=""
JUMP_ADMIN_ARG=""; JUMP_ADMIN_GIVEN=0; JUMP_DOMAINS_ARG=""; JUMP_DOMAINS_GIVEN=0
DATA_DIR=""; DATA_DIR_GIVEN=0; DATA_OLD_VOLUMES=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    docker)              shift ;; # 由根目录 deploy.sh 转发进来时带的子命令
    --domain|--domains)  DOMAINS="${2:-}"; shift 2 ;;
    --nav-domain|--nav-domains) NAV_DOMAINS="${2:-}"; NAV_GIVEN=1; shift 2 ;;
    --jump-admin-domain) JUMP_ADMIN_ARG="${2:-}"; JUMP_ADMIN_GIVEN=1; shift 2 ;;
    --jump-domains)      JUMP_DOMAINS_ARG="${2:-}"; JUMP_DOMAINS_GIVEN=1; shift 2 ;;
    --email)             EMAIL="${2:-}"; shift 2 ;;
    --no-https)          DOMAINS="__NONE__"; shift ;;
    --with-sync)         WITH_SYNC=1; shift ;;
    --no-apk)            DO_APK=0; shift ;;
    --tls-internal)      TLS_INTERNAL=1; shift ;;
    --data-dir)          DATA_DIR="${2:-}"; DATA_DIR_GIVEN=1; shift 2 ;;
    -y|--yes)            shift ;;
    -h|--help)           sed -n '2,/^# ====/p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "未知参数：$1（--help 查看用法）" >&2; exit 2 ;;
  esac
done

fail() { echo "❌ $*" >&2; exit 1; }
rand_hex() { # rand_hex 字节数：不依赖 openssl（Docker 主机不一定装了）
  od -An -tx1 -N"$1" /dev/urandom | tr -d ' \n'
}
# .env 里没有这一项时回空串（grep 找不到会返回非零，脚本开着 set -e，不兜住的话升级上来的旧 .env 缺哪一项就无声退出）
env_of() { { grep -E "^$1=" .env 2>/dev/null || true; } | tail -n1 | cut -d= -f2- | tr -d '\r'; }
set_env() { # set_env KEY VALUE：.env 里有这一项就改，没有就追加（值按字面量写入）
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
probe_ip() { # probe_ip [direct]：依次问几个公网 IP 服务，取到合法 IPv4 就返回。direct = 绕开代理环境变量直连
  local direct="${1:-}" ip u
  for u in https://ifconfig.me http://ip.3322.net https://api.ipify.org; do
    if [ -n "$direct" ]; then
      ip="$(curl -4 -s --max-time 5 --noproxy '*' "$u" 2>/dev/null | tr -d '[:space:]' || true)"
    else
      ip="$(curl -4 -s --max-time 5 "$u" 2>/dev/null | tr -d '[:space:]' || true)"
    fi
    case "$ip" in
      '' | *[!0-9.]*) continue ;; # 空 / 出错页 / 不是 IPv4：换下一个源
    esac
    [ "$ip" != "${ip#*.*.*.*}" ] || continue # 至少 3 个点
    printf '%s' "$ip"
    return 0
  done
  return 0
}
public_ip() { # 本机公网出口 IPv4（取不到返回空串）：给 WebRTC 媒体端口与站点地址兜底
  # 先绕开代理直连探测：机器上设了 HTTPS_PROXY 一类变量时，走代理问出来的是「代理的出口 IP」，不是本机的——
  # 拿它当 WebRTC 地址，观众根本连不上。直连问不到（只能经代理出网）再按环境变量走一次。
  local ip
  ip="$(probe_ip direct)"
  [ -n "$ip" ] && { printf '%s' "$ip"; return 0; }
  if [ -n "${HTTPS_PROXY:-}${https_proxy:-}${HTTP_PROXY:-}${http_proxy:-}${ALL_PROXY:-}${all_proxy:-}" ]; then
    ip="$(probe_ip)"
    [ -n "$ip" ] && echo "   ⚠️ 本机直连访问不了公网 IP 探测服务，WebRTC 对外地址是经代理探测出来的（可能是代理的 IP）：请核对 .env 的 WEBRTC_PUBLIC_HOST" >&2
  fi
  printf '%s' "$ip"
}
lan_ip() { # 内网 IPv4（Linux）：公网探测不到时兜底，至少局域网内能访问
  if command -v hostname >/dev/null 2>&1 && hostname -I >/dev/null 2>&1; then
    hostname -I | tr ' ' '\n' | grep -m1 -E '^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$' || true
  elif command -v ip >/dev/null 2>&1; then
    ip -4 route get 1.1.1.1 2>/dev/null | awk '/ src / { for (i = 1; i <= NF; i++) if ($i == "src") { print $(i + 1); exit } }' || true
  fi
}

echo "── 1. 检查 Docker ──────────────────────────"
command -v docker >/dev/null 2>&1 || fail "未安装 Docker：https://docs.docker.com/engine/install/"
docker info >/dev/null 2>&1 || fail "Docker 引擎没有运行：先启动 Docker（systemctl start docker / 打开 Docker Desktop）"
# 新版是插件 `docker compose`，老版本是独立命令 `docker-compose`
dc() {
  if docker compose version >/dev/null 2>&1; then docker compose "$@"; else docker-compose "$@"; fi
}
dc version >/dev/null 2>&1 || fail "没有可用的 compose（docker compose / docker-compose）"
echo "   $(dc version | head -1)"
# 数据卷挂在固定的项目名上：换目录重新部署也还是同一份数据。不要用 -p / COMPOSE_PROJECT_NAME 改名，否则会看到一套空库。
export COMPOSE_PROJECT_NAME="${COMPOSE_PROJECT_NAME:-daxigua-live}"

echo "── 2. 配置（.env）──────────────────────────"
PUB_IP="$(public_ip)"
LAN_IP="$(lan_ip)"
# .env 是这一次刚生成的 = 全新安装（数据库密码等密钥都是新的），后面「搬旧数据」那一步据此决定搬不搬
FRESH_ENV=0
if [ ! -f .env ]; then
  FRESH_ENV=1
  # 对外端口：首次生成时取环境变量里的值（没有就用默认），之后以 .env 为准
  RTMP_LINE="# RTMP_PORT=1935"; [ -n "${RTMP_PORT:-}" ] && RTMP_LINE="RTMP_PORT=${RTMP_PORT}"
  WRTC_LINE="# WEBRTC_PORT=8189"; [ -n "${WEBRTC_PORT:-}" ] && WRTC_LINE="WEBRTC_PORT=${WEBRTC_PORT}"
  umask 077
  cat > .env <<EOF
# ============================================================
# 大西瓜直播 —— Docker 部署配置（首次部署自动生成，密钥均为随机值，请勿外传）
# 完整的可选配置项说明见 .env.example；改完执行 bash deploy.sh docker 生效。
# ============================================================

# 启用的可选组件：需要聚合站同步机器人时填 sync（或部署时带 --with-sync）。平时留空。
# （App 安装包构建是按需运行的，不用写在这里）
COMPOSE_PROFILES=

# 对外端口（80 / 443 被占用时改这里，例如 HTTP_PORT=8080）
HTTP_PORT=${HTTP_PORT:-80}
HTTPS_PORT=${HTTPS_PORT:-443}
TZ=${TZ:-Asia/Shanghai}
# RTMP 推流 / WebRTC 媒体端口（宿主机侧；与容器内端口一致，一般不用改）
${RTMP_LINE}
${WRTC_LINE}

# ── 密钥（自动生成）────────────────────────────
MYSQL_PASSWORD=$(rand_hex 16)
JWT_SECRET=$(rand_hex 32)
STREAM_HOOK_KEY=$(rand_hex 24)
SYNC_BOT_PASS=$(rand_hex 12)
SYNC_BOT_USER=sync-bot

# ── 域名与 HTTPS ───────────────────────────────
# 多个域名用英文逗号分隔，第一个是主域名；留空 = 纯 HTTP（http://服务器IP）
DOMAINS=
# 域名导航页：用这个域名的首页先显示「首用 / 备用 / 收藏域名」（留空 = 关闭）。它也要解析到本机。
# 备用 / 收藏域名在后台「站点与 OAuth 登录」里维护。
NAV_DOMAIN=
# 短链跳转（跳跳猫）后台域名：如 jump.example.com（单独解析到本机，Caddy 自动签证书并反代）
JUMP_ADMIN_DOMAIN=
# 短链跳转业务根域名（入口 / 中转 / 出口根域名，英文逗号分隔）：CDN 把 *.根域名 回源到本机 HTTP，Caddy 转给跳跳猫
JUMP_DOMAINS=
# 跳跳猫 SSO 内部共享密钥（自动生成；大西瓜后台只能由超管拿一次性链接进入跳跳猫后台，跳跳猫本地登录禁用）
JUMP_SSO_KEY=$(rand_hex 32)
LETSENCRYPT_EMAIL=
# 1 = 用本地自签证书（内网 / 联调），公网部署保持 0
TLS_INTERNAL=0
# WebRTC 音视频要公布的地址：填服务器公网 IP 或解析到它的域名
WEBRTC_PUBLIC_HOST=${PUB_IP}
# 以下三项部署脚本会按域名自动填写
APP_BASE_URL=
WEBRTC_BASE_URL=
COOKIE_SECURE=false
NODE_ENV=production

# ── 可选 ───────────────────────────────────────
# 构建镜像时的 apt 源（留空 = 官方源）。构建时报下载软件包失败（502 / 超时）时换成国内源，例如：
# APT_MIRROR=mirrors.tuna.tsinghua.edu.cn
APT_MIRROR=
# 构建跳跳猫（Rust）镜像时的 cargo 源（留空 = 官方 crates.io；拉依赖失败时部署脚本会自动用 rsproxy 重试一次）
# CARGO_MIRROR=rsproxy
# 构建 App 安装包（APK）时全程走国内镜像（Gradle 发行包 / Maven 依赖 / npm）。留空 = 官方源；
# 部署脚本遇到「下载 Gradle / 依赖失败」会自动用镜像重试一次，重试成功的话建议在这里写上 1
# APK_MIRROR=1

# ── 数据盘（可选，由 deploy.sh docker --data-dir 写入；不用手改）──
# 服务器有单独的数据盘时：bash deploy.sh docker --data-dir /数据盘/某个目录
# 之后数据库 / 录像 / 视频 / 上传 / 安装包 / 封面 / 同步机器人数据 / 构建缓存都在那个目录下。
# 下面 VOL_xxx 留空 = 用 Docker 数据卷（默认）。
DATA_DIR=
VOL_MYSQL=
VOL_REDIS=
VOL_UPLOADS=
VOL_RECORDINGS=
VOL_VIDEOS=
VOL_DOWNLOADS=
VOL_CADDY_DATA=
VOL_CADDY_CONFIG=
VOL_SYNC=
VOL_GRADLE=
VOL_JUMP=

# ── 可选 ───────────────────────────────────────
# 同步机器人配置
SYNC_INTERVAL_MINUTES=30
# 聚合站登录 cookie（可选）。登录页的人机验证机器人不会自己去过；服务器上过不了时，用自己电脑的浏览器
# 登录聚合站一次，从开发者工具（F12 → 网络 → 任意一个 /api/… 请求 → 请求标头里 Cookie 冒号后面的整行内容，
# 起作用的只有 live_auth=…）复制，填在这里（用单引号包起来）。填了就不在容器里起浏览器，直接带 cookie 调接口。
# 这个 cookie 约 24 小时过期：日志提示「不认这个 cookie」后重新登录、重新复制一次。
# SUANCAIHU_COOKIE=''
# 容器里访问不了外网时再打开（宿主机上的代理地址）：
# HTTPS_PROXY=http://192.168.1.10:7897

# ── 注册邮箱验证（可选） ───────────────────────
# 默认注册必须先收邮箱验证码，要先配好发信邮箱（QQ / 163 邮箱 + 授权码）普通用户才能注册：
#   SMTP_HOST=smtp.qq.com
#   SMTP_PORT=465
#   SMTP_USER=你的QQ邮箱
#   SMTP_PASS=16位授权码
#   SMTP_FROM=你的QQ邮箱
# 不想用邮箱验证就关掉它：注册只要用户名和密码，网页和 App 的注册界面会自动去掉验证码栏
# EMAIL_VERIFY_REQUIRED=false

# ── 本地支付接口（易支付回调，可选）────────────────
# 四项都填好后，应用容器会自动启动 services/pay-local-api，后台「支付网关」里会出现
# 「易支付（本地接口）」；上游回调地址为 https://主域名/api/pay/notify（只公开这一个路径）。
# LOCALPAY_MID=上游商户号
# LOCALPAY_SECRET=上游商户密钥（同时用于回调验签，必须与上游一致）
# LOCALPAY_CHANNEL_CODE=通道编码
# LOCALPAY_API_KEY=本机接口访问密钥（随机长字符串，建议 openssl rand -hex 24）
# LOCALPAY_NOTIFY_URL=https://live.example.com/api/pay/notify
EOF
  echo "   已生成 .env（随机密钥）"
else
  echo "   已有 .env：密钥保持不变"
  # .env 会原样带进容器：它原本是给本地开发 / 裸机用的话，里面可能有不该上线的开关
  DEV_HINT=""
  for k in EMAIL_VERIFY_DEV_BYPASS PAYMENT_MOCK_ENABLED; do
    case "$(env_of "$k")" in
      true | TRUE | 1 | yes) DEV_HINT="${DEV_HINT}      $k=$(env_of "$k")   ← 仅本地开发用，对外部署请删掉"$'\n' ;;
    esac
  done
  if [ -n "$DEV_HINT" ]; then
    echo "   ⚠️ .env 里有本地开发用的开关，会原样带进容器，请确认是有意保留的："
    printf '%s' "$DEV_HINT"
  fi
fi

if [ "$DOMAINS" = "__NONE__" ]; then DOMAINS=""; fi
if [ -n "$DOMAINS" ]; then
  # 去掉协议 / 路径，规范成「英文逗号分隔」
  DOMAINS="$(printf '%s' "$DOMAINS" | tr ',，' '  ' | tr -d '\r\n' | xargs | tr ' ' ',')"
fi
# 导航域名：只有本次传了 --nav-domain 才改 .env；之后不带这个参数重新部署，沿用原值（--nav-domain "" 清掉）
if [ "$NAV_GIVEN" = "1" ]; then
  NAV_DOMAINS="$(printf '%s' "$NAV_DOMAINS" | tr ',，' '  ' | tr -d '\r\n' | xargs | tr ' ' ',')"
else
  NAV_DOMAINS="$(env_of NAV_DOMAIN)"
fi
# 导航域名的校验放在写入 .env 之前：配错了不留半截配置（主域名 = 本次传的，没传就是 .env 里的第一个）
if [ -n "$NAV_DOMAINS" ]; then
  NAV_PRIMARY="${DOMAINS:-$(env_of DOMAINS)}"; NAV_PRIMARY="$(host_of "${NAV_PRIMARY%%,*}")"
  [ -n "$NAV_PRIMARY" ] || fail "配置了导航域名（${NAV_DOMAINS}），但没有业务域名：请同时用 --domain 指定业务域名"
  if is_nav_host "$NAV_PRIMARY"; then
    fail "导航域名不能是主域名（${NAV_PRIMARY}）：主域名要直接进业务，请换一个二级域名做导航域名"
  fi
fi
if [ -n "$DOMAINS" ]; then
  set_env DOMAINS "$DOMAINS"
  if [ -n "$EMAIL" ]; then set_env LETSENCRYPT_EMAIL "$EMAIL"; fi
fi
if [ -n "$TLS_INTERNAL" ]; then set_env TLS_INTERNAL 1; fi
if [ "$NAV_GIVEN" = "1" ]; then set_env NAV_DOMAIN "$NAV_DOMAINS"; fi
DOMAINS="$(env_of DOMAINS)"
PRIMARY=""; [ -n "$DOMAINS" ] && PRIMARY="${DOMAINS%%,*}"

# ── 短链跳转（跳跳猫）域名配置 ──────────────────
# 后台域名：只有本次传了 --jump-admin-domain 才改 .env；不带参数沿用原值
if [ "$JUMP_ADMIN_GIVEN" = "1" ]; then
  JUMP_ADMIN_HOST="$(host_of "${JUMP_ADMIN_ARG%%,*}")"
else
  JUMP_ADMIN_HOST="$(host_of "$(env_of JUMP_ADMIN_DOMAIN)")"
fi
if [ -n "$JUMP_ADMIN_HOST" ]; then
  case "$JUMP_ADMIN_HOST" in
    *.*) ;;
    *) fail "短链跳转后台域名格式不对：${JUMP_ADMIN_HOST}（示例：jump.example.com）" ;;
  esac
  for d in $(printf '%s,%s' "$DOMAINS" "$NAV_DOMAINS" | tr ',，' '   '); do
    [ "$(host_of "$d")" = "$JUMP_ADMIN_HOST" ] && fail "短链跳转后台域名不能和业务域名 / 导航域名相同：${JUMP_ADMIN_HOST}"
  done
fi
# 业务根域名列表：规范成小写、去协议/路径/通配前缀、去重
if [ "$JUMP_DOMAINS_GIVEN" = "1" ]; then
  JUMP_DOMAINS_RAW="$JUMP_DOMAINS_ARG"
else
  JUMP_DOMAINS_RAW="$(env_of JUMP_DOMAINS)"
fi
JUMP_ROOTS=""
for raw in $(printf '%s' "$JUMP_DOMAINS_RAW" | tr ',，' '   ' | tr -d '\r'); do
  r="$(host_of "$raw")"
  r="${r#\*.}"
  [ -n "$r" ] || continue
  case "$r" in
    *.*) ;;
    *) fail "JUMP_DOMAINS 里的根域名无效：${raw}（示例：a.com,b.com）" ;;
  esac
  if [ -n "$JUMP_ADMIN_HOST" ]; then
    case ".$JUMP_ADMIN_HOST." in
      *".${r}."*) fail "短链跳转后台域名（${JUMP_ADMIN_HOST}）不能落在跳转业务根域名（${r}）的通配范围内：后台需要单独域名" ;;
    esac
  fi
  case ",$JUMP_ROOTS," in *",$r,"*) continue ;; esac
  JUMP_ROOTS="${JUMP_ROOTS:+$JUMP_ROOTS,}$r"
done
set_env JUMP_ADMIN_DOMAIN "$JUMP_ADMIN_HOST"
set_env JUMP_DOMAINS "$JUMP_ROOTS"
# 跳跳猫生成的短链协议 / 后台 Cookie Secure 默认跟随大西瓜是否配了 HTTPS；已在 .env 里手填的不覆盖
if [ -z "$(env_of JUMP_PUBLIC_SCHEME)" ]; then
  if [ -n "$PRIMARY" ]; then set_env JUMP_PUBLIC_SCHEME "https"; else set_env JUMP_PUBLIC_SCHEME "http"; fi
fi
if [ -z "$(env_of JUMP_COOKIE_SECURE)" ]; then
  if [ -n "$PRIMARY" ]; then set_env JUMP_COOKIE_SECURE "1"; else set_env JUMP_COOKIE_SECURE "0"; fi
fi
# 跳跳猫 SSO 内部共享密钥：老 .env 没有就自动生成（已有不覆盖）
if [ -z "$(env_of JUMP_SSO_KEY)" ]; then set_env JUMP_SSO_KEY "$(rand_hex 32)"; fi
HTTP_PORT="$(env_of HTTP_PORT)"; HTTP_PORT="${HTTP_PORT:-80}"
HTTPS_PORT="$(env_of HTTPS_PORT)"; HTTPS_PORT="${HTTPS_PORT:-443}"
# 非标准端口要写进站点地址（App 下载地址、TVBox 订阅地址、WebRTC 信令都按它拼）
HTTPS_SUFFIX=""; [ "$HTTPS_PORT" != "443" ] && HTTPS_SUFFIX=":${HTTPS_PORT}"

if [ -n "$PRIMARY" ]; then
  # HTTPS：站点地址 / WebRTC 信令走域名（经 Caddy 同域反代）；会话 Cookie 标 Secure
  set_env APP_BASE_URL "https://${PRIMARY}${HTTPS_SUFFIX}"
  set_env WEBRTC_BASE_URL "https://${PRIMARY}${HTTPS_SUFFIX}"
  set_env COOKIE_SECURE true
else
  set_env COOKIE_SECURE false
  if [ -z "$(env_of APP_BASE_URL)" ]; then
    SITE="http://${PUB_IP:-${LAN_IP:-服务器IP}}"; [ "$HTTP_PORT" != "80" ] && SITE="${SITE}:${HTTP_PORT}"
    set_env APP_BASE_URL "$SITE"
  fi
  if [ -z "$(env_of WEBRTC_BASE_URL)" ]; then
    # 纯 HTTP：信令直连 MediaMTX 的 WebRTC 端口（浏览器会把地址里的 localhost 换成当前页面的主机名，端口保留）
    WEBRTC_PORT="$(env_of WEBRTC_PORT)"; WEBRTC_PORT="${WEBRTC_PORT:-8189}"
    set_env WEBRTC_BASE_URL "http://localhost:${WEBRTC_PORT}"
  fi
fi
# WebRTC 音视频（ICE）候选地址：必须是「直连这台服务器」的公网 IP 或解析到它的域名（不能是开了 CDN 代理的域名）。
# 只在还没填过时自动填：优先探测到的公网 IP，其次主域名；之后想改直接编辑 .env。
if [ -z "$(env_of WEBRTC_PUBLIC_HOST)" ]; then
  if [ -n "$PUB_IP" ]; then set_env WEBRTC_PUBLIC_HOST "$PUB_IP"
  elif [ -n "$PRIMARY" ]; then set_env WEBRTC_PUBLIC_HOST "$PRIMARY"
  elif [ -n "$LAN_IP" ]; then set_env WEBRTC_PUBLIC_HOST "$LAN_IP"
  fi
fi
echo "   WebRTC 对外地址：$(env_of WEBRTC_PUBLIC_HOST)（在 .env 的 WEBRTC_PUBLIC_HOST 可改）"
case "$(env_of WEBRTC_PUBLIC_HOST)" in
  10.* | 192.168.* | 172.1[6-9].* | 172.2[0-9].* | 172.3[0-1].*)
    echo "   ⚠️ 探测到的是内网地址：WebRTC 低延迟播放只能在局域网内用。"
    echo "      对外服务请把 .env 的 WEBRTC_PUBLIC_HOST 改成服务器公网 IP（或解析到它的域名）后重新执行本脚本。" ;;
  "")
    echo "   ⚠️ 没探测到公网 IP，WebRTC 低延迟播放会连不上（自动回落 HLS）。"
    echo "      请把 .env 的 WEBRTC_PUBLIC_HOST 改成服务器公网 IP 后重新执行本脚本。" ;;
  *)
    # 这一项是自动探测出来的「公网出口 IP」。机器走代理 / VPN 出网时它不是本机的地址，拿它当 WebRTC 候选观众连不上
    echo "   （这是探测到的公网出口 IP。如果这台机器经代理 / VPN 出网，请把它改成服务器本身的公网 IP 或解析到它的域名）" ;;
esac
PROFILES="$(env_of COMPOSE_PROFILES)"
if [ "$WITH_SYNC" = "1" ]; then
  case ",$PROFILES," in *,sync,*) ;; *) PROFILES="${PROFILES:+$PROFILES,}sync" ;; esac
fi
set_env COMPOSE_PROFILES "$PROFILES"
echo "   域名：${DOMAINS:-（未配置，纯 HTTP）}   导航页：${NAV_DOMAINS:-无}   可选组件：${PROFILES:-无}"

echo "── 2b. 数据放哪 ────────────────────────────"
if [ "$DATA_DIR_GIVEN" = "1" ]; then
  case "$DATA_DIR" in
    /*) ;;
    *) fail "--data-dir 要填绝对路径（以 / 开头），例如  --data-dir /data/daxigua" ;;
  esac
  while [ "${DATA_DIR%/}" != "$DATA_DIR" ] && [ "$DATA_DIR" != "/" ]; do DATA_DIR="${DATA_DIR%/}"; done
  [ "$DATA_DIR" != "/" ] || fail "--data-dir 不能直接用根目录，换一个专门放数据的目录"
  case "$DATA_DIR" in
    *[!a-zA-Z0-9_./-]*) fail "--data-dir 的路径里只能有字母、数字和 / _ . -（不能有空格和特殊字符）：$DATA_DIR" ;;
  esac
  mkdir -p "$DATA_DIR" 2>/dev/null || fail "建不了目录 $DATA_DIR（权限不够：用 sudo 执行，或者换一个你有写权限的目录）"
  set_env DATA_DIR "$DATA_DIR"
  echo "   数据盘：$DATA_DIR"
else
  DATA_DIR="$(env_of DATA_DIR)"
  # 旧版本的 .env 里没有这一项：补上空的一行，和首次生成的 .env 保持一致
  set_env DATA_DIR "$DATA_DIR"
  [ -z "$DATA_DIR" ] || echo "   数据盘：$DATA_DIR（沿用 .env 里的设置）"
fi
if [ -n "$DATA_DIR" ] && [ ! -d "$DATA_DIR" ]; then
  fail ".env 里的数据盘目录 $DATA_DIR 不存在：磁盘没挂上？挂好再执行；或者把 .env 里的 DATA_DIR 清空，改回用数据卷"
fi

# 每一项数据：数据卷名  数据盘上的子目录  .env 里的变量名（一行一项）。
# VOL_xxx 留空 = 用 Docker 数据卷；填了路径 = 直接放在数据盘的目录里（docker-compose.yml 按 VOL_xxx 挂载）
DATA_ITEMS="mysql_data mysql VOL_MYSQL
redis_data redis VOL_REDIS
uploads uploads VOL_UPLOADS
recordings recordings VOL_RECORDINGS
videos videos VOL_VIDEOS
downloads downloads VOL_DOWNLOADS
caddy_data caddy/data VOL_CADDY_DATA
caddy_config caddy/config VOL_CADDY_CONFIG
sync_data sync VOL_SYNC
gradle_cache gradle VOL_GRADLE
jump_data jump VOL_JUMP
payapi_data payapi VOL_PAYAPI_DATA"

while read -r vol sub var; do
  [ -n "$vol" ] || continue
  if [ -n "$DATA_DIR" ]; then
    mkdir -p "$DATA_DIR/$sub" 2>/dev/null || fail "建不了目录 $DATA_DIR/$sub"
    set_env "$var" "$DATA_DIR/$sub"
  else
    set_env "$var" ""
  fi
done <<DATA_ITEMS_EOF
$DATA_ITEMS
DATA_ITEMS_EOF

if [ -n "$DATA_DIR" ]; then
  # 应用 / 同步机器人容器里用的是 uid 1000（node）：它们要写的目录得归它。
  # 数据库 / Redis 的容器启动时会自己改属主，证书那个容器本来就用 root，都不用管
  chown_failed=0
  for sub in uploads recordings videos downloads sync payapi; do
    chown -R 1000:1000 "$DATA_DIR/$sub" 2>/dev/null || chown_failed=1
  done
  if [ "$chown_failed" = "1" ]; then
    echo "   ⚠️ 改不了这些目录的属主（当前不是 root）：应用可能写不进去。执行一次  sudo chown -R 1000:1000 $DATA_DIR  再重新部署"
  fi
else
  echo "   数据位置：Docker 数据卷（默认）。服务器有数据盘的话用  --data-dir /数据盘/某个目录"
fi

# ── 把系统盘上原有的数据搬到数据盘（只在第一次带 --data-dir 时需要）──
# 条件：数据卷里有东西，并且数据盘上对应的目录还是空的。
# 只复制、不删除：原数据卷留着，等确认新位置一切正常后再手动删（脚本最后会给出命令）。
migrate_to_data_dir() {
  local project vol sub var src dst helper to_move="" moved=0 item touched="" copy_out copy_rc=0 copy_ok=0
  project="${COMPOSE_PROJECT_NAME:-daxigua-live}"
  helper="daxigua-live-app:local"
  docker image inspect "$helper" >/dev/null 2>&1 || helper="alpine"
  local copy_script="$PROJECT_DIR/apps/server/scripts/data-copy-check.sh"
  while read -r vol sub var; do
    [ -n "$vol" ] || continue
    src="${project}_${vol}"; dst="$DATA_DIR/$sub"
    docker volume inspect "$src" >/dev/null 2>&1 || continue # 没有这个数据卷（没用过的组件）
    [ -z "$(ls -A "$dst" 2>/dev/null)" ] || continue          # 数据盘上已经有东西了：不覆盖
    # 数据卷是空的就没什么可搬
    if [ -z "$(docker run --rm -v "$src":/from:ro --entrypoint sh "$helper" -c 'ls -A /from 2>/dev/null | head -n 1' 2>/dev/null)" ]; then
      continue
    fi
    to_move="${to_move:+$to_move }$src|$dst"
  done <<DATA_ITEMS_EOF
$DATA_ITEMS
DATA_ITEMS_EOF
  if [ -z "$to_move" ]; then
    echo "   系统盘上没有要搬的数据（全新部署，或者之前已经搬过了）"
    return 0
  fi
  if [ "$FRESH_ENV" = "1" ]; then
    # 全新安装的 .env 是刚生成的：旧数据卷里的数据库用的是上一套密码，搬过来站点起不来，所以不搬
    OLD_VOLS=""
    for item in $to_move; do OLD_VOLS="$OLD_VOLS ${item%%|*}"; done
    echo "   系统盘上有上一次安装留下的数据卷（${OLD_VOLS# }）。这次是全新安装（.env 是刚生成的，密码都是新的），不搬它们。"
    echo "   确认不要旧数据了，删掉腾出系统盘：  docker volume rm${OLD_VOLS}"
    return 0
  fi
  echo "   系统盘上有原来的数据：先停服务 → 搬过去 → 核对 → 再启动（这期间站点打不开）…"
  dc down >/dev/null 2>&1 || dc down
  for item in $to_move; do
    src="${item%%|*}"; dst="${item##*|}"
    # 这些目录搬之前都是空的：万一后面出错，把搬了一半的内容清掉、.env 改回去，下次再来还是干净的开始
    touched="${touched:+$touched }$dst"
    echo "   搬 $src → $dst"
    # 搬运脚本从标准输入交给一次性容器，不挂载文件：挂单个文件时只要路径对不上，Docker 会悄悄塞一个空目录进来，
    # sh 读到空内容照样「成功退出」，看着像搬完了、其实一个文件都没搬。所以只认脚本最后打出来的那一行 COPY-OK。
    copy_out="$(docker run --rm -i --user 0 \
        -v "$src":/from:ro -v "$dst":/to \
        --entrypoint sh "$helper" -s < "$copy_script" 2>&1)" && copy_rc=0 || copy_rc=$?
    # 成功标记只在搬运脚本真的跑到最后一行时才会打出来
    printf '%s\n' "$copy_out" | grep '^COPY-OK ' >/dev/null && copy_ok=1 || copy_ok=0
    if [ "$copy_rc" -ne 0 ] || [ "$copy_ok" -ne 1 ]; then
      # 搬运脚本的输出原样转出来（没有输出时 grep 会返回非零，后面还接着 set -e，所以兜一下）
      printf '%s\n' "$copy_out" | grep -v '^$' | sed 's/^/   /' >&2 || true
      echo "" >&2
      if [ "$copy_ok" -eq 1 ]; then
        echo "❌ 搬 $src：数据已经复制过去并核对一致，但搬运命令没有正常结束（退出码 $copy_rc）。" >&2
      elif [ -z "$(printf '%s\n' "$copy_out" | grep -v '^$')" ]; then
        echo "❌ 搬 $src：搬运脚本没有任何输出（没看到成功标记 COPY-OK），按失败处理。" >&2
      else
        echo "❌ 搬 $src 失败，或者搬过去以后核对不上（文件个数 / 总大小不一致）。" >&2
      fi
      echo "   系统盘上的原数据一点没动：这次搬过来的半成品已经清掉，.env 也改回用数据卷了。" >&2
      echo "   （先看看数据盘剩多少空间：df -h $DATA_DIR；解决后重新带 --data-dir 执行）" >&2
      echo "   服务现在是停着的：重新执行部署脚本就会启动（不带 --data-dir 就还用原来的数据卷）。" >&2
      # 清半成品 / 改 .env 每一步都不能因为出错半途停下：停下了 .env 就停在「指向数据盘」的状态
      for d in $touched; do rm -rf "${d:?}" 2>/dev/null || true; mkdir -p "$d" 2>/dev/null || true; done
      set_env DATA_DIR ""
      while read -r vol sub var; do [ -n "$vol" ] && set_env "$var" ""; done <<DATA_ITEMS_EOF
$DATA_ITEMS
DATA_ITEMS_EOF
      exit 1
    fi
    moved=$((moved + 1))
  done
  echo "   已搬 $moved 项，核对一致。"
  DATA_OLD_VOLUMES="$to_move"
}
if [ -n "$DATA_DIR" ]; then migrate_to_data_dir; fi

echo "── 3. 构建镜像并启动 ────────────────────────"
echo "   首次要构建应用镜像（装依赖 + 编译），约 3~8 分钟…"
# 构建的完整输出留一份：判断失败原因要用到，排障时也能回头看
mkdir -p logs
# 源目录自动同步：这个目录要在（compose 把它只读挂进 app 容器）；旧版本升级上来时还没有它
mkdir -p sources
# 视频库服务器本地导入：这个目录要在（compose 把它只读挂到 /app/import、可写挂到 /app/import-rm）；旧版本升级上来时还没有它
mkdir -p import
# 容器里应用以 node（uid 1000）运行：import/ 至少要被它读取；勾选「导入后删除源文件」时还要能在可写挂载里删除，
# 所以 root 部署时把目录属主交给 1000:1000（文件之后以 root 放进来的只要可读即可，删除看目录写权限）
if [ "$(id -u)" = "0" ]; then
  chown -R 1000:1000 import 2>/dev/null || true
elif [ "$(id -u)" != "1000" ]; then
  echo "   ⚠️ 当前用户 UID 不是 1000：容器可能读不到或删不掉 import/ 里的文件；需要时执行 sudo chown -R 1000:1000 $PROJECT_DIR/import"
fi
BUILD_LOG="$PROJECT_DIR/logs/docker-build.log"
build_and_up() {
  # 拉 / 校验基础镜像时的瞬时网络错误（Docker Hub 令牌接口 EOF、超时）很常见：这种自动重试，最多 3 次；
  # 其它失败（代码编译不过、下载软件包出错等）不重试，直接返回交给下面判断
  local attempt
  for attempt in 1 2 3; do
    if dc up -d --build 2>&1 | tee "$BUILD_LOG"; then return 0; fi
    grep -qiE "failed to fetch anonymous token|failed to do request|unexpected EOF|connection reset by peer|i/o timeout|TLS handshake timeout" "$BUILD_LOG" || return 1
    [ "$attempt" -lt 3 ] || return 1
    echo "   拉取基础镜像时网络中断（第 ${attempt} 次），10 秒后重试…"
    sleep 10
  done
  return 1
}
build_fail_hint() {
  echo "❌ 构建或启动失败（原因见上方日志，完整日志：$BUILD_LOG）。" >&2
  if grep -qE '^APT_MIRROR=.+' .env; then
    echo "   .env 里已配了 apt 换源（$(env_of APT_MIRROR)）：可以换个源再试（例如 mirrors.aliyun.com），或稍后重试。" >&2
  else
    echo "   如果是下载软件包出错（Failed to fetch / 502 / 超时）：在 .env 里加一行换国内 apt 源，再重新执行本脚本：" >&2
    echo "     APT_MIRROR=mirrors.tuna.tsinghua.edu.cn" >&2
  fi
  if grep -qiE "crates\.io|failed to download from|spurious network error|failed to get.*package|Could not resolve host" "$BUILD_LOG"; then
    echo "   如果是跳跳猫镜像拉取 Rust 依赖失败：在 .env 里加一行换 cargo 源，再重新执行本脚本：" >&2
    echo "     CARGO_MIRROR=rsproxy" >&2
  fi
  exit 1
}
if build_and_up; then
  :
elif [ -z "$(env_of APT_MIRROR)" ] && grep -qiE "^E: |^Err:[0-9]|Failed to fetch|502  Bad Gateway" "$BUILD_LOG"; then
  # 最常见的失败：下载系统软件包（国内服务器访问 Debian / Ubuntu 官方源经常 502 / 超时）。没配过换源就自动换国内源再试一次
  echo "   下载软件包失败（访问官方 apt 源不稳定）→ 自动换国内 apt 源重试一次…"
  if (export APT_MIRROR=mirrors.tuna.tsinghua.edu.cn; build_and_up); then
    echo "   构建成功（这次用的是国内 apt 源）。之后想一直用，在 .env 里加一行：  APT_MIRROR=mirrors.tuna.tsinghua.edu.cn"
  else
    build_fail_hint
  fi
elif [ -z "$(env_of CARGO_MIRROR)" ] && grep -qiE "crates\.io|failed to download from|spurious network error|failed to get.*package" "$BUILD_LOG"; then
  # 跳跳猫（Rust）镜像拉 crates.io 失败：自动改用 rsproxy 国内镜像重试一次
  echo "   拉取 Rust 依赖失败（访问官方 crates.io 不稳定）→ 自动换国内 cargo 镜像重试一次…"
  if (export CARGO_MIRROR=rsproxy; build_and_up); then
    echo "   构建成功（这次用的是国内 cargo 镜像）。之后想一直用，在 .env 里加一行：  CARGO_MIRROR=rsproxy"
  else
    build_fail_hint
  fi
else
  build_fail_hint
fi

echo "── 4. 等待服务就绪 ──────────────────────────"
READY=0
for i in $(seq 1 90); do
  if dc exec -T app node -e "fetch('http://127.0.0.1:3000/api/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))" >/dev/null 2>&1; then
    READY=1; break
  fi
  sleep 3
done
[ "$READY" = "1" ] || { dc ps -a; dc logs --tail 60 app; fail "平台 4 分半内没有就绪（看上方日志；修好后重新执行本脚本）"; }
echo "   平台已就绪"

# 多域名：把其余域名写进后台「App 备用域名」——已安装的 App 下次启动会自动拿到并切换
if [ -n "$DOMAINS" ] && [ "$(printf '%s' "$DOMAINS" | tr ',' '\n' | grep -c .)" -gt 1 ]; then
  BACKUP_LIST=""
  FIRST=1
  IFS=',' read -ra DL <<< "$DOMAINS"
  for d in "${DL[@]}"; do
    if [ "$FIRST" = "1" ]; then FIRST=0; continue; fi
    # 导航域名不进 App 的备用地址（App 切过去只会看到导航页）
    if is_nav_host "$d"; then continue; fi
    BACKUP_LIST="${BACKUP_LIST},https://$d${HTTPS_SUFFIX}"
  done
  if [ -n "$BACKUP_LIST" ]; then
    dc exec -T app node apps/server/scripts/set-backup-domains.mjs "${BACKUP_LIST#,}" \
      || echo "   ⚠️ 备用域名写入失败（可在后台「站点设置 → App 备用域名」手动填：${BACKUP_LIST#,}）"
  fi
fi

echo "── 5. App 安装包（APK）──────────────────────"
if [ "$DO_APK" = "1" ] && [ ! -f "$PROJECT_DIR/signing/keystore.properties" ]; then
  echo "   未检测到已有正式签名；首次构建会在 signing/ 自动生成并持续复用，无需手工上传。"
fi
if [ "$DO_APK" = "1" ]; then
  echo "   首次要构建原生 APK 构建镜像并下载 Gradle 依赖，约 10~40 分钟；App 源码没变则几秒内跳过。"
  echo "   （不想现在构建：按 Ctrl+C 中断后执行  bash deploy.sh docker --no-apk）"
  # ── 版本号：App 源码变化时先递增（宿主机执行，native-android/version.properties 才会真正落盘）──
  # 容器里的 native-android/ 是构建时 COPY 进镜像的副本，在容器里改版本号不会持久化。
  # 不递增 → 同名文件覆盖，已安装的 App 检查更新时看不到新版本、CDN 可能继续给旧包。
  # 用 md5 记上次的原生 App 源码快照（与 app-autosync.sh 同一套输入口径）；首次运行只记录、不递增。
  mkdir -p logs/app-sync-state
  APP_HASH_FILE="logs/app-sync-state/docker-native"
  app_source_hash() {
    { for __p in \
        native-android/app/src \
        native-android/app/libs \
        native-android/app/build.gradle.kts \
        native-android/app/proguard-rules.pro \
        native-android/build.gradle.kts \
        native-android/settings.gradle.kts \
        native-android/gradle.properties \
        native-android/gradle/wrapper/gradle-wrapper.properties \
        native-android/gradlew \
        native-android/gradlew.bat \
        native-android/version.properties; do
        if [ -d "$__p" ]; then find "$__p" -type f -not -path '*/build/*' -not -path '*/.gradle/*' 2>/dev/null | sort
        elif [ -f "$__p" ]; then printf '%s\n' "$__p"; fi
      done | while IFS= read -r __f; do
        printf '%s  ' "$__f"
        cat "$__f"
      done; } | md5sum | cut -d' ' -f1
  }
  bump_app_version() {
    local __ver __new __code __nc
    __ver="$(grep -m1 -E '^versionName=' native-android/version.properties | cut -d= -f2- | tr -d '\r' | tr -d '[:space:]')"
    [ -n "$__ver" ] || return 1
    __new="$(printf '%s' "$__ver" | awk -F. '{ $NF=$NF+1; printf "%s", $1; for (i=2;i<=NF;i++) printf ".%s", $i }')"
    __code="$(grep -m1 -E '^versionCode=' native-android/version.properties | cut -d= -f2- | tr -d '\r' | tr -d '[:space:]')"
    __nc=$(( ${__code:-0} + 1 ))
    sed -i -E "s/^versionName=.*/versionName=${__new}/" native-android/version.properties
    sed -i -E "s/^versionCode=.*/versionCode=${__nc}/" native-android/version.properties
    echo "   递增 App 版本号：${__ver} -> ${__new}（versionCode ${__nc}）"
  }
  # 返回 0 表示 $1 版本号大于 $2；用于识别「仓库里已经手动准备好 2.0.2」的情况，避免再自动跳到 2.0.3。
  version_gt() {
    awk -v a="$1" -v b="$2" 'BEGIN {
      na=split(a,x,"."); nb=split(b,y,"."); n=(na>nb?na:nb);
      for (i=1;i<=n;i++) {
        ai=(i<=na?x[i]+0:0); bi=(i<=nb?y[i]+0:0);
        if (ai>bi) exit 0;
        if (ai<bi) exit 1;
      }
      exit 1;
    }'
  }
  latest_apk_ver() {
    local __v
    __v="$(dc exec -T app sh -c 'ls -1 /app/apps/web/dist/downloads/dxg_v*.apk 2>/dev/null' \
      2>/dev/null | sed -E 's#.*/dxg_v(.*)\.apk#\1#' | sort -V | tail -n 1)"
    [ -n "$__v" ] || __v="$(dc exec -T app node -e 'fetch("http://127.0.0.1:3000/api/system/app-latest").then(r=>r.json()).then(j=>console.log((j&&j.data&&j.data.version)||"")).catch(()=>console.log(""))' \
      2>/dev/null | tr -d '\r' | tail -n 1)"
    printf '%s\n' "$__v"
  }
  APP_HASH_BEFORE="$(app_source_hash)"
  APP_HASH_LAST="$(cat "$APP_HASH_FILE" 2>/dev/null || true)"
  APP_VERSION_BACKUP=""
  if [ -n "$APP_HASH_BEFORE" ] && [ -n "$APP_HASH_LAST" ] && [ "$APP_HASH_BEFORE" != "$APP_HASH_LAST" ]; then
    APP_CUR_VER="$(grep -m1 -E '^versionName=' native-android/version.properties | cut -d= -f2- | tr -d '\r' | tr -d '[:space:]')"
    APP_LAST_VER="$(latest_apk_ver || true)"
    if [ -n "$APP_CUR_VER" ] && [ -n "$APP_LAST_VER" ] && version_gt "$APP_CUR_VER" "$APP_LAST_VER"; then
      echo "   仓库版本 ${APP_CUR_VER} 已高于线上 ${APP_LAST_VER}，按手动版本构建（不递增）"
    else
      APP_VERSION_BACKUP="$(cat native-android/version.properties 2>/dev/null || true)"
      bump_app_version || echo "   ⚠️ 版本号递增失败（继续按当前 version.properties 构建）"
    fi
    APP_HASH_BEFORE="$(app_source_hash)"
  fi
  # apk-build 属于 profile apk：平时不随 up 启动，只在需要出包时显式运行。
  # APK 出问题不该拖垮整个部署：这一步的失败只提示、不退出。
  mkdir -p logs
  APK_LOG="$PROJECT_DIR/logs/apk-build.log"
  apk_run() { dc --profile apk run --rm --no-deps apk-build 2>&1 | tee "$APK_LOG"; }
  apk_fail_hint() {
    echo "   ⚠️ APK 构建未完成，/app 下载页暂无安装包（完整日志：$APK_LOG）。之后可手动重新构建："
    echo "        docker compose --profile apk run --rm --no-deps apk-build"
  }
  if ! dc --profile apk build apk-build; then
    echo "   ⚠️ APK 构建镜像没有构建成功（原因见上方日志；平台不受影响）。"
    echo "      下载软件包失败的话：.env 里加一行  APT_MIRROR=mirrors.tuna.tsinghua.edu.cn  再重新执行本脚本。"
  # 下载类失败（国内网络访问 Gradle 官方源不稳定）→ 自动改用国内镜像再试一次
  elif apk_run; then
    echo "   APK 已发布到 /app 下载页"
    APK_PUBLISHED=1
  elif [ "$(env_of APK_MIRROR)" != "1" ] && grep -qiE "Could not (GET|resolve|download|HEAD)|timed out|SSL peer shut down|Connection reset|Unexpected end of file|UnknownHostException|peer not authenticated" "$APK_LOG"; then
    echo "   下载 Gradle / 依赖失败（访问官方源不稳定）→ 自动改用国内镜像重试一次…"
    if APK_MIRROR=1 apk_run; then
      echo "   APK 已发布到 /app 下载页（这次用的是国内镜像）。之后想一直用镜像：在 .env 里加一行  APK_MIRROR=1"
      APK_PUBLISHED=1
    else
      apk_fail_hint
    fi
  else
    apk_fail_hint
  fi
  # 发布后刷新 / 预热 CDN（可选：.env 配了 CDNFLY_ACCOUNT / CDNFLY_PASSWORD 才做，失败不影响部署）
  if [ "${APK_PUBLISHED:-0}" = "1" ] && [ -n "$(env_of CDNFLY_ACCOUNT)" ]; then
    APK_VER="$(grep -m1 -E '^versionName=' native-android/version.properties 2>/dev/null | cut -d= -f2- | tr -d '\r' | tr -d '[:space:]')"
    if [ -n "$APK_VER" ]; then
      echo "   刷新 CDN（/downloads/dxg_v${APK_VER}.apk）…"
      dc exec -T app node apps/server/scripts/cdn-flush.mjs apk "$APK_VER" 2>&1 | tail -4 || \
        echo "   ⚠️ CDN 刷新失败（可在 CDN 面板手动刷新；安装包已发布，不影响使用）"
    fi
  fi
  # 构建成功才记录这次 App 源码快照（失败的下一轮还会重试）
  if [ "${APK_PUBLISHED:-0}" = "1" ] && [ -n "${APP_HASH_BEFORE:-}" ]; then
    printf '%s\n' "$APP_HASH_BEFORE" > "$APP_HASH_FILE"
  elif [ -n "${APP_VERSION_BACKUP:-}" ]; then
    # 构建失败：把版本号改回去，避免下一轮再跳一版（新包还没发出去）
    printf '%s' "$APP_VERSION_BACKUP" > native-android/version.properties
    echo "   ⚠️ APK 未生成，已回退版本号（下轮重试）"
  fi
else
  echo "   跳过（--no-apk）"
fi
# 悬空的旧镜像（升级后留下的 <none>）顺手清掉；构建缓存只在真的编过安装包之后才清——
# 编安装包的缓存有好几个 GB，留在系统盘上白占；不带 --no-apk 的升级不产生它，清了只会让下次重建更慢
docker image prune -f >/dev/null 2>&1 || true
if [ "$DO_APK" = "1" ] && docker builder prune -f >/dev/null 2>&1; then
  echo "   已清理构建缓存（给系统盘腾地方）"
fi

echo "── 6. 完成 ──────────────────────────────────"
# 站点地址以 .env 里生效的为准（探测不到公网 IP 时那里可能是手填的域名 / 内网地址）
SITE_URL="$(env_of APP_BASE_URL)"
if [ -z "$SITE_URL" ]; then
  SITE_URL="http://${PUB_IP:-${LAN_IP:-服务器IP}}"; [ "$HTTP_PORT" != "80" ] && [ -z "$PRIMARY" ] && SITE_URL="${SITE_URL}:${HTTP_PORT}"
fi
[ -n "$PRIMARY" ] && SITE_URL="https://${PRIMARY}${HTTPS_SUFFIX}"
# 注册邮箱验证开着（没配、或配成 true）但没配发信邮箱：普通用户点「发送验证码」会报「邮件服务未配置」，先提醒一句
# （判断放在 case 的匹配值里：.env 里没有这一项时 env_of 的退出码非零，直接赋值给变量会被 set -e 掐断脚本）
REG_HINT=""
case "$(env_of EMAIL_VERIFY_REQUIRED)" in
  "" | true)
    if [ -z "$(env_of SMTP_HOST)" ]; then
      REG_HINT=$'\n  ⚠️ 注册：   注册必须邮箱验证码，但还没配发信邮箱（SMTP），普通用户暂时无法注册。'
      REG_HINT+=$'\n           要用邮箱验证：在 .env 里填 SMTP_HOST / SMTP_USER / SMTP_PASS（QQ、163 邮箱 + 授权码，见 .env.example）；'
      REG_HINT+=$'\n           不用邮箱验证：在 .env 里加一行  EMAIL_VERIFY_REQUIRED=false。改完执行  docker compose up -d'
    fi
    ;;
esac
DATA_LINE=""
if [ -n "$DATA_DIR" ]; then
  DATA_LINE=$'\n  数据盘： '"$DATA_DIR"$'   （数据库 / 录像 / 视频 / 上传的文件 / 安装包 / 封面都在这里）'
  if [ -n "${DATA_OLD_VOLUMES:-}" ]; then
    OLD_VOLS=""
    for item in $DATA_OLD_VOLUMES; do OLD_VOLS="$OLD_VOLS ${item%%|*}"; done
    DATA_LINE+=$'\n  旧数据： 系统盘上原来的数据卷还留着（'"$OLD_VOLS"$' ）'
    DATA_LINE+=$'\n           确认新位置一切正常后，删掉它们腾出系统盘空间：  docker volume rm'"$OLD_VOLS"
  fi
fi
NAV_LINE=""
if [ -n "$NAV_DOMAINS" ]; then
  NAV_LINE=$'\n  导航页： '"https://${NAV_DOMAINS%%,*}${HTTPS_SUFFIX}"$'   （打开先显示域名导航；备用 / 收藏域名在后台「站点与 OAuth 登录」维护）'
fi
JUMP_LINE=""
if [ -n "$(env_of JUMP_ADMIN_DOMAIN)" ]; then
  JUMP_URL_SCHEME="https"; JUMP_URL_SUFFIX="${HTTPS_SUFFIX}"
  [ -n "$PRIMARY" ] || { JUMP_URL_SCHEME="http"; JUMP_URL_SUFFIX=""; }
  JUMP_LINE=$'\n  短链跳转：'"${JUMP_URL_SCHEME}://$(env_of JUMP_ADMIN_DOMAIN)${JUMP_URL_SUFFIX}/admin"$'   （首次启动的后台账号密码：docker compose logs jump）'
  [ -n "$(env_of JUMP_DOMAINS)" ] && JUMP_LINE+=$'\n           业务根域名：'"$(env_of JUMP_DOMAINS)"$'（CDN 回源到本机 HTTP，*.根域名 转给跳跳猫）'
fi
DATA_NOTE="数据在数据卷里，不会丢"
if [ -n "$DATA_DIR" ]; then
  DATA_NOTE="数据在数据盘上，不会丢（地址见上面「数据盘」一行）"
fi
dc ps
cat <<EOF

✅ 部署完成
  平台：   ${SITE_URL}   （浏览器打开 → 创建管理员）${NAV_LINE}${JUMP_LINE}${DATA_LINE}${REG_HINT}
  源目录： ${PROJECT_DIR}/sources   （把源文件放进去，平台自动识别、拉取、探活并定时同步；说明见 sources/README.md）
  导入目录： ${PROJECT_DIR}/import   （把视频文件放进去，后台「视频库 → 从服务器导入」浏览并导入；说明见 import/README.md）
  状态：   docker compose ps
  日志：   docker compose logs -f app
  升级：   git pull && bash deploy.sh docker      （${DATA_NOTE}）
  备份：   见 docs/部署指南.md「Docker 部署 → 备份与恢复」
EOF
