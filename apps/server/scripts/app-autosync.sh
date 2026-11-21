#!/usr/bin/env bash
# ============================================================
# App 自动同步（服务器端无人值守）：
#   定时检查 GitHub 是否有新提交 → 有则 git pull → 注入服务器域名到
#   App 配置 → 构建 APK（build-apk.sh 自动准备编译环境）→ 自动发布到
#   apps/web/public/downloads/（/app 下载页直接生效）。
#
# 由 deploy-linux.sh 注册为 cron 任务（默认每 6 小时）；也可手动跑：
#   bash apps/server/scripts/app-autosync.sh
#
# 依赖：git、node（deploy-linux.sh 已装）；编译环境由 build-apk.sh
#       首次运行自动下载（JDK 17 清华镜像 + Android cmdline-tools/组件），
#       缓存在 <项目>/.toolchain（约 3GB，gitignore）。
# ============================================================
set -uo pipefail

PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
cd "$PROJECT_DIR"

BRANCH="${SYNC_BRANCH:-main}"
LOG="$PROJECT_DIR/logs/app-autosync.log"
mkdir -p logs

log() { echo "[$(date '+%Y-%m-%d %H:%M:%S')] $*" | tee -a "$LOG"; }

# ── 1. 检查远端是否有新提交 ──
git fetch origin "$BRANCH" --quiet 2>/dev/null || { log "⚠️ git fetch 失败（网络），本轮跳过"; exit 0; }
LOCAL_HEAD="$(git rev-parse HEAD)"
REMOTE_HEAD="$(git rev-parse "origin/$BRANCH")"
if [ "$LOCAL_HEAD" = "$REMOTE_HEAD" ]; then
  log "无新提交（$LOCAL_HEAD），跳过构建"
  exit 0
fi
log "检测到更新：$LOCAL_HEAD → $REMOTE_HEAD"

# ── 2. 拉取最新代码 ──
git pull origin "$BRANCH" --ff-only || { log "⚠️ pull 失败（本地有改动？），本轮跳过"; exit 0; }

# ── 3. 平台侧更新（服务端代码变化时重建）──
pnpm install --silent
pnpm build | tail -1
systemctl restart daxigua-server 2>/dev/null || sudo systemctl restart daxigua-server 2>/dev/null || true
log "平台服务已重建并重启"

# ── 4. 注入服务器域名到 App 配置（构建时固化 API 地址）──
API_HOST=""
if [ -f .env ]; then
  API_HOST=$(grep -E "^APP_BASE_URL=" .env | head -1 | cut -d= -f2 | sed 's#https\?://##; s#/##g' | tr -d '\r')
fi
if [ -n "$API_HOST" ]; then
  sed -i "s|^const MANUAL_HOST = .*|const MANUAL_HOST = \"$API_HOST\";|" mobile/src/config.ts
  log "App API 地址已注入: $API_HOST"
else
  log "⚠️ .env 未配置 APP_BASE_URL，App 将使用默认地址（部署域名后建议补配）"
fi

# ── 5. 构建 APK（build-apk.sh 内部自动准备编译环境并发布到下载页）──
APP_API_HOST="$API_HOST" bash apps/server/scripts/build-apk.sh 2>&1 | tail -3 | tee -a "$LOG"

log "App 自动同步完成——/app 下载页已是最新版本"
