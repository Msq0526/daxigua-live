#!/bin/sh
# HTTPS / 反向代理容器入口：按环境变量生成 Caddyfile 后启动 Caddy。
#
#   DOMAINS=live.example.com,backup.example.com   → HTTPS，一张证书覆盖全部域名，80 自动跳 HTTPS
#   NAV_DOMAIN=nav.example.com                    （可选）域名导航页的域名：一并签证书、一并反代
#   HTTPS_PORT=8443                               （可选）443 映射到的对外端口：跳转地址里要带上它
#   LETSENCRYPT_EMAIL=you@example.com             （可选）证书到期提醒 / Let's Encrypt 注册邮箱
#   不配 DOMAINS                                  → 纯 HTTP（:80）
#   TLS_INTERNAL=1                                → 用 Caddy 自签发的本地证书（内网 / 联调；浏览器会提示不受信任）
#
# 转发规则与裸机部署的 nginx 配置一致：
#   /<流路径>/whip、/<流路径>/whep  → MediaMTX 的 WebRTC 信令（它与 app 容器共用网络命名空间，所以是 app:8889）
#   其余（页面 / API / WebSocket / HLS）→ app:3000
# 音视频媒体（ICE）走 UDP/TCP 8189，由 app 容器直接发布，不经这里。
set -e

CADDYFILE="${CADDYFILE:-/etc/caddy/Caddyfile}"
DOMAINS="${DOMAINS:-}"
NAV_DOMAIN="${NAV_DOMAIN:-}"
EMAIL="${LETSENCRYPT_EMAIL:-}"
HTTPS_PORT="${HTTPS_PORT:-443}"

SITE=":80"
TLS_LINE=""
# 全局选项（Caddyfile 开头的 { … } 块只能有一个：邮箱、关闭自带跳转都写在这一个里）
GLOBAL_OPTS=""
REDIRECT_BLOCK=""
if [ -n "$DOMAINS" ]; then
  SITE=""
  # 逗号 / 中文逗号 / 空格分隔；去掉协议 / 路径 / 端口（容器里固定监听 443，对外端口由 HTTPS_PORT 映射）。
  # 导航域名（NAV_DOMAIN）也在列表里：同一张证书、同一份反代；两个变量里重复列了同一个域名的只算一次
  SEEN=" "
  for raw in $(printf '%s' "${DOMAINS},${NAV_DOMAIN}" | tr ',，' '   '); do
    d="$(printf '%s' "$raw" | sed -e 's#^https\?://##' -e 's#/.*$##' -e 's#:.*$##')"
    [ -n "$d" ] || continue
    case "$SEEN" in *" $d "*) continue ;; esac
    SEEN="${SEEN}${d} "
    SITE="${SITE} https://${d},"
  done
  SITE="${SITE%,}"
  if [ -z "$SITE" ]; then
    echo "[caddy] DOMAINS 配置有误：「${DOMAINS}」" >&2
    exit 1
  fi
  if [ "${TLS_INTERNAL:-0}" = "1" ]; then
    TLS_LINE="	tls internal"
    echo "[caddy] HTTPS（本地自签证书）：${SITE}"
  else
    echo "[caddy] HTTPS（Let's Encrypt，自动签发与续期）：${SITE}"
  fi
  if [ "$HTTPS_PORT" != "443" ]; then
    # Caddy 自带的「80 → HTTPS」跳转不知道宿主机把 443 映射成了别的端口（会跳到不带端口的 https://域名/，连不上）。
    # 这种情况关掉自带的，自己写一条带上对外端口：按域名访问、按 IP 访问都跳到正确的端口。
    GLOBAL_OPTS="${GLOBAL_OPTS}	auto_https disable_redirects
"
    REDIRECT_BLOCK="http:// {
	# HTTP → HTTPS（带对外的 HTTPS 端口；308 保留请求方法）
	redir https://{host}:${HTTPS_PORT}{uri} 308
}"
    echo "[caddy] HTTP → HTTPS 跳转带上对外端口 ${HTTPS_PORT}"
  fi
else
  echo "[caddy] 纯 HTTP（未配置 DOMAINS）"
  if [ -n "$NAV_DOMAIN" ]; then
    echo "[caddy] 配了导航域名（${NAV_DOMAIN}）但没配 DOMAINS：没有 HTTPS，导航页只在用这个域名按 HTTP 访问时生效"
  fi
fi

{
  if [ -n "$EMAIL" ]; then
    GLOBAL_OPTS="${GLOBAL_OPTS}	email ${EMAIL}
"
  fi
  if [ -n "$GLOBAL_OPTS" ]; then
    printf '{\n%s}\n\n' "$GLOBAL_OPTS"
  fi
  printf '%s {\n' "$SITE"
  if [ -n "$TLS_LINE" ]; then
    printf '%s\n' "$TLS_LINE"
  fi
  cat <<'EOF'
	encode zstd gzip

	# 上传大小上限（收款码 / 客服二维码等小图）
	request_body {
		max_size 30MB
	}

	# WebRTC 信令（WHIP 推流 / WHEP 拉流）同域反代到 MediaMTX
	@webrtc path_regexp webrtc ^/[A-Za-z0-9_.-]+/(whip|whep)(/.*)?$
	handle @webrtc {
		reverse_proxy app:8889
	}

	# 页面 / API / WebSocket（弹幕、礼物） / HLS 全部交给应用（WebSocket 由 Caddy 自动升级）
	handle {
		reverse_proxy app:3000
	}
}
EOF
  if [ -n "$REDIRECT_BLOCK" ]; then
    printf '\n%s\n' "$REDIRECT_BLOCK"
  fi
} > "$CADDYFILE"

echo "[caddy] 生成的配置："
sed 's/^/    /' "$CADDYFILE"

exec caddy run --config "$CADDYFILE" --adapter caddyfile
