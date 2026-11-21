#!/usr/bin/env bash
# ============================================================
# 聚合站同步机器人 — Linux 安装脚本（systemd 24h 无人值守）
#
# 用法（在项目根目录执行）：
#   bash apps/server/scripts/install-sync-linux.sh
#
# 做了什么：
#   1. 检查/安装依赖：node、Chrome/Chromium、xvfb（虚拟屏幕——
#      Turnstile 人机验证对 headless 指纹敏感，Chrome 需以「有头」模式
#      跑在虚拟屏幕里才能通过）
#   2. 生成 systemd 服务 suancaihu-sync.service：
#      - 开机自启（multi-user.target）
#      - 崩溃自动重启（Restart=always，30s 间隔）
#      - 以 xvfbrun 包装保证有显示环境
#   3. 启动服务并查看日志
#
# 常用命令：
#   systemctl status suancaihu-sync          # 看状态
#   journalctl -u suancaihu-sync -f          # 跟日志
#   systemctl restart suancaihu-sync         # 重启
#   systemctl disable --now suancaihu-sync   # 停止并取消自启
#
# 卸载：systemctl disable --now suancaihu-sync && rm /etc/systemd/system/suancaihu-sync.service
# ============================================================
set -euo pipefail

PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
SERVICE_NAME="suancaihu-sync"
SYNC_SCRIPT="$PROJECT_DIR/apps/server/scripts/suancaihu-sync.mjs"

# 项目根的 .env 会被脚本自行读取；以下变量可在 systemd unit 里覆盖：
#   SUANCAIHU_PASSWORD（站点密码，默认 ghs）、SYNC_INTERVAL_MINUTES（默认 30）、
#   PLATFORM_URL、SYNC_BOT_USER / SYNC_BOT_PASS、CHROME_PATH、HEADLESS

echo "── 1. 检查依赖 ─────────────────────────────"
command -v node >/dev/null 2>&1 || { echo "❌ 未安装 node（需 22+）"; exit 1; }
echo "   node: $(node -v)"

CHROME_BIN=""
for c in google-chrome-stable google-chrome chromium-browser chromium; do
  if command -v "$c" >/dev/null 2>&1; then CHROME_BIN="$(command -v "$c")"; break; fi
done
if [ -z "$CHROME_BIN" ]; then
  echo "   未找到 Chrome/Chromium，尝试安装（Debian/Ubuntu）…"
  if command -v apt-get >/dev/null 2>&1; then
    sudo apt-get update -y
    sudo apt-get install -y chromium-browser || sudo apt-get install -y chromium || {
      # Ubuntu 20.04+ chromium 是 snap 包
      sudo snap install chromium || true
    }
    for c in google-chrome-stable google-chrome chromium-browser chromium; do
      if command -v "$c" >/dev/null 2>&1; then CHROME_BIN="$(command -v "$c")"; break; fi
    done
  fi
fi
[ -n "$CHROME_BIN" ] || { echo "❌ 未安装 Chrome/Chromium，请手动安装后重试"; exit 1; }
echo "   chrome: $CHROME_BIN"

if ! command -v Xvfb >/dev/null 2>&1; then
  echo "   未安装 xvfb（虚拟屏幕），尝试安装…"
  if command -v apt-get >/dev/null 2>&1; then
    sudo apt-get install -y xvfb
  elif command -v dnf >/dev/null 2>&1; then
    sudo dnf install -y xorg-x11-server-Xvfb
  else
    echo "❌ 请手动安装 xvfb 后重试"; exit 1
  fi
fi
echo "   xvfb: $(command -v Xvfb)"

echo "── 2. 依赖安装（puppeteer-core / dotenv）───────"
cd "$PROJECT_DIR/apps/server"
if [ ! -d node_modules/puppeteer-core ]; then
  npm install --no-save puppeteer-core@^24 dotenv@^16 2>/dev/null || pnpm add -D puppeteer-core dotenv
fi

echo "── 3. 生成 systemd 服务 ────────────────────────"
RUN_USER="${SUDO_USER:-$(logname 2>/dev/null || echo $USER)}"
cat > /tmp/${SERVICE_NAME}.service <<EOF
[Unit]
Description=Suancaihu live source sync bot (daxigua-live)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=${RUN_USER}
WorkingDirectory=${PROJECT_DIR}
# Xvfb 虚拟屏幕：Chrome 以「有头」模式跑在虚拟显示里，Turnstile 才能通过
ExecStart=/usr/bin/xvfb-run -a --server-num=91 --server-args="-screen 0 1280x760x24" $(command -v node) ${SYNC_SCRIPT}
Environment=CHROME_PATH=${CHROME_BIN}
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
sudo mv /tmp/${SERVICE_NAME}.service /etc/systemd/system/${SERVICE_NAME}.service
sudo systemctl daemon-reload

echo "── 4. 启动服务（开机自启）─────────────────────"
sudo systemctl enable --now ${SERVICE_NAME}
sleep 5
systemctl --no-pager -l status ${SERVICE_NAME} | head -12 || true

echo ""
echo "✅ 安装完成——机器人已 24h 无人值守运行（开机自启 + 崩溃自动重启）"
echo "   日志：journalctl -u ${SERVICE_NAME} -f"
echo "   手动跑一轮测试：node ${SYNC_SCRIPT} --once"
echo "   同步间隔等配置：编辑项目 .env（SYNC_INTERVAL_MINUTES 等）后 systemctl restart ${SERVICE_NAME}"
