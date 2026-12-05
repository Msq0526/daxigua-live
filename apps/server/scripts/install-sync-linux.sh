#!/usr/bin/env bash
# ============================================================
# 聚合站同步机器人 — Linux 安装脚本（systemd 常驻）
#
# 用法（在项目根目录执行）：
#   bash apps/server/scripts/install-sync-linux.sh
#
# 前提：已经跑过部署脚本（Node / 依赖 / .env / sync-bot 账号就绪）。
# 这是可选组件：装不上只影响「聚合站自动同步」，平台本身不受影响。
#
# 做了什么：
#   1. 检查/安装依赖：node、Chrome/Chromium、xvfb（虚拟屏幕——
#      Turnstile 人机验证对 headless 指纹敏感，Chrome 需以「有头」模式
#      跑在虚拟屏幕里才能通过）
#   2. 把同步机器人需要的几项配置（SYNC_BOT_PASS 等）从项目 .env 抽到
#      /etc/daxigua/sync-bot.env（服务以普通用户运行时读不了 root 的 .env）
#   3. 生成 systemd 服务 suancaihu-sync.service（开机自启 + 崩溃重启）
#   4. 启动服务并查看状态
#
# 常用命令：
#   systemctl status suancaihu-sync          # 看状态
#   journalctl -u suancaihu-sync -f          # 跟日志
#   systemctl restart suancaihu-sync         # 重启（改完 .env 后）
#   systemctl disable --now suancaihu-sync   # 停用并取消自启
#
# 手动跑一轮：node apps/server/scripts/suancaihu-sync.mjs --once
# 卸载：systemctl disable --now suancaihu-sync && rm -f /etc/systemd/system/suancaihu-sync.service /etc/daxigua/sync-bot.env
# ============================================================
set -uo pipefail

PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
SERVICE_NAME="suancaihu-sync"
SYNC_SCRIPT="$PROJECT_DIR/apps/server/scripts/suancaihu-sync.mjs"
ENV_DIR="/etc/daxigua"
ENV_FILE="${ENV_DIR}/sync-bot.service.env"

fail() { echo "❌ $*" >&2; exit 1; }
# root 权限：写 /etc/systemd 需要时自动加 sudo
SUDO=""
if [ "$(id -u)" -ne 0 ]; then
  SUDO="sudo"
  command -v sudo >/dev/null 2>&1 || fail "需要 root 或 sudo 权限"
fi

echo "── 0. 前置检查 ───────────────────────────────"
command -v node >/dev/null 2>&1 || fail "未安装 node（需 22+），先跑部署脚本"
echo "   node: $(node -v)"
[ -f "$PROJECT_DIR/apps/server/node_modules/puppeteer-core/package.json" ] || \
  fail "依赖未安装（apps/server/node_modules/puppeteer-core 不存在），先在项目根目录执行 pnpm install"
[ -f "$PROJECT_DIR/.env" ] || fail "项目根目录没有 .env，先跑部署脚本"

# ── 从项目 .env 取值（不 source 整个文件：里面可能有只给应用用的复杂值） ──
env_of() { grep -E "^$1=" "$PROJECT_DIR/.env" 2>/dev/null | tail -n1 | cut -d= -f2- | tr -d '\r'; }
BOT_USER="$(env_of SYNC_BOT_USER)"; BOT_USER="${BOT_USER:-sync-bot}"
BOT_PASS="$(env_of SYNC_BOT_PASS)"
[ -n "$BOT_PASS" ] || fail ".env 里没有 SYNC_BOT_PASS：机器人是超管账号，密码必须显式设置（openssl rand -hex 12 生成后写进 .env）"

echo "── 1. 检查依赖 ─────────────────────────────"
CHROME_BIN=""
for c in google-chrome-stable google-chrome chromium-browser chromium; do
  if command -v "$c" >/dev/null 2>&1; then CHROME_BIN="$(command -v "$c")"; break; fi
done
if [ -z "$CHROME_BIN" ]; then
  echo "   未找到 Chrome/Chromium，尝试安装（Debian/Ubuntu）…"
  # Ubuntu 20.04+ 的 chromium 是 snap 包：部分云主机没有 snapd 会装不上，逐个方式尝试
  if command -v apt-get >/dev/null 2>&1; then
    $SUDO apt-get install -y chromium-browser || $SUDO apt-get install -y chromium || \
      { command -v snap >/dev/null 2>&1 && $SUDO snap install chromium; } || true
  elif command -v dnf >/dev/null 2>&1; then
    $SUDO dnf install -y chromium || true
  fi
  for c in google-chrome-stable google-chrome chromium-browser chromium; do
    if command -v "$c" >/dev/null 2>&1; then CHROME_BIN="$(command -v "$c")"; break; fi
  done
fi
[ -n "$CHROME_BIN" ] || fail "未安装 Chrome/Chromium：请手动安装（Debian/Ubuntu: apt install -y chromium 或 google-chrome-stable）后重试"
echo "   chrome: $CHROME_BIN"

if ! command -v Xvfb >/dev/null 2>&1; then
  echo "   未安装 xvfb（虚拟屏幕），尝试安装…"
  if command -v apt-get >/dev/null 2>&1; then
    $SUDO apt-get install -y xvfb || fail "xvfb 安装失败"
  elif command -v dnf >/dev/null 2>&1; then
    $SUDO dnf install -y xorg-x11-server-Xvfb || fail "xvfb 安装失败"
  else
    fail "请手动安装 xvfb 后重试"
  fi
fi
echo "   xvfb: $(command -v Xvfb)"

echo "── 2. 服务专用配置文件 ────────────────────────"
# 服务以普通用户运行时读不了 root 的 .env（600），所以把机器人要用的几项单独落到它自己的文件里。
RUN_USER="${SUDO_USER:-$(logname 2>/dev/null || echo root)}"
id "$RUN_USER" >/dev/null 2>&1 || RUN_USER=root
RUN_UID="$(id -u "$RUN_USER")"
RUN_GID="$(id -g "$RUN_USER")"
# 日志 / Chrome profile 目录要能被服务用户写
mkdir -p "$PROJECT_DIR/logs"
if [ "$RUN_UID" != "0" ] && [ -d "$PROJECT_DIR/logs" ]; then
  $SUDO chown -R "$RUN_UID:$RUN_GID" "$PROJECT_DIR/logs" 2>/dev/null || true
fi

# systemd EnvironmentFile：值里有空白或 # ; 时要加引号
env_line() { # env_line KEY VALUE
  if printf '%s' "$2" | grep -qE '^[A-Za-z0-9_./:@%+=,?*-]*$'; then
    printf '%s=%s\n' "$1" "$2"
  else
    printf '%s="%s"\n' "$1" "$(printf '%s' "$2" | sed 's/["\\]/\\&/g')"
  fi
}
$SUDO mkdir -p "$ENV_DIR"
{
  env_line SYNC_BOT_USER "$BOT_USER"
  env_line SYNC_BOT_PASS "$BOT_PASS"
  env_line SYNC_INTERVAL_MINUTES "$(env_of SYNC_INTERVAL_MINUTES)"
  env_line SUANCAIHU_URL "$(env_of SUANCAIHU_URL)"
  env_line SUANCAIHU_PASSWORD "$(env_of SUANCAIHU_PASSWORD)"
  env_line PLATFORM_URL "$(env_of PLATFORM_URL)"
  env_line CHROME_PATH "$CHROME_BIN"
} | grep -v '=$' > /tmp/${SERVICE_NAME}.env
$SUDO mv -f /tmp/${SERVICE_NAME}.env "$ENV_FILE"
$SUDO chown "${RUN_UID}:${RUN_GID}" "$ENV_FILE"
$SUDO chmod 600 "$ENV_FILE"
echo "   $ENV_FILE 已写入（仅服务用户可读）"

echo "── 3. 生成 systemd 服务 ────────────────────────"
cat > /tmp/${SERVICE_NAME}.service <<EOF
[Unit]
Description=Suancaihu live source sync bot (daxigua-live)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=${RUN_USER}
WorkingDirectory=${PROJECT_DIR}
EnvironmentFile=${ENV_FILE}
# Xvfb 虚拟屏幕：Chrome 以「有头」模式跑在虚拟显示里，Turnstile 才能通过
ExecStart=/usr/bin/xvfb-run -a --server-num=91 --server-args="-screen 0 1280x760x24" $(command -v node) ${SYNC_SCRIPT}
Environment=NODE_ENV=production
Restart=always
RestartSec=30
# 崩溃/重启时保留日志到 journal
StandardOutput=journal
StandardError=journal
SyslogIdentifier=${SERVICE_NAME}

[Install]
WantedBy=multi-user.target
EOF
$SUDO mv -f /tmp/${SERVICE_NAME}.service /etc/systemd/system/${SERVICE_NAME}.service
$SUDO systemctl daemon-reload

echo "── 4. 启动服务（开机自启）─────────────────────"
$SUDO systemctl enable --now ${SERVICE_NAME}
sleep 8
systemctl --no-pager -l status ${SERVICE_NAME} | head -12 || true

if systemctl is-active --quiet ${SERVICE_NAME}; then
  echo ""
  echo "✅ 安装完成——机器人已常驻运行（开机自启 + 崩溃自动重启），每 $(env_of SYNC_INTERVAL_MINUTES) 分钟同步一轮"
  echo "   日志：journalctl -u ${SERVICE_NAME} -f"
  echo "   改配置：编辑项目 .env 后重新执行本脚本，再 systemctl restart ${SERVICE_NAME}"
else
  echo ""
  echo "⚠️ 服务启动后没有保持运行，看日志排查：journalctl -u ${SERVICE_NAME} -n 50"
  exit 1
fi
