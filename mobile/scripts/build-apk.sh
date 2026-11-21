#!/usr/bin/env bash
# ============================================================
# 大西瓜直播 — Android APK build script (auto-prepare toolchain, Linux/mac)
#
# Usage (project root):
#   bash mobile/scripts/build-apk.sh
#
# Idempotent: auto-downloads JDK 17 (Tsinghua mirror) + Android
# cmdline-tools/sdk components if missing, then builds release APK and
# publishes it to the web /app download page (apps/web/public/downloads/).
# ============================================================
set -euo pipefail

PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
MOBILE_DIR="$PROJECT_DIR/mobile"
CACHE_DIR="${TOOLCHAIN_CACHE:-$PROJECT_DIR/.toolchain}"
APP_VERSION="$(node -e "console.log(require('$MOBILE_DIR/app.json').expo.version)" 2>/dev/null || echo "1.1.0")"
APK_NAME="dxg_v${APP_VERSION}.apk"

echo "── 1. JDK 17 ────────────────────────────────"
JDK_DIR="$CACHE_DIR/Java/jdk-17.0.21+9"
if [ ! -x "$JDK_DIR/bin/java" ]; then
  echo "   downloading Temurin 17 (Tsinghua mirror)..."
  mkdir -p "$CACHE_DIR/Java"
  curl -fsSL -o "$CACHE_DIR/Java/jdk17.zip" \
    "https://mirrors.tuna.tsinghua.edu.cn/Adoptium/17/jdk/x64/windows/OpenJDK17U-jdk_x64_windows_hotspot_17.0.21_9.zip" \
    || curl -fsSL -o "$CACHE_DIR/Java/jdk17.zip" \
    "https://mirrors.tuna.tsinghua.edu.cn/Adoptium/17/jdk/x64/linux/OpenJDK17U-jdk_x64_linux_hotspot_17.0.21_9.tar.gz"
  case "$CACHE_DIR/Java/jdk17.zip" in
    *.zip) unzip -q -o "$CACHE_DIR/Java/jdk17.zip" -d "$CACHE_DIR/Java" ;;
    *) tar -xzf "$CACHE_DIR/Java/jdk17.zip" -C "$CACHE_DIR/Java" ;;
  esac
fi
export JAVA_HOME="$JDK_DIR"
"$JDK_DIR/bin/java" -version 2>&1 | head -1

echo "── 2. Android SDK ───────────────────────────"
SDK_DIR="$CACHE_DIR/Android/SDK"
export ANDROID_HOME="$SDK_DIR"
if [ ! -x "$SDK_DIR/platform-tools/adb" ] && [ ! -x "$SDK_DIR/platform-tools/adb.exe" ]; then
  mkdir -p "$SDK_DIR/cmdline-tools"
  curl -fsSL -o "$CACHE_DIR/Android/cmdline-tools.zip" \
    "https://dl.google.com/android/repository/commandlinetools-linux-11076708_latest.zip"
  unzip -q -o "$CACHE_DIR/Android/cmdline-tools.zip" -d "$SDK_DIR/cmdline-tools"
  [ -d "$SDK_DIR/cmdline-tools/cmdline-tools" ] && \
    mv "$SDK_DIR/cmdline-tools/cmdline-tools" "$SDK_DIR/cmdline-tools/latest"
fi
SDKMANAGER="$SDK_DIR/cmdline-tools/latest/bin/sdkmanager"
if [ ! -d "$SDK_DIR/platforms/android-36" ] && [ -x "$SDKMANAGER" ]; then
  yes | "$SDKMANAGER" --licenses > /dev/null 2>&1 || true
  "$SDKMANAGER" "platform-tools" "platforms;android-36" "build-tools;36.0.0" > /dev/null 2>&1
fi
echo "   SDK=$SDK_DIR"

echo "── 3. npm deps (mobile) ─────────────────────"
(cd "$MOBILE_DIR" && npm install --no-audit --no-fund | tail -1)

echo "── 4. local.properties + toolchain ──────────"
printf 'sdk.dir=%s\n' "$SDK_DIR" > "$MOBILE_DIR/android/local.properties"
GP="$MOBILE_DIR/android/gradle.properties"
grep -q "installations.paths" "$GP" || \
  printf '\norg.gradle.java.installations.paths=%s\norg.gradle.java.installations.auto-download=false\n' "$JDK_DIR" >> "$GP"

# 服务器域名注入 App 配置（构建时固化 API 地址——APP_API_HOST 环境变量传入，
# 部署环境由 .env 的 APP_BASE_URL 提取域名传入；空 = 保持源码现状开发地址）
if [ -n "${APP_API_HOST:-}" ]; then
  sed -i "s|^const MANUAL_HOST = .*|const MANUAL_HOST = \"$APP_API_HOST\";|" "$MOBILE_DIR/src/config.ts"
  echo "   App API 地址已注入: $APP_API_HOST"
fi

echo "── 5. expo prebuild + fix ───────────────────"
(cd "$MOBILE_DIR" && npx expo prebuild --platform android --clean | tail -2)
bash "$MOBILE_DIR/scripts/android-fix.sh" | tail -2
# prebuild --clean 重新生成 android/，local.properties/toolchain 路径重写
printf 'sdk.dir=%s\n' "$SDK_DIR" > "$MOBILE_DIR/android/local.properties"
grep -q "installations.paths" "$GP" || \
  printf '\norg.gradle.java.installations.paths=%s\norg.gradle.java.installations.auto-download=false\n' "$JDK_DIR" >> "$GP"
# 域名注入在 prebuild --clean 之后重做（prebuild 会还原 src/config.ts）
if [ -n "${APP_API_HOST:-}" ]; then
  sed -i "s|^const MANUAL_HOST = .*|const MANUAL_HOST = \"$APP_API_HOST\";|" "$MOBILE_DIR/src/config.ts"
fi

echo "── 6. gradle assembleRelease ────────────────"
(cd "$MOBILE_DIR/android" && ./gradlew assembleRelease --no-daemon -x lint -x ":expo:generateReleaseLintModel" | tail -3)

APK_BUILT="$MOBILE_DIR/android/app/build/outputs/apk/release/app-release.apk"
[ -f "$APK_BUILT" ] || { echo "❌ APK not produced"; exit 1; }

echo "── 7. publish to web /app page ──────────────"
mkdir -p "$PROJECT_DIR/apps/web/public/downloads"
cp "$APK_BUILT" "$PROJECT_DIR/apps/web/public/downloads/$APK_NAME"
SIZE_MB=$(du -m "$PROJECT_DIR/apps/web/public/downloads/$APK_NAME" | cut -f1)

echo ""
echo "✅ APK 已发布到 web 下载页"
echo "   apps/web/public/downloads/$APK_NAME (${SIZE_MB} MB)"
echo "   手机浏览器访问 http://你的域名/app 下载安装；测试机可用 adb install"
