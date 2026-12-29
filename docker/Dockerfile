# ============================================================
# 大西瓜直播 — Docker 镜像（构建上下文 = 仓库根目录，见 .dockerignore）
#
#   app  （默认目标）平台服务 + 流服务器 MediaMTX + 录播 Worker（一个容器、三个进程）
#   sync         聚合站同步机器人 = app + Chromium + Xvfb
#   apk          Android APK 构建环境 = JDK 17 + Android SDK（含 NDK）+ Node 22
#   caddy        官方 Caddy + 按环境变量生成 Caddyfile 的入口脚本
#
# 用法见 docker-compose.yml 与 docs/部署指南.md。
#
# 构建参数 APT_MIRROR（可选）：apt 换源。默认用官方源；官方源连不上 / 很慢时（国内服务器常见），
# 在 .env 里加一行  APT_MIRROR=mirrors.tuna.tsinghua.edu.cn  （或 mirrors.aliyun.com），重新构建即可。
# 下面每个要用 apt 的阶段都先执行这一段换源（官方 Debian / Ubuntu 镜像的地址都在 sources.list.d/*.sources 里）：
#   if [ -n "$APT_MIRROR" ]; then find /etc/apt -type f \( -name '*.sources' -o -name 'sources.list' \) \
#     -exec sed -i -E "s#(https?://)(archive\.ubuntu\.com|security\.ubuntu\.com|deb\.debian\.org)#\1${APT_MIRROR}#g" {} + ; fi
# apt 一律带重试：镜像源偶发 502 / 连接中断时自动再试，而不是让整个构建失败
# ============================================================

ARG APT_MIRROR=

# ── build：安装全部依赖（含 devDependencies：构建要用 TypeScript，dotenv / puppeteer-core 也登记在 dev 里）
# 注意：这一层不能设 NODE_ENV=production，否则 pnpm 会跳过 devDependencies ──
FROM node:22-bookworm-slim AS build
ARG APT_MIRROR
ENV PNPM_HOME=/pnpm \
    PATH=$PNPM_HOME:$PATH
RUN if [ -n "$APT_MIRROR" ]; then \
      find /etc/apt -type f \( -name '*.sources' -o -name 'sources.list' \) \
        -exec sed -i -E "s#(https?://)(archive\.ubuntu\.com|security\.ubuntu\.com|deb\.debian\.org)#\1${APT_MIRROR}#g" {} + ; \
    fi \
 && apt-get -o Acquire::Retries=5 update \
 && apt-get -o Acquire::Retries=5 install -y --no-install-recommends ca-certificates curl tzdata python3 \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json ./
# pnpm 版本跟仓库 package.json 的 packageManager 字段走（pnpm 11 要求 Node >= 22.13）
RUN npm install -g "pnpm@$(node -p "require('/app/package.json').packageManager.split('@')[1]")"

# 先拷清单再装依赖：源码变动不会让依赖层失效
COPY pnpm-workspace.yaml pnpm-lock.yaml .npmrc tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
COPY apps/worker/package.json apps/worker/
# 内容寻址存储（.pnpm-store）与 node_modules 里是同一批文件的硬链接：删掉存储目录不丢数据，镜像小一半
RUN pnpm install --frozen-lockfile \
 && rm -rf .pnpm-store

COPY packages ./packages
COPY apps ./apps
RUN pnpm build

# ── runtime：Node 22 + ffmpeg（app 与 sync 的公共底座）──
# ffprobe 在 Debian 的 ffmpeg 包里（/usr/bin/ffprobe），后台上传视频的格式探测用它。
# 单独成一个阶段：后面装 Chromium 的那一层就不会因为改了代码而失效（否则每次升级都要重新下载几百 MB）
FROM node:22-bookworm-slim AS runtime
ARG APT_MIRROR
ENV NODE_ENV=production \
    TZ=Asia/Shanghai
RUN if [ -n "$APT_MIRROR" ]; then \
      find /etc/apt -type f \( -name '*.sources' -o -name 'sources.list' \) \
        -exec sed -i -E "s#(https?://)(archive\.ubuntu\.com|security\.ubuntu\.com|deb\.debian\.org)#\1${APT_MIRROR}#g" {} + ; \
    fi \
 && apt-get -o Acquire::Retries=5 update \
 && apt-get -o Acquire::Retries=5 install -y --no-install-recommends ca-certificates curl ffmpeg tzdata \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app

# ── app：平台服务 + 录播 Worker + 流服务器 MediaMTX ──
# 这三个进程跑在同一个容器里（见 docker/supervisor.mjs）：
# 它们必须共用网络命名空间（互相都走 127.0.0.1，流鉴权信任本机回环），拆成多个容器会有启动顺序问题。
FROM runtime AS app
COPY --from=build /app /app

# 流服务器：直接取官方镜像里的可执行文件；配置用仓库里的 infra/mediamtx.yml（与裸机部署同一份，个别项用环境变量覆盖）
COPY --from=bluenviron/mediamtx:1.21.4 /mediamtx /usr/local/bin/mediamtx
COPY infra/mediamtx.yml /etc/mediamtx/mediamtx.yml
# 本地支付接口（易支付回调）：由 supervisor 在 LOCALPAY_* 配好时随平台服务一起拉起
COPY services/pay-local-api /app/services/pay-local-api

# 数据目录：由数据卷挂载；先建好并归属 node 用户，新数据卷初始化时才会带着正确的属主
#   /app/recordings                      录播文件
#   /app/videos                          后台上传的视频（分片 / 原文件 / 成品 / 封面）
#   /app/apps/server/uploads             后台上传的收款码 / 客服二维码
#   /app/apps/web/dist/downloads         /app 页提供的 APK
#   /app/logs                            同步机器人的 Chrome profile 与快照
# 上传的视频默认存在 ./videos（相对服务工作目录）：compose 用 VOD_DIR=/app/videos 指到这里
RUN mkdir -p /app/recordings /app/videos /app/apps/server/uploads/qr /app/apps/web/dist/downloads /app/logs /app/services/pay-local-api/data \
 && chown -R node:node /app/recordings /app/videos /app/apps/server/uploads /app/apps/web/dist/downloads /app/logs /app/services/pay-local-api/data
COPY docker/supervisor.mjs /usr/local/bin/dxg-supervisor
RUN chmod 755 /usr/local/bin/dxg-supervisor /usr/local/bin/mediamtx
USER node
# 3000 平台（只给 Caddy 用）；1935 RTMP 推流；8889 WebRTC 信令 + 8189 ICE 媒体（按 WEBRTC_PORT 对外发布）
EXPOSE 3000 1935 8889 8189/udp
# 容器编排的健康检查：平台 /api/health + 流服务器控制接口都正常才算健康
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
  CMD ["node", "-e", "Promise.all([fetch('http://127.0.0.1:3000/api/health').then(r => r.json()), fetch('http://127.0.0.1:19997/v3/paths/list').then(r => { if (!r.ok) throw new Error('mtx'); })]).then(([h]) => process.exit(h.code === 0 ? 0 : 1)).catch(() => process.exit(1))"]
ENTRYPOINT ["node", "/usr/local/bin/dxg-supervisor"]
CMD []

# ── sync-deps：runtime + Chromium + Xvfb（聚合站同步机器人要用的浏览器）──
# 在拷贝应用之前装：这一层只在基础镜像更新时才重新下载，改代码不受影响
# Chrome 以「有头」模式跑在 Xvfb 虚拟屏幕里才能通过站点的人机验证
# xauth：xvfb-run 依赖它（缺了会报 "xauth command not found" 直接退出）
FROM runtime AS sync-deps
ARG APT_MIRROR
RUN if [ -n "$APT_MIRROR" ]; then \
      find /etc/apt -type f \( -name '*.sources' -o -name 'sources.list' \) \
        -exec sed -i -E "s#(https?://)(archive\.ubuntu\.com|security\.ubuntu\.com|deb\.debian\.org)#\1${APT_MIRROR}#g" {} + ; \
    fi \
 && apt-get -o Acquire::Retries=5 update \
 && apt-get -o Acquire::Retries=5 install -y --no-install-recommends chromium xvfb xauth fonts-noto-cjk fonts-liberation \
 && rm -rf /var/lib/apt/lists/*
ENV CHROME_PATH=/usr/bin/chromium \
    CHROME_NO_SANDBOX=1

# ── sync：聚合站同步机器人 = app + Chromium ──
# （这个阶段不带 app 的健康检查：它探测的 3000 端口在这里没人监听）
FROM sync-deps AS sync
COPY --from=app /app /app
COPY docker/sync-entrypoint.sh /usr/local/bin/dxg-sync-entrypoint
RUN chmod 755 /usr/local/bin/dxg-sync-entrypoint
USER node
WORKDIR /app
ENTRYPOINT ["/usr/local/bin/dxg-sync-entrypoint"]
CMD []

# ── apk：Android APK 构建环境（JDK 17 + Android SDK + Node 22）──
# 由 `docker compose run --rm apk-build` 使用；Gradle 缓存挂到数据卷，依赖只下一次。
# 顺序：系统包 → Android SDK（体积大、版本固定，放前面才不会被后面的改动连累重新下载）→ Node（放最后，
# 装错了立刻报错）。构建脚本 build-apk.sh 会直接复用这里预装的 JDK / SDK，不再自己下载。
FROM ubuntu:24.04 AS apk
ARG APT_MIRROR
ENV DEBIAN_FRONTEND=noninteractive \
    LANG=C.UTF-8 \
    LC_ALL=C.UTF-8 \
    TZ=Asia/Shanghai
RUN if [ -n "$APT_MIRROR" ]; then \
      find /etc/apt -type f \( -name '*.sources' -o -name 'sources.list' \) \
        -exec sed -i -E "s#(https?://)(archive\.ubuntu\.com|security\.ubuntu\.com|deb\.debian\.org)#\1${APT_MIRROR}#g" {} + ; \
    fi \
 && apt-get -o Acquire::Retries=5 update \
 && apt-get -o Acquire::Retries=5 install -y --no-install-recommends \
      ca-certificates curl git unzip xz-utils python3 tzdata openjdk-17-jdk-headless \
 && rm -rf /var/lib/apt/lists/*
ENV JAVA_HOME=/usr/lib/jvm/java-17-openjdk-amd64 \
    ANDROID_HOME=/opt/android-sdk \
    TOOLCHAIN_CACHE=/toolchain \
    PATH=/opt/android-sdk/cmdline-tools/latest/bin:/opt/android-sdk/platform-tools:$PATH
# SDK 组件版本与 mobile/scripts/build-apk.sh、android-fix.sh 里的一致（NDK 28.2.13676358）。
# 平台和构建工具是 Expo SDK 58 的默认值（compileSdk 37 / build-tools 37.0.0，见 expo 的 ExpoRootProjectPlugin）；
# build-tools 36.0.0 也要装——没显式指定 buildToolsVersion 的原生模块（如 react-native-safe-area-context）
# 按 AGP 的默认值 36.0.0 走，缺了报「Failed to find Build Tools revision 36.0.0」。
# 必须预装：缺了的话 AGP 会自己上 dl.google.com 下载，连不上就报上面这类错
RUN mkdir -p "${ANDROID_HOME}/cmdline-tools" \
 && curl -fsSL --retry 5 --retry-delay 5 -o /tmp/clt.zip \
      https://dl.google.com/android/repository/commandlinetools-linux-11076708_latest.zip \
 && unzip -q /tmp/clt.zip -d "${ANDROID_HOME}/cmdline-tools" \
 && mv "${ANDROID_HOME}/cmdline-tools/cmdline-tools" "${ANDROID_HOME}/cmdline-tools/latest" \
 && rm -f /tmp/clt.zip \
 && (yes | sdkmanager --licenses > /dev/null 2>&1 || true) \
 && sdkmanager "platform-tools" "platforms;android-37.0" "build-tools;37.0.0" "build-tools;36.0.0" "ndk;28.2.13676358" "cmake;3.22.1"
# Node 22（与项目一致：Expo 58 / React Native 0.88 要求 ^22.13）：直接取官方 node:22 镜像里的，和平台运行时同一个版本，
# 不用再联网下载。以前走 NodeSource 的 apt 源：国内网络下经常连不上，它的安装脚本连不上时不报错退出，
# 结果装成 Ubuntu 自带的 Node 18（全靠最后那行版本检查才拦住）。
COPY --from=node:22-bookworm-slim /usr/local/bin/node /usr/local/bin/node
COPY --from=node:22-bookworm-slim /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
 && ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx \
 && node -e "if (process.versions.node.split('.')[0] !== '22') { console.error('Node 版本不对：' + process.version + '（应为 22）'); process.exit(1); }" \
 && npm -v
WORKDIR /app
# 旧 RN 工程保留给 build-apk.sh 的移动端分支；一键部署默认走 native-android。
COPY mobile ./mobile
COPY native-android ./native-android
COPY docker/apk-build.sh /usr/local/bin/dxg-apk-build
RUN chmod 755 /usr/local/bin/dxg-apk-build
ENTRYPOINT ["/usr/local/bin/dxg-apk-build"]

# ── caddy：官方镜像 + 按环境变量生成 Caddyfile 的入口脚本 ──
FROM caddy:2-alpine AS caddy
COPY docker/caddy-entrypoint.sh /entrypoint.sh
RUN chmod 755 /entrypoint.sh
