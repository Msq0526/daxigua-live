#!/bin/sh
# 聚合站同步机器人容器入口：等平台能访问后，在 Xvfb 虚拟屏幕里启动同步脚本。
# 平台地址由 compose 的 PLATFORM_URL 给出（默认 http://app:3000）。
set -e

if [ -z "${SYNC_BOT_PASS:-}" ]; then
  echo "[sync] 未配置 SYNC_BOT_PASS：同步机器人是超管账号，密码必须显式设置（写进 .env 后重启本容器）。现在不启动。"
  exit 0
fi

# 出站代理（Chromium 读环境变量）。.env 里按「裸机 / 本机」的习惯写成 127.0.0.1 时，在容器里指的是容器自己，
# 自动换成宿主机（compose 里把 host.docker.internal 映射到了宿主机）。
# 宿主机上的代理要允许局域网连接（监听 0.0.0.0 或宿主机地址），只听 127.0.0.1 的话容器仍然连不上。
fix_proxy() { # fix_proxy 变量名
  eval "v=\"\${$1:-}\""
  case "$v" in
    *//127.0.0.1|*//127.0.0.1[:/]*|*//localhost|*//localhost[:/]*|*//\[::1\]|*//\[::1\][:/]*|\
    *@127.0.0.1|*@127.0.0.1[:/]*|*@localhost|*@localhost[:/]*)
      fixed="$(printf '%s' "$v" | sed -E 's#(//)(([^/@]*@)?)(127\.0\.0\.1|localhost|\[::1\])#\1\2host.docker.internal#')"
      eval "export $1=\"\$fixed\""
      echo "[sync] $1 指向本机回环，容器里改用 $fixed（宿主机上的代理需监听 0.0.0.0 或局域网地址）"
      ;;
  esac
}
fix_proxy HTTPS_PROXY
fix_proxy HTTP_PROXY
fix_proxy ALL_PROXY

PLATFORM_URL="${PLATFORM_URL:-http://app:3000}"
echo "[sync] 等待平台就绪：${PLATFORM_URL}/api/health"
i=0
until node -e "fetch('${PLATFORM_URL}/api/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"; do
  i=$((i + 1))
  if [ "$i" -ge 60 ]; then
    echo "[sync] 平台 3 分钟内没有就绪，退出（restart 策略会拉起重试）"
    exit 1
  fi
  sleep 3
done

# 虚拟屏幕：自己起 Xvfb，然后让 node 直接 exec 成主进程。
# 不用 xvfb-run 套一层：它是个壳脚本，容器停止时的 SIGTERM 停在壳上，到不了 node——
# 浏览器来不及正常关闭，profile 的锁会残留，下次（主机名变了的）新容器里 Chrome 直接卡在「配置文件被占用」上。
XVFB_NUM="${XVFB_DISPLAY:-99}"
Xvfb ":${XVFB_NUM}" -screen 0 "${XVFB_SCREEN:-1280x760x24}" -nolisten tcp >/dev/null 2>&1 &
i=0
until [ -e "/tmp/.X${XVFB_NUM}-lock" ]; do
  i=$((i + 1))
  if [ "$i" -ge 50 ]; then
    echo "[sync] 虚拟屏幕（Xvfb）没有起来，退出（restart 策略会拉起重试）"
    exit 1
  fi
  sleep 0.1
done
export DISPLAY=":${XVFB_NUM}"

mkdir -p /app/logs
# node 是 init 进程（tini）的直接子进程：停止容器时 SIGTERM 直接送到它手上 → 先关浏览器再退出
exec node apps/server/scripts/suancaihu-sync.mjs "$@"
