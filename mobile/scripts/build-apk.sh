#!/usr/bin/env bash
# ============================================================
# 大西瓜直播 — Android APK build script (auto-prepare toolchain; Linux / macOS / Git Bash)
#
# Usage (project root):
#   bash mobile/scripts/build-apk.sh
#
# Idempotent: auto-downloads JDK 17 + Android SDK components if missing, then builds
# the release APK and publishes it to the web /app download page.
#
# Environment (all optional):
#   APP_SITE_URL     站点的完整访问地址（如 https://live.example.com），构建时写进 App 的默认服务器配置
#   APK_OUTPUT_DIR   安装包输出目录（默认 apps/web/public/downloads）
#   TOOLCHAIN_CACHE  编译环境缓存目录（默认 <项目>/.toolchain，约 3GB，已 gitignore）
#   GRADLE_USER_HOME Gradle 缓存目录（默认 ~/.gradle；容器里建议挂到数据卷）
#   JAVA_HOME / ANDROID_HOME  环境里已有可用的 JDK 17 / Android SDK 时直接复用，不再下载
#   GRADLE_DIST_MIRROR       Gradle 发行包镜像前缀（例：https://mirrors.cloud.tencent.com/gradle）
#   GRADLE_INIT_SCRIPT       附加的 Gradle 初始化脚本（国内网络：scripts/gradle-mirror.init.gradle 换 Maven 镜像）
# ============================================================
set -euo pipefail

PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
MOBILE_DIR="$PROJECT_DIR/mobile"
CACHE_DIR="${TOOLCHAIN_CACHE:-$PROJECT_DIR/.toolchain}"
OUTPUT_DIR="${APK_OUTPUT_DIR:-$PROJECT_DIR/apps/web/public/downloads}"
APP_VERSION="$(node -e "console.log(require('$MOBILE_DIR/app.json').expo.version)" 2>/dev/null || echo "1.1.0")"
APK_NAME="dxg_v${APP_VERSION}.apk"

OS_NAME="$(uname -s)"
case "$OS_NAME" in
  Linux*)  JDK_OS=linux;  JDK_EXT=tar.gz; CLT_OS=linux ;;
  Darwin*) JDK_OS=mac;    JDK_EXT=tar.gz; CLT_OS=mac ;;
  *)       JDK_OS=windows; JDK_EXT=zip;   CLT_OS=win ;;
esac
if [ "$JDK_OS" = "linux" ] && [ "$(uname -m)" != "x86_64" ]; then
  echo "❌ 这台机器是 $(uname -m)，构建脚本只准备了 x64 的 JDK"; exit 1
fi
IS_WINDOWS=0; [ "$JDK_OS" = "windows" ] && IS_WINDOWS=1

log() { echo "   $*"; }
die() { echo "❌ $*" >&2; exit 1; }
need() { command -v "$1" >/dev/null 2>&1 || die "缺少 $1 —— $2"; }
# macOS 的 sed -i 必须带备份文件名参数
sed_i() { if [ "$OS_NAME" = "Darwin" ]; then sed -i '' "$@"; else sed -i "$@"; fi; }

# ── 0. 依赖自检（缺什么直接说清楚，不要跑到一半才报 command not found）──
need curl "apt install -y curl"
need node "安装 Node 22+（Linux 部署脚本会自动装）"
need npm  "npm 随 Node 一起安装"
need unzip "apt install -y unzip"
need python3 "apt install -y python3（android-fix.sh 用它给原生工程打补丁）"
[ "$JDK_EXT" = "tar.gz" ] && need tar "apt install -y tar"
# Expo 58 / React Native 0.88 要求 Node ^22.13 || ^24.3 || >=26：版本不够时先说清楚，别等到 expo prebuild 报一堆看不懂的错
node -e 'const [M, m] = process.versions.node.split(".").map(Number);
  if (!(M > 22 || (M === 22 && m >= 13))) { console.error("需要 Node 22.13 以上，当前是 " + process.version); process.exit(1); }' \
  || die "Node 版本不满足 Expo / React Native 的要求（^22.13 || ^24.3 || >=26）"
mkdir -p "$CACHE_DIR"
# Git Bash 里给 Java / Gradle 用的路径要用 Windows 形式（E:/cache/...），MSYS 的 /e/cache 它不认
to_native_path() { if [ "$IS_WINDOWS" = 1 ] && command -v cygpath >/dev/null 2>&1; then cygpath -m "$1"; else printf '%s' "$1"; fi; }

log "App 版本 $APP_VERSION → $APK_NAME"

# ── 1. JDK 17 ────────────────────────────────
find_jdk() { # 已有可用 JDK 就复用（目录名带补丁版本号，不写死）
  local d
  for d in "$CACHE_DIR"/Java/jdk-17*; do
    if [ -x "$d/bin/java" ] || [ -x "$d/bin/java.exe" ]; then printf '%s' "$d"; return 0; fi
  done
  return 1
}
JDK_MIRROR="https://mirrors.tuna.tsinghua.edu.cn/Adoptium/17/jdk/x64"
JDK_API="https://api.adoptium.net/v3/binary/latest/17/ga/${JDK_OS}/x64/jdk/hotspot/normal/eclipse"
if [ -n "${JAVA_HOME:-}" ] && { [ -x "$JAVA_HOME/bin/java" ] || [ -x "$JAVA_HOME/bin/java.exe" ]; }; then
  # 环境里已经带了 JDK（例如 APK 构建镜像）：直接用，不再下载
  JDK_DIR="$JAVA_HOME"
  log "使用环境里的 JDK：$JDK_DIR"
elif JDK_DIR="$(find_jdk)"; then
  log "JDK 17 已就绪：$JDK_DIR"
else
  mkdir -p "$CACHE_DIR/Java"
  ARCHIVE="$CACHE_DIR/Java/jdk17.$JDK_EXT"
  URL=""
  # 1) 清华镜像目录页取「当前最新」的文件名——镜像只保留最新补丁版，写死版本号过一阵就会 404
  # 按版本号排序（macOS 自带的 sort 不支持 -V 时退回普通排序）
  SORT_V="sort -u"; sort -V </dev/null >/dev/null 2>&1 && SORT_V="sort -uV"
  JDK_NAME="$(curl -fsSL --max-time 30 "$JDK_MIRROR/$JDK_OS/" 2>/dev/null \
    | grep -oE "OpenJDK17U-jdk_x64_${JDK_OS}_hotspot_[0-9][0-9A-Za-z._]*\\.${JDK_EXT//./\\.}" \
    | $SORT_V | tail -1 || true)"
  [ -n "$JDK_NAME" ] && URL="$JDK_MIRROR/$JDK_OS/$JDK_NAME"
  # 2) 目录页取不到：走 Adoptium 官方 API 的「最新 17」跳转（落到 GitHub Releases）
  [ -n "$URL" ] || URL="$JDK_API"
  log "下载 Temurin JDK 17（$JDK_OS）：$URL"
  curl -fL --retry 3 --retry-delay 5 --connect-timeout 20 -o "$ARCHIVE" "$URL" || die "JDK 下载失败（服务器需能访问清华镜像或 GitHub）"
  if [ "$JDK_EXT" = "zip" ]; then unzip -q -o "$ARCHIVE" -d "$CACHE_DIR/Java"; else tar -xzf "$ARCHIVE" -C "$CACHE_DIR/Java"; fi
  rm -f "$ARCHIVE"
  JDK_DIR="$(find_jdk)" || die "JDK 解压后找不到 bin/java（$CACHE_DIR/Java）"
  log "JDK 17 已安装：$JDK_DIR"
fi
export JAVA_HOME="$(to_native_path "$JDK_DIR")"
JAVA_VERSION_LINE="$("$JDK_DIR/bin/java" -version 2>&1 | head -1)" || die "JDK 不可用：$JDK_DIR/bin/java"
printf '%s' "$JAVA_VERSION_LINE" | grep -q '"17\.' || die "需要 JDK 17，当前是：$JAVA_VERSION_LINE（$JDK_DIR）"
log "$JAVA_VERSION_LINE"

# ── 2. Android SDK ───────────────────────────
if [ -n "${ANDROID_HOME:-}" ] && [ -x "$ANDROID_HOME/cmdline-tools/latest/bin/sdkmanager" ]; then
  # 环境里已经带了可用的 SDK（APK 构建镜像预装了一份，含 NDK / CMake）：直接用，不再下载
  SDK_DIR="$ANDROID_HOME"
  log "使用环境里的 Android SDK：$SDK_DIR"
else
  SDK_DIR="$CACHE_DIR/Android/SDK"
  if [ ! -x "$SDK_DIR/platform-tools/adb" ] && [ ! -x "$SDK_DIR/platform-tools/adb.exe" ]; then
    mkdir -p "$SDK_DIR/cmdline-tools"
    log "下载 Android cmdline-tools…"
    curl -fsSL --retry 3 --retry-delay 5 --connect-timeout 20 -o "$CACHE_DIR/Android/cmdline-tools.zip" \
      "https://dl.google.com/android/repository/commandlinetools-${CLT_OS}-11076708_latest.zip" || die "Android cmdline-tools 下载失败"
    unzip -q -o "$CACHE_DIR/Android/cmdline-tools.zip" -d "$SDK_DIR/cmdline-tools"
    if [ -d "$SDK_DIR/cmdline-tools/cmdline-tools" ] && [ ! -d "$SDK_DIR/cmdline-tools/latest" ]; then
      mv "$SDK_DIR/cmdline-tools/cmdline-tools" "$SDK_DIR/cmdline-tools/latest"
    fi
  fi
fi
export ANDROID_HOME="$(to_native_path "$SDK_DIR")"
SDKMANAGER="$SDK_DIR/cmdline-tools/latest/bin/sdkmanager"
[ -x "$SDKMANAGER" ] || die "找不到 sdkmanager：$SDKMANAGER"
# 平台和构建工具用 Expo SDK 58 的默认值（compileSdk 37 / build-tools 37.0.0，与 docker/Dockerfile 的 apk 阶段一致）。
# build-tools 36.0.0 也要装：没显式指定 buildToolsVersion 的原生模块按 AGP 的默认值 36.0.0 走，缺了报
# 「Failed to find Build Tools revision 36.0.0」。缺了不装的话，编的时候 AGP 会自己上 dl.google.com 下载，连不上就失败
if [ ! -d "$SDK_DIR/platforms/android-37.0" ] || [ ! -d "$SDK_DIR/build-tools/37.0.0" ] || [ ! -d "$SDK_DIR/build-tools/36.0.0" ]; then
  log "sdkmanager 安装 platform-tools / platforms;android-37.0 / build-tools;37.0.0 / build-tools;36.0.0（自动接受许可）…"
  yes | "$SDKMANAGER" --licenses > /dev/null 2>&1 || true
  "$SDKMANAGER" "platform-tools" "platforms;android-37.0" "build-tools;37.0.0" "build-tools;36.0.0" > /dev/null 2>&1 \
    || "$SDKMANAGER" "platform-tools" "platforms;android-37.0" "build-tools;37.0.0" "build-tools;36.0.0"
fi
log "Android SDK：$SDK_DIR"

# ── 3. npm deps (mobile) ─────────────────────
(cd "$MOBILE_DIR" && npm install --no-audit --no-fund | tail -1)

# ── 4. 站点地址注入 + 本地配置 ────────────────
# 站点的完整访问地址写进 App 默认配置（用户仍可在 App 内「服务器设置」改）。
# APP_SITE_URL 形如 https://live.example.com；兼容旧变量 APP_API_HOST（只有主机名 / IP:端口）。
APP_SITE_URL="${APP_SITE_URL:-}"
if [ -z "$APP_SITE_URL" ] && [ -n "${APP_API_HOST:-}" ]; then
  case "$APP_API_HOST" in
    http://*|https://*) APP_SITE_URL="${APP_API_HOST%/}" ;;
    *) APP_SITE_URL="http://$APP_API_HOST" ;;
  esac
fi
APP_SITE_URL="${APP_SITE_URL%/}"
if [ -n "$APP_SITE_URL" ]; then
  printf '%s' "$APP_SITE_URL" | grep -qE '^https?://[A-Za-z0-9.-]+(:[0-9]+)?$' \
    || die "APP_SITE_URL 格式不对：「$APP_SITE_URL」应形如 https://live.example.com（不带路径）"
fi
inject_site_url() {
  [ -n "$APP_SITE_URL" ] || return 0
  sed_i "s|^const MANUAL_HOST = .*|const MANUAL_HOST = \"${APP_SITE_URL}\";|" "$MOBILE_DIR/src/config.ts"
}
# Gradle 用固定路径的 JDK 17，不要让它自己再去下载别的 JDK（先删掉旧的本机路径，再写当前环境的）
write_gradle_props() {
  local gp="$MOBILE_DIR/android/gradle.properties" jdk
  [ -f "$gp" ] || touch "$gp"
  jdk="$(to_native_path "$JDK_DIR")"
  sed_i '/^org\.gradle\.java\.installations\.paths=/d; /^org\.gradle\.java\.installations\.auto-download=/d' "$gp"
  printf '\norg.gradle.java.installations.paths=%s\norg.gradle.java.installations.auto-download=false\n' "$jdk" >> "$gp"
}
write_local_props() {
  mkdir -p "$MOBILE_DIR/android"
  printf 'sdk.dir=%s\n' "$(to_native_path "$SDK_DIR")" > "$MOBILE_DIR/android/local.properties"
}
# GRADLE_DIST_MIRROR（可选）：Gradle 发行包的镜像前缀，例如 https://mirrors.cloud.tencent.com/gradle ——
# services.gradle.org 连不上时用（国内常见）。不设置就不改。
use_gradle_mirror() {
  local wp="$MOBILE_DIR/android/gradle/wrapper/gradle-wrapper.properties"
  [ -n "${GRADLE_DIST_MIRROR:-}" ] && [ -f "$wp" ] || return 0
  # 整行重写：模板里写的是 https\://services.gradle.org/...（冒号带转义），只替换域名会留下多余的前缀
  sed_i -E "s#^distributionUrl=.*services\.gradle\.org/distributions#distributionUrl=${GRADLE_DIST_MIRROR%/}#" "$wp"
  log "Gradle 发行包改从镜像下载：$(grep '^distributionUrl' "$wp" | cut -d= -f2-)"
}

write_local_props
write_gradle_props
inject_site_url

# ── 5. expo prebuild + fix ───────────────────
(cd "$MOBILE_DIR" && npx expo prebuild --platform android --clean | tail -2)
bash "$MOBILE_DIR/scripts/android-fix.sh" | tail -2
# prebuild --clean 重新生成 android/：本地配置要重写；站点地址要重新注入
write_local_props
write_gradle_props
inject_site_url
# 地址拼接检查：带端口 / HTTPS 域名 / 打包写死的地址，API 与流地址都要拼得对（拼错只有真机才暴露）
CHECK_LOG="$CACHE_DIR/check-config-urls.log"
if (cd "$MOBILE_DIR" && node scripts/check-config-urls.js > "$CHECK_LOG" 2>&1); then
  log "地址拼接检查通过（$(tail -1 "$CHECK_LOG")）"
else
  grep -E '^FAIL' "$CHECK_LOG" >&2 || cat "$CHECK_LOG" >&2
  die "App 地址拼接检查未通过（见上方 FAIL 行）"
fi

# ── 6. gradle assembleRelease ────────────────
# GRADLE_INIT_SCRIPT（可选）：附加一个 Gradle 初始化脚本。国内网络可传 scripts/gradle-mirror.init.gradle，
# 把 Maven 仓库改到阿里云镜像（依赖下载超时 / 被掐断时用）。
use_gradle_mirror   # wrapper 是 prebuild 重新生成的，镜像地址要放在它之后改
GRADLE_ARGS=(assembleRelease --no-daemon -x lint -x ":expo:generateReleaseLintModel")
if [ -n "${GRADLE_INIT_SCRIPT:-}" ]; then GRADLE_ARGS+=(--init-script "$GRADLE_INIT_SCRIPT"); fi
# 完整输出落到日志文件：成功只显示结尾，失败时把 Gradle 的「出了什么错」那一段打出来（只留最后几行的话看不到原因）
GRADLE_LOG="$CACHE_DIR/gradle-last.log"
if (cd "$MOBILE_DIR/android" && ./gradlew "${GRADLE_ARGS[@]}" > "$GRADLE_LOG" 2>&1); then
  tail -3 "$GRADLE_LOG"
else
  sed -n '/^\* What went wrong:/,/^\* Try:/p' "$GRADLE_LOG" | head -60 >&2
  tail -4 "$GRADLE_LOG" >&2
  die "Gradle 构建失败（完整日志：$GRADLE_LOG）"
fi

APK_BUILT="$MOBILE_DIR/android/app/build/outputs/apk/release/app-release.apk"
[ -f "$APK_BUILT" ] || die "APK 未生成（$APK_BUILT）"

# ── 7. publish to web /app page ──────────────
mkdir -p "$OUTPUT_DIR"
cp "$APK_BUILT" "$OUTPUT_DIR/$APK_NAME"
# 前端已经构建过：再放一份到产物目录，正在运行的站点立刻就能下载，不需要重建 / 重启平台
WEB_DIST_DL="$PROJECT_DIR/apps/web/dist/downloads"
if [ -d "$PROJECT_DIR/apps/web/dist" ] && [ "$(cd "$OUTPUT_DIR" && pwd)" != "$(cd "$WEB_DIST_DL" 2>/dev/null && pwd)" ]; then
  mkdir -p "$WEB_DIST_DL"
  cp "$APK_BUILT" "$WEB_DIST_DL/$APK_NAME"
fi
SIZE_MB="$(du -m "$OUTPUT_DIR/$APK_NAME" | cut -f1)"

echo ""
echo "✅ APK 已发布到 web 下载页"
echo "   $OUTPUT_DIR/$APK_NAME (${SIZE_MB} MB)"
if [ -n "$APP_SITE_URL" ]; then echo "   App 默认服务器地址：$APP_SITE_URL"; fi
echo "   手机浏览器访问 http://你的域名/app 下载安装；测试机可用 adb install"
