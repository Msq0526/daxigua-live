#!/usr/bin/env bash
# ============================================================
# App 自动同步（服务器端定时任务 · 本地源码变化检测版）：
#   定时检查【本项目 native-android/ 源码】是否有变化（不依赖 GitHub）——
#   在服务器上直接改代码 / git pull / scp 覆盖源码，都能被检测到：
#   源码哈希变化 → 用站点地址构建原生 APK（mobile/scripts/build-apk.sh 的 native 分支，
#   自动准备编译环境，正式签名从 signing/ 读取）→ 发布到 /app 下载页。
#
# 由 deploy-linux.sh 注册为 cron 任务（默认每 6 小时）；也可手动跑：
#   bash apps/server/scripts/app-autosync.sh
#
# 只动 App：构建完直接把安装包放进前端产物目录，不重建、不重启平台服务
# （直播中的流不会因为出 App 包而断开）。
#
# 可选（默认关闭）：AUTOSYNC_PULL=1 时先跟随 GitHub（远端有新提交就 pull）；
# 这种模式下如果连平台代码（apps/ packages/）也变了，会重建并重启平台。
#
# 编译环境：build-apk.sh 首次运行自动下载（JDK 17 + Android SDK），
#   缓存在 <项目>/.toolchain（约 3GB，gitignore）。
# ============================================================
set -uo pipefail

PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
cd "$PROJECT_DIR"

BRANCH="${SYNC_BRANCH:-main}"
LOG="$PROJECT_DIR/logs/app-autosync.log"
STATE_DIR="$PROJECT_DIR/logs/app-sync-state"
[ -f "$STATE_DIR" ] && rm -f "$STATE_DIR" # 旧版本把哈希快照存成同名文件，换成目录
mkdir -p logs "$STATE_DIR" || { echo "无法创建 $STATE_DIR" >&2; exit 1; }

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

# ── 2. 源码哈希 ──
# 只哈希「输入」；构建产物（apps/web/public/downloads 等）不算，否则每出一版包都会触发下一轮重编。
# 原生构建通过 Gradle 属性注入站点地址，不改源码；签名密钥也不在哈希里。
hash_inputs() { # hash_inputs 目录1 目录2 ... 文件...
  local p
  for p in "$@"; do
    if [ -d "$p" ]; then
      find "$p" -type f -not -path "*/node_modules/*" -not -path "*/build/*" -not -path "*/.gradle/*" 2>/dev/null | sort
    elif [ -f "$p" ]; then
      printf '%s\n' "$p"
    fi
  done | while IFS= read -r f; do
    printf '%s  ' "$f"
    cat "$f"
  done | md5sum | cut -d' ' -f1
}

native_app_hash() {
  hash_inputs \
    native-android/app/src native-android/app/libs \
    native-android/app/build.gradle.kts native-android/app/proguard-rules.pro \
    native-android/build.gradle.kts native-android/settings.gradle.kts \
    native-android/gradle.properties native-android/gradle/wrapper/gradle-wrapper.properties \
    native-android/gradlew native-android/gradlew.bat native-android/version.properties
}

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

latest_published_apk_version() {
  ls -1 apps/web/public/downloads/dxg_v*.apk 2>/dev/null \
    | sed -E 's#.*/dxg_v(.*)\.apk#\1#' \
    | sort -V \
    | tail -n 1
}

APP_HASH="$(native_app_hash)"
PLATFORM_HASH="$(hash_inputs apps/web/src apps/web/public apps/web/index.html apps/web/package.json apps/server/src apps/worker/src packages/shared/src pnpm-lock.yaml)"

if [ -z "$APP_HASH" ]; then
  log "⚠️ 源码哈希计算失败，本轮跳过"
  exit 0
fi

# ── 3. （仅 AUTOSYNC_PULL=1）平台代码变了：重建并重启平台 ──
PLATFORM_STATE="$STATE_DIR/platform"
LAST_PLATFORM=""
[ -f "$PLATFORM_STATE" ] && LAST_PLATFORM="$(cat "$PLATFORM_STATE" 2>/dev/null)"
if [ "${AUTOSYNC_PULL:-0}" = "1" ] && [ -n "$LAST_PLATFORM" ] && [ "$PLATFORM_HASH" != "$LAST_PLATFORM" ]; then
  log "平台代码有变化 → 重建并重启平台服务"
  if pnpm install --silent && pnpm build | tail -1; then
    systemctl restart daxigua-server daxigua-worker 2>/dev/null || sudo systemctl restart daxigua-server daxigua-worker 2>/dev/null || \
      log "⚠️ 平台服务重启失败，请手动：systemctl restart daxigua-server"
    log "平台服务已重建并重启"
  else
    log "⚠️ 平台重建失败，保持旧版本运行（上面有报错）"
  fi
fi
echo "$PLATFORM_HASH" > "$PLATFORM_STATE"

# ── 4. App 源码没变就不编 ──
STATE="$STATE_DIR/native"
LAST_HASH=""
[ -f "$STATE" ] && LAST_HASH="$(cat "$STATE" 2>/dev/null)"
if [ "$APP_HASH" = "$LAST_HASH" ]; then
  log "App 源码无变化，跳过构建"
  exit 0
fi
if [ -n "$LAST_HASH" ]; then
  log "检测到 App 源码变化 → 开始重建 APK"
else
  log "首次运行 → 构建首批 APK"
fi

# 正式签名会在首次构建时由 build-apk.sh 自动生成到 signing/；无需手工上传。
# ── 5. 站点地址注入（构建时把站点的完整访问地址写进 App 默认配置）──
# 取 .env 的 APP_BASE_URL（https://域名，不带末尾斜杠）；没配就保持源码默认值。
APP_SITE_URL="$(grep -E '^APP_BASE_URL=' .env 2>/dev/null | head -1 | cut -d= -f2- | sed 's#/*$##' | tr -d '\r')"
if [ -n "$APP_SITE_URL" ]; then
  log "App 默认站点地址将注入: $APP_SITE_URL"
else
  log "⚠️ .env 未配置 APP_BASE_URL，App 将不带默认站点地址（用户首次打开需手动填服务器地址）"
fi

# 国内镜像开关（裸机 cron 不会自动继承 .env，读取后传给构建脚本）
APK_MIRROR_ENV="$(grep -E '^APK_MIRROR=' .env 2>/dev/null | head -1 | cut -d= -f2- | tr -d '\r' || true)"
if [ -z "${APK_MIRROR:-}" ] && [ -n "$APK_MIRROR_ENV" ]; then export APK_MIRROR="$APK_MIRROR_ENV"; fi

# ── 5b. 递增版本号（源码变了才会走到这里）──
# APK 文件名 = dxg_v<version>.apk，服务器按「/downloads 里版本号最高」判最新版，App 内更新靠版本号比较。
# 不递增 → 同名覆盖：已安装的 App 检查更新时认为「没新版本」，CDN 也可能继续给旧包。
# 版本号变了 → 文件名变了，CDN 自然当新对象处理；构建完再主动刷新 / 预热一次（见下）。
APP_VERSION_OUT=""
APP_VERSION_BACKUP=""
if [ -n "$LAST_HASH" ] && [ -f native-android/version.properties ]; then
  # 首次切到原生版本时保留 version.properties 当前大版本（2.0.0）；
  # 之后只有源码变化且旧版本确实发布过才递增。
  APP_CUR_VER="$(grep -m1 -E '^versionName=' native-android/version.properties | cut -d= -f2- | tr -d '\r' | tr -d '[:space:]')"
  APP_LAST_VER="$(latest_published_apk_version || true)"
  if [ -n "$APP_CUR_VER" ] && [ -n "$APP_LAST_VER" ] && version_gt "$APP_CUR_VER" "$APP_LAST_VER"; then
    APP_VERSION_OUT="$APP_CUR_VER"
    log "仓库版本 ${APP_CUR_VER} 已高于线上 ${APP_LAST_VER}，按手动版本构建（不递增）"
  else
    APP_VERSION_BACKUP="$(cat native-android/version.properties)"
    BUMB_OUT="$(node apps/server/scripts/bump-app-version.mjs 2>&1 | tee -a "$LOG")" || true
    # 脚本最后一行是新版本号
    APP_VERSION_OUT="$(printf '%s\n' "$BUMB_OUT" | tail -1 | tr -d '\r')"
    case "$APP_VERSION_OUT" in
      [0-9]*.[0-9]*) log "递增 App 版本号 → $APP_VERSION_OUT" ;;
      *) APP_VERSION_OUT=""; log "⚠️ 版本号递增失败（继续按当前 version.properties 构建）" ;;
    esac
  fi
fi
# 首次切到原生版本（或版本号本来就已手动改好）时不递增，但构建成功后仍应刷新当前版本的 CDN。
if [ -z "$APP_VERSION_OUT" ] && [ -f native-android/version.properties ]; then
  APP_VERSION_OUT="$(grep -m1 -E '^versionName=' native-android/version.properties | cut -d= -f2- | tr -d '\r' | tr -d '[:space:]')"
fi

# ── 6. 构建并发布 ──
APP_BUILD_TARGET=native APP_SITE_URL="$APP_SITE_URL" bash mobile/scripts/build-apk.sh 2>&1 | tail -4 | tee -a "$LOG"
RC=${PIPESTATUS[0]:-0}

if [ "$RC" = "0" ]; then
  # 版本号递增会改 version.properties：快照要用递增后的哈希，否则下一轮又判定「源码变了」→ 再跳一版
  APP_HASH="$(native_app_hash)"
  echo "$APP_HASH" > "$STATE"
  # 构建成功后：如果 .env 配了 CDN 账号，主动刷新 + 预热新 APK（失败不影响发布）
  if [ -n "$APP_VERSION_OUT" ] && [ -f apps/server/scripts/cdn-flush.mjs ]; then
    log "刷新 CDN 缓存：/downloads/dxg_v${APP_VERSION_OUT}.apk"
    node apps/server/scripts/cdn-flush.mjs apk "$APP_VERSION_OUT" 2>&1 | tee -a "$LOG" || \
      log "⚠️ CDN 刷新失败（可在 CDN 面板手动刷新，不影响安装包已发布）"
  fi
  log "App 自动同步完成——/app 下载页已是最新版本 v${APP_VERSION_OUT:-$(grep -m1 -E '^versionName=' native-android/version.properties | cut -d= -f2- | tr -d '\r' | tr -d '[:space:]')}"
else
  # 构建失败：把版本号改回去，避免下一轮重试又跳一版（安装包还没发布）
  if [ -n "$APP_VERSION_BACKUP" ] && [ -n "$APP_VERSION_OUT" ]; then
    printf '%s' "$APP_VERSION_BACKUP" > native-android/version.properties
    log "⚠️ 构建失败（RC=$RC），已回退版本号；下轮重试"
  else
    log "⚠️ 构建失败（RC=$RC），下轮重试；快照不更新以便重试"
  fi
fi
