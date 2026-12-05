#!/bin/bash
# APK 构建容器入口（镜像 docker/Dockerfile 的 apk 目标）：
#   用镜像里自带的 mobile/ 源码构建 release APK，输出到 /out（= 平台的 /app 下载页数据卷）。
#
# 幂等：App 源码没有变化、且安装包已经在了，就直接退出（几秒）；
# 所以每次 `docker compose up -d --build` 之后都可以放心跑一遍：
#   docker compose run --rm apk-build
set -euo pipefail
cd /app

# 只哈希「输入」；构建脚本会改写 config.ts 里「构建期默认地址」那一行，哈希前先归一。
# 写进 App 的默认站点地址（APP_SITE_URL）也算输入：之后补了域名，要重新出包
hash_inputs() {
  find mobile/src mobile/scripts mobile/app.json mobile/package.json mobile/index.ts mobile/App.tsx \
    -type f -not -path "*/node_modules/*" 2>/dev/null | sort | while IFS= read -r f; do
    printf '%s  ' "$f"
    if [ "$f" = "mobile/src/config.ts" ]; then
      sed 's|^const MANUAL_HOST = .*|const MANUAL_HOST = "";|' "$f"
    else
      cat "$f"
    fi
  done
  printf 'site=%s\nmirror=%s\n' "${APP_SITE_URL:-}" "${APK_MIRROR:-0}"
}

# APK_MIRROR=1：构建全程走国内镜像（.env 里配置）——Gradle 发行包（腾讯云）、Maven 依赖（阿里云，见
# mobile/scripts/gradle-mirror.init.gradle）、npm（npmmirror）。国内服务器 / 本机 Docker Desktop 上
# services.gradle.org、plugins.gradle.org 直连经常超时或被掐断，开着能省很多事。
if [ "${APK_MIRROR:-0}" = "1" ]; then
  export GRADLE_DIST_MIRROR="${GRADLE_DIST_MIRROR:-https://mirrors.cloud.tencent.com/gradle}"
  export GRADLE_INIT_SCRIPT="${GRADLE_INIT_SCRIPT:-/app/mobile/scripts/gradle-mirror.init.gradle}"
  export npm_config_registry="${npm_config_registry:-https://registry.npmmirror.com}"
  echo "[apk] 使用国内镜像：Gradle 发行包 ${GRADLE_DIST_MIRROR} / Maven 阿里云 / npm ${npm_config_registry}"
fi

# 上一次构建被中途打断（Ctrl+C、内存超限被杀、机器重启）时，Gradle 守护进程来不及释放 Gradle 缓存目录里的锁文件，
# 之后每次构建都会卡在「Timeout waiting to lock …」上失败。同一时间只会有一个构建容器（容器名是固定的），
# 所以启动时把缓存目录里的锁文件清掉是安全的（正常退出后 Gradle 本来也会留下一批锁文件，删掉会自动重建）。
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
VERSION="$(node -e 'console.log(require("/app/mobile/app.json").expo.version)')"
OUT="${APK_OUTPUT_DIR:-/out}"
APK="$OUT/dxg_v${VERSION}.apk"
mkdir -p "$OUT"

if [ -f "$APK" ] && [ "$(cat "$OUT/.apk-source-hash" 2>/dev/null || true)" = "$HASH" ]; then
  echo "[apk] App 源码无变化，$(basename "$APK") 已是最新，跳过构建"
  exit 0
fi

echo "[apk] 开始构建 dxg_v${VERSION}.apk（首次要下载 Gradle 依赖，约 10~30 分钟）…"
bash mobile/scripts/build-apk.sh

echo "$HASH" > "$OUT/.apk-source-hash"
echo "[apk] 完成：$APK"
