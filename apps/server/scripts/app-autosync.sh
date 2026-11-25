#!/usr/bin/env bash
# ============================================================
# App 自动同步（服务器端无人值守·本地变化检测版）：
#   定时检查【本项目源码目录】是否有变化（不依赖 GitHub）——
#   在服务器上直接改代码 / git pull / scp 覆盖源码，都能被检测到：
#   源码哈希变化 → 注入服务器域名到 App 配置 → 构建 APK（build-apk.sh
#   自动准备编译环境）→ 自动发布到 apps/web/public/downloads/（/app 页生效）。
#
# 由 deploy-linux.sh 注册为 cron 任务（默认每 6 小时）；也可手动跑：
#   bash apps/server/scripts/app-autosync.sh
#
# 可选（默认关闭）：若希望同时自动跟随 GitHub（服务器只跑不改代码的场景），
#   设环境变量 AUTOSYNC_PULL=1——远端有新提交时自动 pull 后重建。
#
# 编译环境：build-apk.sh 首次运行自动下载（JDK 17 清华镜像 + Android
#   cmdline-tools/组件），缓存在 <项目>/.toolchain（约 3GB，gitignore）。
# ============================================================
set -uo pipefail

PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
cd "$PROJECT_DIR"

BRANCH="${SYNC_BRANCH:-main}"
LOG="$PROJECT_DIR/logs/app-autosync.log"
STATE="$PROJECT_DIR/logs/app-sync-state"
mkdir -p logs

log() { echo "[$(date '+%Y-%m-%d %H:%M:%S')] $*" | tee -a "$LOG"; }

# ── 1. （可选）跟随 GitHub：AUTOSYNC_PULL=1 时远端有新提交则 pull ──
if [ "${AUTOSYNC_PULL:-0}" = "1" ]; then
  git fetch origin "$BRANCH" --quiet 2>/dev/null || log "⚠️ git fetch 失败（网络），仅检测本地变化"
  LOCAL_HEAD="$(git rev-parse HEAD 2>/dev/null)"
  REMOTE_HEAD="$(git rev-parse "origin/$BRANCH" 2>/dev/null)"
  if [ -n "$REMOTE_HEAD" ] && [ "$LOCAL_HEAD" != "$REMOTE_HEAD" ]; then
    git pull origin "$BRANCH" --ff-only && log "已跟随 GitHub 更新: $REMOTE_HEAD" || log "⚠️ pull 失败（本地有改动），保留本地代码继续"
  fi
fi

# ── 2. 源码哈希快照（本地变化检测的唯一依据，与 git/GitHub 无关）──
# 只哈希「输入」：把 apps/web/public/downloads（构建产物）算进来的话，每次发布新 APK 都会改变
# 下一轮的哈希 → 源码没变也每 6 小时重编一次（实测踩过，服务器白烧 20 分钟 CPU）。
HASH=$(find mobile/src mobile/scripts mobile/app.json mobile/package.json mobile/index.ts 2>/dev/null -type f \
       \( -path "*/node_modules" -prune \) -o -print \
       | sort | xargs -r md5sum 2>/dev/null | md5sum | cut -d' ' -f1)

if [ -z "$HASH" ]; then
  log "⚠️ 源码哈希计算失败，本轮跳过"
  exit 0
fi

LAST_HASH=""
[ -f "$STATE" ] && LAST_HASH=$(cat "$STATE" 2>/dev/null)

if [ "$HASH" = "$LAST_HASH" ]; then
  log "源码无变化，跳过构建"
  exit 0
fi

if [ -n "$LAST_HASH" ]; then
  log "检测到源码变化 → 开始重建 APK"
else
  log "首次运行 → 构建首批 APK"
fi

# ── 3. 平台侧更新（web 下载页由 apps/web/dist 托管，重建确保新 APK 立即可下载）──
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
  log "App API 地址将注入: $API_HOST"
else
  log "⚠️ .env 未配置 APP_BASE_URL，App 将使用默认地址（部署域名后建议补配）"
fi

# ── 5. 构建 APK 并发布下载页 ──
APP_API_HOST="$API_HOST" bash apps/server/scripts/build-apk.sh 2>&1 | tail -3 | tee -a "$LOG"
RC=${PIPESTATUS[0]:-0}

if [ "$RC" = "0" ]; then
  echo "$HASH" > "$STATE"
  log "App 自动同步完成——/app 下载页已是最新版本"
else
  log "⚠️ 构建失败（RC=$RC），下轮重试；快照不更新以便重试"
fi
