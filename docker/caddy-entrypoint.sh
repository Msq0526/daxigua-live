#!/bin/sh
# HTTPS / 反向代理容器入口：按环境变量生成 Caddyfile 后启动 Caddy。
#
#   DOMAINS=live.example.com,backup.example.com   → HTTPS，一张证书覆盖全部域名，80 自动跳 HTTPS
#   NAV_DOMAIN=nav.example.com                    （可选）域名导航页的域名：一并签证书、一并反代
#   JUMP_ADMIN_DOMAIN=jump.example.com            （可选）短链跳转（跳跳猫）后台域名：单独签证书、反代到 jump 容器
#   JUMP_DOMAINS=a.com,b.com                      （可选）短链跳转业务根域名（入口/中转/出口）：HTTP 源站把 *.根域名反代到 jump
#                                                   （访客侧 HTTPS 由 CDN 终止；/admin、/api/v1、/mcp 在这些域名上屏蔽）
#   HTTPS_PORT=8443                               （可选）443 映射到的对外端口：跳转地址里要带上它
#   LETSENCRYPT_EMAIL=you@example.com             （可选）证书到期提醒 / Let's Encrypt 注册邮箱
#   不配 DOMAINS                                  → 纯 HTTP（:80）
#   TLS_INTERNAL=1                                → 用 Caddy 自签发的本地证书（内网 / 联调；浏览器会提示不受信任）
#
# 转发规则与裸机部署的 nginx 配置一致：
#   /<流路径>/whip、/<流路径>/whep  → MediaMTX 的 WebRTC 信令（它与 app 容器共用网络命名空间，所以是 app:8889）
#   其余（页面 / API / WebSocket / HLS）→ app:3000
#   跳跳猫后台域名 → jump:3000；跳转业务域名（*.根域名）→ jump:3000
# 音视频媒体（ICE）走 UDP/TCP 8189，由 app 容器直接发布，不经这里。
set -e

CADDYFILE="${CADDYFILE:-/etc/caddy/Caddyfile}"
DOMAINS="${DOMAINS:-}"
NAV_DOMAIN="${NAV_DOMAIN:-}"
JUMP_ADMIN_DOMAIN="${JUMP_ADMIN_DOMAIN:-}"
JUMP_DOMAINS="${JUMP_DOMAINS:-}"
EMAIL="${LETSENCRYPT_EMAIL:-}"
HTTPS_PORT="${HTTPS_PORT:-443}"

SITE=":80"
TLS_LINE=""
# 全局选项（Caddyfile 开头的 { … } 块只能有一个：邮箱、关闭自带跳转都写在这一个里）
GLOBAL_OPTS=""
MAIN_SEEN=""
HTTP_JUMP_BLOCK=""
if [ -n "$DOMAINS" ]; then
  SITE=""
  # 逗号 / 中文逗号 / 空格分隔；去掉协议 / 路径 / 端口（容器里固定监听 443，对外端口由 HTTPS_PORT 映射）。
  # 导航域名（NAV_DOMAIN）也在列表里：同一张证书、同一份反代；两个变量里重复列了同一个域名的只算一次
  for raw in $(printf '%s' "${DOMAINS},${NAV_DOMAIN}" | tr ',，' '   '); do
    d="$(printf '%s' "$raw" | sed -e 's#^https\?://##' -e 's#/.*$##' -e 's#:.*$##')"
    [ -n "$d" ] || continue
    case " ${MAIN_SEEN} " in *" $d "*) continue ;; esac
    MAIN_SEEN="${MAIN_SEEN}${MAIN_SEEN:+ }${d}"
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
  # 自己接管 80：业务域名 / 导航域名 / 跳跳猫后台域名 一律 308 跳 HTTPS（HTTPS_PORT 非 443 时带上端口），
  # 其余 Host 的 HTTP 请求都是短链跳转的业务域名（CDN 回源），交给跳跳猫。
  GLOBAL_OPTS="${GLOBAL_OPTS}	auto_https disable_redirects
"
  if [ "$HTTPS_PORT" != "443" ]; then
    echo "[caddy] HTTP → HTTPS 跳转带上对外端口 ${HTTPS_PORT}"
  fi
else
  echo "[caddy] 纯 HTTP（未配置 DOMAINS）"
  if [ -n "$NAV_DOMAIN" ]; then
    echo "[caddy] 配了导航域名（${NAV_DOMAIN}）但没配 DOMAINS：没有 HTTPS，导航页只在用这个域名按 HTTP 访问时生效"
  fi
fi

# ── 短链跳转（跳跳猫）域名 ──────────────────────
normalize_host() {
  printf '%s' "$1" | tr 'A-Z' 'a-z' | sed -e 's#^https\?://##' -e 's#/.*$##' -e 's#:.*$##'
}
JUMP_ADMIN_HOST=""
for raw in $(printf '%s' "$JUMP_ADMIN_DOMAIN" | tr ',，' '   '); do
  h="$(normalize_host "$raw")"
  [ -n "$h" ] || continue
  JUMP_ADMIN_HOST="$h"
  break
done
if [ -n "$JUMP_ADMIN_HOST" ]; then
  case "$JUMP_ADMIN_HOST" in
    *.*) ;;
    *)
      echo "[caddy] JUMP_ADMIN_DOMAIN 配置有误：「${JUMP_ADMIN_DOMAIN}」" >&2
      exit 1
      ;;
  esac
  case " ${MAIN_SEEN} " in
    *" $JUMP_ADMIN_HOST "*)
      echo "[caddy] JUMP_ADMIN_DOMAIN（${JUMP_ADMIN_HOST}）不能和业务域名 / 导航域名相同：跳跳猫后台需要单独的域名" >&2
      exit 1
      ;;
  esac
  echo "[caddy] 短链跳转后台域名：${JUMP_ADMIN_HOST}"
fi

# 业务根域名只取通配子域名（入口前缀.根域名、中转/出口随机子域），走 HTTP 源站：HTTPS 由前面的 CDN 终止。
JUMP_SITES=""
JUMP_SEEN=""
for raw in $(printf '%s' "$JUMP_DOMAINS" | tr ',，' '   '); do
  r="$(normalize_host "$raw" | sed 's#^\*\.##')"
  [ -n "$r" ] || continue
  case "$r" in
    *.*) ;;
    *)
      echo "[caddy] JUMP_DOMAINS 里的根域名无效：「${raw}」（示例：a.com,b.com）" >&2
      exit 1
      ;;
  esac
  case " ${JUMP_SEEN} " in *" $r "*) continue ;; esac
  JUMP_SEEN="${JUMP_SEEN}${JUMP_SEEN:+ }${r}"
  JUMP_SITES="${JUMP_SITES} http://*.${r},"
done
JUMP_SITES="${JUMP_SITES%,}"

# HTTPS 部署时的 80 端口：主业务域名 / 导航域名 / 跳跳猫后台域名跳 HTTPS，其余 Host（短链入口/中转/出口）
# 直接交给跳跳猫——因此在跳跳猫后台新加域名不用改 .env 或重新部署。
if [ -n "$DOMAINS" ]; then
  HTTPS_SUFFIX=""; [ "$HTTPS_PORT" != "443" ] && HTTPS_SUFFIX=":${HTTPS_PORT}"
  MAIN_HOSTS="$(printf '%s %s' "$MAIN_SEEN" "$JUMP_ADMIN_HOST" | xargs)"
  HTTP_JUMP_BLOCK="http:// {
	# 主域名 / 导航域名 / 跳跳猫后台域名：HTTP → HTTPS（带对外的 HTTPS 端口；308 保留请求方法）
	@main_hosts host ${MAIN_HOSTS}
	redir @main_hosts https://{host}${HTTPS_SUFFIX}{uri} 308
"
  HTTP_JUMP_BLOCK="${HTTP_JUMP_BLOCK}
	# 其余 HTTP 请求（短链跳转的入口 / 中转 / 出口域名，通常由 CDN 回源）交给跳跳猫
	@jump_internal path /admin /admin/* /api/v1 /api/v1/* /mcp /mcp/*
	respond @jump_internal 404

	reverse_proxy jump:3000 {
		# 跳跳猫按 TIAOTIAOMAO_TRUSTED_PROXIES 信任本容器写入的 X-Real-IP
		header_up X-Real-IP {remote_host}
	}
}"
  echo "[caddy] 短链跳转业务域名：除主域名 / 导航域名 / 后台域名外的 HTTP 请求全部转给 jump（无需逐个配置）"
elif [ -n "$JUMP_SITES" ]; then
  # 纯 HTTP 部署（没配 DOMAINS）：主站占了 :80，只能按 JUMP_DOMAINS 列出的根域名精确转给跳跳猫
  echo "[caddy] 短链跳转业务域名（HTTP 源站）：${JUMP_SITES}"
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

	# 本地支付接口（pay-local-api，app 容器内 3100）：只公开异步回调路径，
	# 下单 / 查单 / 余额都在 127.0.0.1:3100，并且需要 LOCALPAY_API_KEY，不从这里暴露
	handle /api/pay/notify {
		request_body {
			max_size 64KB
		}
		reverse_proxy app:3100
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

  # 短链跳转后台：单独一个 HTTPS 站点（和业务域名分开，Cookie 也只属于这个域名）
  if [ -n "$JUMP_ADMIN_HOST" ]; then
    if [ -n "$DOMAINS" ]; then
      printf '\nhttps://%s {\n' "$JUMP_ADMIN_HOST"
      if [ -n "$TLS_LINE" ]; then
        printf '%s\n' "$TLS_LINE"
      fi
    else
      printf '\nhttp://%s {\n' "$JUMP_ADMIN_HOST"
    fi
    cat <<'EOF'
	encode zstd gzip

	reverse_proxy jump:3000 {
		header_up X-Real-IP {remote_host}
	}
}
EOF
  fi

  # 纯 HTTP 部署时：按 JUMP_DOMAINS 精确生成短链业务域名站点（HTTPS 部署已由上面的 HTTP_JUMP_BLOCK 兜底）
  if [ -z "$DOMAINS" ] && [ -n "$JUMP_SITES" ]; then
    printf '\n%s {\n' "$JUMP_SITES"
    cat <<'EOF'
	encode zstd gzip

	# 业务域名只跑跳转引擎：管理后台和对外 API 只从跳跳猫后台域名访问
	@jump_internal path /admin /admin/* /api/v1 /api/v1/* /mcp /mcp/*
	respond @jump_internal 404

	reverse_proxy jump:3000 {
		# 跳跳猫按 TIAOTIAOMAO_TRUSTED_PROXIES 信任本容器写入的 X-Real-IP
		header_up X-Real-IP {remote_host}
	}
}
EOF
  fi

  if [ -n "$HTTP_JUMP_BLOCK" ]; then
    printf '\n%s\n' "$HTTP_JUMP_BLOCK"
  fi
} > "$CADDYFILE"

echo "[caddy] 生成的配置："
sed 's/^/    /' "$CADDYFILE"

exec caddy run --config "$CADDYFILE" --adapter caddyfile
