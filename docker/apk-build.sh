#!/bin/bash
# APK 构建容器入口（镜像 docker/Dockerfile 的 apk 目标）：
#   用镜像里自带的 native-android/ 源码构建正式签名的 release APK，输出到 /out
#   （= 平台的 /app 下载页数据卷）。
#
# 签名密钥由 compose 只读挂载到 /signing，不 COPY 进镜像。
#
# 幂等：App 源码没有变化、且安装包已经在了，就直接退出（几秒）；
# 所以每次 `docker compose up -d --build` 之后都可以放心跑一遍：
#   docker compose --profile apk run --rm --no-deps apk-build
set -euo pipefail
cd /app

hash_inputs() {
  local p
  for p in \
    native-android/app/src \
    native-android/app/libs \
    native-android/app/build.gradle.kts \
    native-android/app/proguard-rules.pro \
    native-android/build.gradle.kts \
    native-android/settings.gradle.kts \
    native-android/gradle.properties \
    native-android/gradle/wrapper/gradle-wrapper.properties \
    native-android/gradlew \
    native-android/gradlew.bat \
    native-android/version.properties; do
    if [ -d "$p" ]; then
      find "$p" -type f -not -path "*/build/*" -not -path "*/.gradle/*" 2>/dev/null | sort
    elif [ -f "$p" ]; then
      printf '%s\n' "$p"
    fi
  done | while IFS= read -r f; do
    printf '%s  ' "$f"
    cat "$f"
  done
  printf 'site=%s\nmirror=%s\n' "${APP_SITE_URL:-}" "${APK_MIRROR:-0}"
}

# APK_MIRROR=1：构建全程走国内镜像（Gradle 发行包 / Maven / npm）——Gradle 发行包（腾讯云）、
# Maven 依赖（阿里云，见 mobile/scripts/gradle-mirror.init.gradle）、npm（npmmirror）。
if [ "${APK_MIRROR:-0}" = "1" ]; then
  export GRADLE_DIST_MIRROR="${GRADLE_DIST_MIRROR:-https://mirrors.cloud.tencent.com/gradle}"
  export GRADLE_INIT_SCRIPT="${GRADLE_INIT_SCRIPT:-/app/mobile/scripts/gradle-mirror.init.gradle}"
  export npm_config_registry="${npm_config_registry:-https://registry.npmmirror.com}"
  echo "[apk] 使用国内镜像：Gradle 发行包 ${GRADLE_DIST_MIRROR} / Maven 阿里云 / npm ${npm_config_registry}"
fi

# 上一次构建被中途打断时 Gradle 可能留下锁文件；缓存目录只给这个一次性任务用，清掉安全。
clear_stale_gradle_locks() {
  local caches="${GRADLE_USER_HOME:-$HOME/.gradle}/caches" n
  [ -d "$caches" ] || return 0
  n="$(find "$caches" -type f -name '*.lock' 2>/dev/null | wc -l)"
  [ "$n" -gt 0 ] || return 0
  find "$caches" -type f -name '*.lock' -delete 2>/dev/null || true
  echo "[apk] 已清理 Gradle 缓存里的 ${n} 个锁文件（上次构建若被中断，残留的锁会让这次卡在 Timeout waiting to lock）"
}
clear_stale_gradle_locks

HASH="$(hash_inputs | md5sum | cut -d' ' -f1)"
VERSION="$(grep -m1 -E '^versionName=' native-android/version.properties | cut -d= -f2- | tr -d '\r' | tr -d '[:space:]')"
[ -n "$VERSION" ] || { echo "[apk] native-android/version.properties 缺少 versionName" >&2; exit 1; }
OUT="${APK_OUTPUT_DIR:-/out}"
APK="$OUT/dxg_v${VERSION}.apk"
mkdir -p "$OUT"

if [ -f "$APK" ] && [ "$(cat "$OUT/.apk-source-hash" 2>/dev/null || true)" = "$HASH" ]; then
  echo "[apk] App 源码无变化，$(basename "$APK") 已是最新，跳过构建"
  exit 0
fi

if [ ! -f /signing/keystore.properties ]; then
  echo "[apk] 缺少 /signing/keystore.properties：请把正式签名配置和 keystore 放入宿主机的 signing/ 目录" >&2
  exit 1
fi

echo "[apk] 开始构建原生 dxg_v${VERSION}.apk（首次要下载 Gradle 依赖，约 10~30 分钟）…"
APP_BUILD_TARGET=native bash mobile/scripts/build-apk.sh

echo "$HASH" > "$OUT/.apk-source-hash"
echo "[apk] 完成：$APK"
