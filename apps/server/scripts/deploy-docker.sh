#!/usr/bin/env bash
# ============================================================
# 大西瓜直播 — Docker 一键部署（= 自动配好 .env，再 docker compose up -d --build）
#
#   bash deploy.sh docker --domain live.example.com,backup.example.com --email you@example.com
#   bash deploy.sh docker --domain live.example.com --nav-domain nav.example.com   # 另配一个域名导航页（见 --nav-domain）
#   bash deploy.sh docker                          # 不带域名：纯 HTTP，先跑起来
#
# 自动完成：
#   1. 检查 Docker 与 compose
#   2. 生成 .env（已存在则不覆盖密钥；只更新本次传入的域名 / 邮箱）
#   3. docker compose up -d --build（MySQL / Redis / 应用（含流服务器与录播 Worker）/ Caddy）
#      容器启动时自动建库、执行没跑过的迁移、创建同步机器人账号
#   4. 等待服务就绪并做健康检查
#   5. 多域名：把备用域名写进后台「App 备用域名」
#   6. 构建 Android APK 发布到 /app 下载页（--no-apk 可跳过；App 源码没变时自动跳过；失败不影响平台）
#
# 国内网络：构建时下载系统软件包 / Gradle 依赖失败，会自动改用国内镜像重试一次；
# 想固定下来就在 .env 里设 APT_MIRROR（apt 源）/ APK_MIRROR=1（构建 APK 用国内镜像）。
#
# 幂等：重复执行安全。升级 = git pull 之后重新执行本脚本：镜像重建、容器替换，
# 数据都在数据卷里（docker volume ls 里 daxigua-live_*），不会丢。
#
# 可选参数：
#   --nav-domain 域名  域名导航页：用这个域名打开首页时，先显示「首用 / 备用 / 收藏域名」导航页
#                      （60 秒无操作自动进首用域名），其余域名照常直接进业务；备用 / 收藏域名在后台维护
#   --with-sync      同时启用聚合站同步机器人（COMPOSE_PROFILES 加 sync）
#   --no-apk         这次不构建 APK
#   --tls-internal   用本地自签证书代替 Let's Encrypt（内网 / 联调）
# ============================================================
set -euo pipefail

PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
cd "$PROJECT_DIR"

DOMAINS=""; NAV_DOMAINS=""; NAV_GIVEN=0; EMAIL=""; WITH_SYNC=0; DO_APK=1; TLS_INTERNAL=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    docker)              shift ;; # 由根目录 deploy.sh 转发进来时带的子命令
    --domain|--domains)  DOMAINS="${2:-}"; shift 2 ;;
    --nav-domain|--nav-domains) NAV_DOMAINS="${2:-}"; NAV_GIVEN=1; shift 2 ;;
    --email)             EMAIL="${2:-}"; shift 2 ;;
    --no-https)          DOMAINS="__NONE__"; shift ;;
    --with-sync)         WITH_SYNC=1; shift ;;
    --no-apk)            DO_APK=0; shift ;;
    --tls-internal)      TLS_INTERNAL=1; shift ;;
    -y|--yes)            shift ;;
    -h|--help)           sed -n '2,/^# ====/p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "未知参数：$1（--help 查看用法）" >&2; exit 2 ;;
  esac
done

fail() { echo "❌ $*" >&2; exit 1; }
rand_hex() { # rand_hex 字节数：不依赖 openssl（Docker 主机不一定装了）
  od -An -tx1 -N"$1" /dev/urandom | tr -d ' \n'
}
env_of() { grep -E "^$1=" .env 2>/dev/null | tail -n1 | cut -d= -f2- | tr -d '\r'; }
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
if [ ! -f .env ]; then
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
# 构建 App 安装包（APK）时全程走国内镜像（Gradle 发行包 / Maven 依赖 / npm）。留空 = 官方源；
# 部署脚本遇到「下载 Gradle / 依赖失败」会自动用镜像重试一次，重试成功的话建议在这里写上 1
# APK_MIRROR=1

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

echo "── 3. 构建镜像并启动 ────────────────────────"
echo "   首次要构建应用镜像（装依赖 + 编译），约 3~8 分钟…"
# 构建的完整输出留一份：判断失败原因要用到，排障时也能回头看
mkdir -p logs
# 源目录自动同步：这个目录要在（compose 把它只读挂进 app 容器）；旧版本升级上来时还没有它
mkdir -p sources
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
  exit 1
}
if build_and_up; then
  :
elif [ -z "$(env_of APT_MIRROR)" ] && grep -qiE "^E: |^Err:[0-9]|Failed to fetch|502  Bad Gateway" "$BUILD_LOG"; then
  # 最常见的失败：下载系统软件包（国内服务器访问 Debian / Ubuntu 官方源经常 502 / 超时）。没配过换源就自动换国内源再试一次
  echo "   下载软件包失败（访问官方 apt 源不稳定）→ 自动换国内 apt 源重试一次…"
  if APT_MIRROR=mirrors.tuna.tsinghua.edu.cn build_and_up; then
    echo "   构建成功（这次用的是国内 apt 源）。之后想一直用，在 .env 里加一行：  APT_MIRROR=mirrors.tuna.tsinghua.edu.cn"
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
if [ "$DO_APK" = "1" ]; then
  echo "   首次要构建 APK 构建镜像并下载 Gradle 依赖，约 10~40 分钟；App 源码没变则几秒内跳过。"
  echo "   （不想现在构建：按 Ctrl+C 中断后执行  bash deploy.sh docker --no-apk）"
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
  elif [ "$(env_of APK_MIRROR)" != "1" ] && grep -qiE "Could not (GET|resolve|download|HEAD)|timed out|SSL peer shut down|Connection reset|Unexpected end of file|UnknownHostException|peer not authenticated" "$APK_LOG"; then
    echo "   下载 Gradle / 依赖失败（访问官方源不稳定）→ 自动改用国内镜像重试一次…"
    if APK_MIRROR=1 apk_run; then
      echo "   APK 已发布到 /app 下载页（这次用的是国内镜像）。之后想一直用镜像：在 .env 里加一行  APK_MIRROR=1"
    else
      apk_fail_hint
    fi
  else
    apk_fail_hint
  fi
else
  echo "   跳过（--no-apk）"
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
NAV_LINE=""
if [ -n "$NAV_DOMAINS" ]; then
  NAV_LINE=$'\n  导航页： '"https://${NAV_DOMAINS%%,*}${HTTPS_SUFFIX}"$'   （打开先显示域名导航；备用 / 收藏域名在后台「站点与 OAuth 登录」维护）'
fi
dc ps
cat <<EOF

✅ 部署完成
  平台：   ${SITE_URL}   （浏览器打开 → 创建管理员）${NAV_LINE}${REG_HINT}
  源目录： ${PROJECT_DIR}/sources   （把源文件放进去，平台自动识别、拉取、探活并定时同步；说明见 sources/README.md）
  状态：   docker compose ps
  日志：   docker compose logs -f app
  升级：   git pull && bash deploy.sh docker      （数据在数据卷里，不会丢）
  备份：   见 docs/部署指南.md「Docker 部署 → 备份与恢复」
EOF
