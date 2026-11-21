# StarLive 部署手册

面向运维与接盘开发。按本文顺序执行即可在一台新机器上完成部署、推流验证与反向代理配置。

- 项目根目录：`live-platform/`（下文所有命令默认在此目录执行）
- 架构：NestJS 单端口同时提供 Web 静态资源、`/api`、`/socket.io`、`/hls` 反向代理；媒体层为自托管 MediaMTX
- 业务库：MySQL（用户、房间、钱包、订单等 11 张表）；实时态：Redis；录制文件：本地磁盘

---

## 1. 部署拓扑

```
主播 OBS ──RTMP :1935──► MediaMTX ──HLS :8888──► NestJS :3000 /hls 反代 ──► 浏览器 hls.js
                            │
                            ├── WebRTC :8889（可选，低延迟）
                            └── API :9997 ◄── NestJS 查询/删除推流路径

浏览器 ──HTTP :3000──► NestJS
                         ├── /            前端构建产物（apps/web/dist）
                         ├── /api         REST
                         ├── /socket.io   WebSocket（弹幕/礼物/在线人数）
                         └── /hls         反代 MediaMTX HLS

NestJS ──► MySQL :3306（业务数据）
       ──► Redis  :6379（会话/在线态/缓存/功能开关）
```

生产环境建议在 3000 前放 Nginx 终止 TLS；1935 直接暴露给主播；6379、3306、9997 只监听本机。

---

## 2. 版本与端口

### 2.1 版本要求

| 组件 | 要求 | 本机实测 | 校验命令 |
|---|---|---|---|
| Node.js | ≥ 22.13 | v22.23.2 | `node -v` |
| pnpm | 11.x（锁定 11.17.0） | 11.17.0 | `pnpm -v` |
| Redis | 7 或 8 | 8.10.3 | `redis-server --version` |
| MySQL | 8.0 及以上（schema 使用 `utf8mb4_0900_ai_ci`） | 26.10.0 | `mysql --version` |
| MediaMTX | 1.11.3（仓库自带二进制） | v1.11.3 | `./infra/bin/mediamtx --version` |
| FFmpeg | 系统安装，支持 libx264/aac | 9.0.1 | `ffmpeg -version` |

> **不要混用 billd 那套 Node 20 / pnpm 10 环境。** 仓库 `package.json` 声明 `packageManager: pnpm@11.17.0`，lockfile 为 pnpm 9.0 格式；Node 20 不满足 Node ≥22.13 的运行要求。用 pnpm 10 与 Node 20 安装/构建会偏离锁定环境，出现问题先切回 Node 22 + pnpm 11.17.0 再复现。

### 2.2 端口清单

| 端口 | 协议 | 用途 | 暴露范围 |
|---|---|---|---|
| 3000 | TCP | NestJS：Web + `/api` + `/socket.io` + `/hls` 反代 | 对外（经 Nginx） |
| 6379 | TCP | Redis | 仅本机 |
| 3306 | TCP | MySQL | 仅本机 |
| 1935 | TCP | RTMP 推流入口 | 对主播开放 |
| 8888 | TCP | MediaMTX HLS | 可只走 3000 反代，不直接对外 |
| 8889 | TCP | MediaMTX WebRTC 信令（HTTP/WHEP） | 使用 WebRTC 时对外 |
| 8189 | UDP | MediaMTX WebRTC ICE（默认） | 使用 WebRTC 时对外 |
| 9997 | TCP | MediaMTX REST API | 仅本机 |
| 8554 | TCP | RTSP（MediaMTX 默认开启，本项目未使用） | 不需要则防火墙关闭 |
| 8890 | UDP | SRT（MediaMTX 默认开启，备用） | 不需要则防火墙关闭 |

---

## 3. 目录约定

```
live-platform/
├── .env                        # 运行时配置（不入库）
├── apps/
│   ├── server/
│   │   ├── db/schema.sql       # MySQL 建库建表（11 张表）
│   │   ├── scripts/            # Redis → MySQL 历史数据迁移
│   │   ├── src/                # NestJS 源码
│   │   └── dist/main.js        # 后端构建产物（启动入口）
│   └── web/dist/               # 前端构建产物（由 NestJS 托管）
├── infra/
│   ├── bin/mediamtx            # MediaMTX 1.11.3 二进制
│   ├── mediamtx.yml            # MediaMTX 配置
│   └── docker-compose.yml      # 容器编排参考（见 9.7）
├── packages/shared/            # 前后端共享类型/事件名（必须先构建）
└── recordings/                 # 录制输出（RECORDING_DIR）
```

---

## 4. 首次部署

### 4.1 安装基础依赖

macOS：

```bash
brew install node@22 redis mysql ffmpeg
brew link --overwrite node@22      # 让 node 指向 22.x
npm install -g pnpm@11.17.0
```

Debian / Ubuntu：

```bash
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt install -y nodejs redis-server mysql-server ffmpeg
sudo npm install -g pnpm@11.17.0
```

确认版本：

```bash
node -v          # v22.x（≥22.13）
pnpm -v          # 11.x
redis-server --version
mysql --version
ffmpeg -version
```

### 4.2 拉取代码并安装依赖

```bash
cd /path/to/live-platform
pnpm install --frozen-lockfile
```

只使用 pnpm。仓库内 `pnpm-lock.yaml` 与 `pnpm-workspace.yaml` 是唯一依赖来源，不要执行 `npm install` 或 `yarn`。

### 4.3 初始化 MySQL

```bash
# root 无密码（本机默认）
mysql -uroot < apps/server/db/schema.sql

# root 有密码时
mysql -uroot -p < apps/server/db/schema.sql
```

校验：应看到 11 张表。

```bash
mysql -uroot -e "USE starlive; SHOW TABLES;"
```

预期输出：

```
follows
gifts
moderation_logs
payment_orders
roles
rooms
system_config
users
wallet_transactions
wallets
withdrawals
```

`schema.sql` 自带 `CREATE DATABASE IF NOT EXISTS starlive` 与 `CREATE TABLE IF NOT EXISTS`，可重复执行；它**不包含字段变更（ALTER）**，后续版本若改表结构需手工执行对应 SQL。

数据库连接默认值：`127.0.0.1:3306`、用户 `root`、空密码、库名 `starlive`。与默认值不同时，在 `.env` 里配置（见 4.4）。

### 4.4 配置 `.env`

`.env` 放在项目根目录（NestJS 通过 `dotenv` 从进程工作目录读取，所以必须从项目根启动）。

```bash
cp .env.example .env
openssl rand -hex 32        # 生成 JWT_SECRET，把输出填进 .env
```

生产可用的最小配置：

```bash
NODE_ENV=production
PORT=3000
HOST=0.0.0.0
APP_BASE_URL=https://live.example.com

REDIS_URL=redis://127.0.0.1:6379
JWT_SECRET=替换为 openssl rand -hex 32 的输出

STREAM_PROVIDER=selfhosted
MEDIAMTX_API=http://127.0.0.1:9997
MEDIAMTX_AUTH_HOOK=http://127.0.0.1:3000/api/stream/hook
HLS_PROXY_TARGET=http://127.0.0.1:8888

FFMPEG_PATH=ffmpeg
RECORDING_DIR=./recordings

MYSQL_URL=mysql://root@127.0.0.1:3306/starlive
# 或者用分项配置（二者等价，MYSQL_URL 优先）：
# MYSQL_HOST=127.0.0.1
# MYSQL_PORT=3306
# MYSQL_USER=root
# MYSQL_PASSWORD=
# MYSQL_DATABASE=starlive

PAYMENT_MOCK_ENABLED=false
```

变量说明：

| 变量 | 必填 | 默认值 | 说明 |
|---|---|---|---|
| `NODE_ENV` | 是 | — | 生产填 `production` |
| `PORT` | 否 | `3000` | HTTP 监听端口 |
| `HOST` | 否 | `0.0.0.0` | 监听地址；仅本机访问填 `127.0.0.1` |
| `APP_BASE_URL` | 是 | `http://localhost:3000` | 对外访问地址。决定 `playbackUrl` 的域名；以 `https://` 开头时会话 Cookie 自动带 `Secure` |
| `REDIS_URL` | 是 | `redis://localhost:6379` | 支持 `redis://:密码@host:6379`、TLS 用 `rediss://` |
| `JWT_SECRET` | 是 | `dev-secret-change-me` | 会话签名密钥，生产必须替换为 32 字节随机值 |
| `STREAM_PROVIDER` | 是 | `selfhosted` | 自托管填 `selfhosted` |
| `MEDIAMTX_API` | 是 | `http://localhost:9997` | 后端查询/删除推流路径 |
| `MEDIAMTX_AUTH_HOOK` | 是 | `http://localhost:3000/api/stream/hook` | 需与 `infra/mediamtx.yml` 的 `authHTTPAddress` 一致 |
| `HLS_PROXY_TARGET` | 是 | `http://localhost:8888` | 3000 端口 `/hls` 的转发目标 |
| `FFMPEG_PATH` | 否 | `ffmpeg` | FFmpeg 可执行文件路径 |
| `RECORDING_DIR` | 否 | `./recordings` | 录制输出目录，需可写 |
| `MYSQL_URL` | 二选一 | — | 形如 `mysql://user:password@host:3306/starlive` |
| `MYSQL_HOST/PORT/USER/PASSWORD/DATABASE` | 二选一 | `127.0.0.1/3306/root/空/starlive` | `MYSQL_URL` 未设置时生效 |
| `PAYMENT_MOCK_ENABLED` | 是 | 非生产环境为 `true` | **生产必须 `false`**，否则 mock 网关可免费加币 |

可选覆盖项（按需）：

| 变量 | 默认值 | 说明 |
|---|---|---|
| `WEBRTC_BASE_URL` | `http://localhost:8889` | 房间接口返回的 `whepUrl` 前缀；生产改成 `https://live.example.com/webrtc` 或 `https://live.example.com:8889` |
| `SESSION_TTL` | `604800` | 会话有效期（秒） |
| `COOKIE_SAMESITE` | `lax` | 前后端跨站部署时设 `none`（要求 HTTPS） |
| `COOKIE_SECURE` | 空 | 设 `true` 强制 Cookie 仅 HTTPS |
| `ADMIN_USER_IDS` | 空 | 逗号分隔的用户 ID，强制授予超管（忘记管理员密码时的兜底） |
| `MYSQL_POOL_SIZE` | `10` | MySQL 连接池上限 |
| `WEB_DIST` | 空（用 `apps/web/dist`） | 前端产物目录 |
| `TRANSCODE_PROFILE` | `high` | 外部源转码档位：`high`=veryfast+1080p+30fps（画质帧率优先，**默认**）；`low`=ultrafast+720p+25fps（单路约 43% CPU，低配机省 CPU 时手动设）；`copy`=不转码直拷（仅无 B 帧源，B站禁用） |
| `TRANSCODE_FPS` | `25` | 转码目标帧率（high 档用 30；服务器可再调高，如 60） |
| `TRANSCODE_HEIGHT` | `720` | 转码目标高度像素（自定义档位用；low=720 / high=1080） |
| `IMPORT_CONCURRENCY` | 未设 → CPU 自适应 | 一键遍历（虎牙/斗鱼/抖音/B站）同时接入的房间数上限。**默认按部署机器 CPU 动态计算，不硬编码低性能**：`并发 = max(2, floor(CPU核数 × 0.5))`（单路转码约 0.5 核）。优先级：`IMPORT_CONCURRENCY` > 兼容旧名 `BILI_IMPORT_CONCURRENCY` > CPU 自适应。本机 8 核 → 4；16 核服务器 → 8 |
| `MAX_TOTAL_PULLS` | 未设 → CPU 自适应 | 活跃拉流总量熔断（转码常驻进程累积上限）。**默认按 CPU 动态计算**：`总量 = max(8, CPU核数 × 2)`（每路常驻约 0.5 核，留 2 倍余量）。候选多于熔断额度时自动排队分批拉完（不丢候选），而非截断。本机 8 核 → 16；16 核服务器 → 32。实测 8 核机 20 路 → Load 200+，勿超配 |

**一键遍历并发公式（external/import-platforms.ts）**：
- 单路转码约 0.5 核 → `IMPORT_CONCURRENCY` 默认 `max(2, floor(cores × 0.5))`；
- 常驻拉流累积 → `MAX_TOTAL_PULLS` 默认 `max(8, cores × 2)`；
- 容量不足时遍历任务保持 running 并每 2s 轮询拉流槽位，候选队列分批消化，最终全部处理完（或按失败计）；
- 两项 env 均可显式覆盖自适应值（部署在共享主机/容器限核时建议手动设小）。

> 业务配置（站点信息、OAuth、支付网关、功能开关、经济参数、公告）优先从管理后台写入，存 Redis 并即时生效；`.env` 中同名变量只是后台未设置时的兜底。

### 4.5 迁移历史 Redis 数据（仅从旧版本升级时执行）

全新部署跳过本节。旧版数据在 Redis 里时，先确保 MySQL 已建表、Redis 可连，再执行：

```bash
# 用户 + 钱包 + 资金流水
node apps/server/scripts/migrate-users-wallets.mjs

# 房间 + 关注关系
node apps/server/scripts/migrate-rooms-follows.mjs
```

连接参数通过环境变量覆盖，例如：

```bash
REDIS_URL=redis://127.0.0.1:6379 \
MYSQL_HOST=127.0.0.1 MYSQL_USER=root MYSQL_PASSWORD= \
MYSQL_DATABASE=starlive \
node apps/server/scripts/migrate-users-wallets.mjs
```

两个脚本都是**幂等**的（`INSERT ... ON DUPLICATE KEY UPDATE`），可重复执行；且**只读 Redis**，不删除任何数据，迁移后 Redis 旧数据可作为回滚备份保留。

### 4.6 构建

`packages/shared` 的产物是 server 与 web 的编译依赖，必须最先构建：

```bash
pnpm --filter @starlive/shared run build
pnpm --filter @starlive/web run build
pnpm --filter @starlive/server run build
```

或一次性按依赖顺序构建全部包：

```bash
pnpm build
```

校验产物：

```bash
ls apps/web/dist/index.html
ls apps/server/dist/main.js
```

若跳过 `@starlive/shared` 构建，server/web 编译会报找不到模块 `@starlive/shared`。NestJS 只有在 `apps/web/dist/index.html` 存在时才托管前端；缺失时只提供 `/api`，访问 `/` 会 404。

### 4.7 启动（严格按顺序）

**第 1 步：Redis**

```bash
# 前台调试
redis-server

# 后台常驻（推荐开启 AOF 持久化）
redis-server --daemonize yes --appendonly yes

# macOS 交给 brew 管理
brew services start redis
```

校验：

```bash
redis-cli ping        # 期望 PONG
```

**第 2 步：MediaMTX**

```bash
# 前台
./infra/bin/mediamtx ./infra/mediamtx.yml

# 后台
mkdir -p logs
nohup ./infra/bin/mediamtx ./infra/mediamtx.yml > logs/mediamtx.log 2>&1 &
```

校验（应返回 JSON，`itemCount` 为当前推流路数）：

```bash
curl -s http://127.0.0.1:9997/v3/paths/list
```

**第 3 步：NestJS**

```bash
mkdir -p recordings logs
node apps/server/dist/main.js
```

后台运行：

```bash
nohup node apps/server/dist/main.js > logs/server.log 2>&1 &
```

启动成功日志：

```
StarLive listening on http://0.0.0.0:3000 (web + api)
```

校验：

```bash
curl -s http://127.0.0.1:3000/api/health
# {"code":0,"message":"ok","data":{"status":"ok","redis":"up","ts":...}}
```

`redis` 字段为 `down` 表示 Redis 连接失败，先修 Redis 再看业务。

### 4.8 创建管理员

浏览器打开 `http://<host>:3000`，首次访问会跳转初始化向导，填写用户名/密码即创建超级管理员（同时写入 `users.is_super_admin=1`）。

`GET /api/auth/setup-status` 返回 `{"needsSetup":true}` 才表示可初始化。满足以下任一条件后向导不再出现、`setup` 返回 403「系统已完成初始化」：已有 `is_super_admin=1` 或 `role_id='super_admin'` 的用户；Redis 中已写入初始化完成标记；配置了 `ADMIN_USER_IDS`。忘记管理员密码时：

```bash
# 方案一：提升已有账号为超管
mysql -uroot -e "UPDATE starlive.users SET is_super_admin=1 WHERE username='你的账号';"

# 方案二：用 ADMIN_USER_IDS 兜底（.env 中填用户 ID，逗号分隔），重启服务
```

---

## 5. MediaMTX 配置

仓库配置 `infra/mediamtx.yml` 的完整可用内容（MediaMTX 1.11.3 实测启动通过）：

```yaml
logLevel: info

# 后端通过 9997 查询房间推流状态，必须开启
api: yes
apiAddress: :9997

rtmp: yes
rtmpAddress: :1935

hls: yes
hlsAddress: :8888
hlsAllowOrigin: "*"

webrtc: yes
webrtcAddress: :8889
# 1.11.3 只接受单数键，值为字符串
webrtcAllowOrigin: "*"
webrtcAdditionalHosts: ["127.0.0.1"]

# 推流前回调后端：校验 + 把房间置为 active
authMethod: http
authHTTPAddress: http://127.0.0.1:3000/api/stream/hook
authHTTPExclude:
  - action: api
  - action: metrics
  - action: pprof

paths:
  all_others:
```

必须保留的三处：

1. `api: yes`：否则后端 `GET /v3/paths/get/<streamKey>` 不可用，房间状态永远查不到。
2. `paths: all_others:`：不声明时 MediaMTX 拒绝所有未预定义路径，推流报 `path 'xxx' is not configured`。
3. `authMethod: http` + `authHTTPAddress`：推流成功时后端把房间状态置为 `active`。

字段名注意：MediaMTX 1.11.3 的键是单数 `webrtcAllowOrigin`（字符串）。写成复数数组 `webrtcAllowOrigins: ["*"]` 会启动失败：

```
ERR: json: unknown field "webrtcAllowOrigins"
```

写成单数但给数组会报：

```
ERR: json: cannot unmarshal array into Go struct field ...webrtcAllowOrigin of type string
```

WebRTC 默认 ICE 端口是 UDP 8189（启动日志：`[WebRTC] listener opened on :8889 (HTTP), :8189 (ICE/UDP)`）。若希望只开 8889 一个端口，在配置中加 `webrtcLocalUDPAddress: :8889`，并同时放行 TCP 与 UDP 8889。

`webrtcAdditionalHosts: ["127.0.0.1"]` 只适用于本机测试。生产环境必须改为服务器的公网 IP 或域名（例如 `webrtcAdditionalHosts: ["live.example.com"]`），否则远端浏览器拿到 `127.0.0.1` 的 ICE 候选地址，WebRTC 无法建立连接；云服务器还需在安全组放行 UDP 8189（或自定义的 ICE 端口）。

---

## 6. 推流与播放

### 6.1 获取推流密钥

登录后进入「我的直播间」或房间详情，页面展示 `streamKey`；也可用接口读取（房主/管理员可见）：

```bash
curl -s -b cookie.txt "http://127.0.0.1:3000/api/room/get?roomId=<roomId>"
```

返回中的 `streamKey`、`playbackUrl`、`whepUrl` 即为推流与播放地址。

### 6.2 OBS 配置

| 项 | 值 |
|---|---|
| 服务 | 自定义 |
| 服务器 | `rtmp://<host>:1935` |
| 串流密钥 | `<streamKey>`（只填密钥，不要拼完整 URL） |
| 输出编码 | H.264（x264 或硬件编码） |
| 音频编码 | AAC |

### 6.3 FFmpeg 推流自测

用测试画面验证整条链路（不需要摄像头）：

```bash
ffmpeg -re \
  -f lavfi -i "testsrc2=size=1280x720:rate=25" \
  -f lavfi -i "sine=frequency=440" \
  -c:v libx264 -preset veryfast -tune zerolatency -g 50 -pix_fmt yuv420p -b:v 1200k \
  -c:a aac -b:a 96k \
  -f flv "rtmp://127.0.0.1:1935/<streamKey>"
```

### 6.4 验证链路

```bash
# 1) MediaMTX 已收到推流，ready=true
curl -s http://127.0.0.1:9997/v3/paths/list

# 2) 房间状态已被钩子置为 active
curl -s "http://127.0.0.1:3000/api/room/get?roomId=<roomId>"

# 3) 通过 3000 端口能取到 HLS 播放列表（期望 200，内容是 #EXTM3U）
curl -s -o /dev/null -w "%{http_code}\n" \
  "http://127.0.0.1:3000/hls/<streamKey>/index.m3u8"
```

三项都通过即表示推流、状态同步、播放代理全部正常。浏览器打开房间页应能播放；HLS 有 5～15 秒延迟，属正常。

### 6.5 WebRTC（可选，低延迟）

房间接口返回 `whepUrl`，由 `WEBRTC_BASE_URL` 拼接：

```
${WEBRTC_BASE_URL}/<streamKey>/whep
```

默认 `http://localhost:8889`，只能在本机浏览器播放。生产改为公网可达地址，并放行 8889/TCP + 8189/UDP（或按第 5 节把 ICE 改到 8889/UDP）。前端在 `whepUrl` 存在且浏览器支持 `RTCPeerConnection` 时优先 WebRTC，否则回落 HLS。

---

## 7. Nginx 反向代理

```nginx
server {
    listen 80;
    server_name live.example.com;

    # 前端、/api、/socket.io、/hls 全部由 3000 提供
    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }

    # WebSocket 必须转发 Upgrade，并放宽读超时，否则长连接会被切断
    location /socket.io/ {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
    }

    # HLS 直连 MediaMTX。proxy_pass 末尾的 / 用于剥掉 /hls/ 前缀：
    # MediaMTX 的路径是 /<streamKey>/index.m3u8。
    location /hls/ {
        proxy_pass http://127.0.0.1:8888/;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        add_header Cache-Control "no-cache";
    }

    # 可选：WebRTC 信令。启用时把 .env 的 WEBRTC_BASE_URL 设为
    # https://live.example.com/webrtc
    location /webrtc/ {
        proxy_pass http://127.0.0.1:8889/;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
    }
}
```

要点：

- 示例监听 80；生产按现有证书方案加 `listen 443 ssl`，并把 80 跳转到 443。
- `/hls/` 的 `proxy_pass` **必须带结尾斜杠**，否则请求会变成 `http://127.0.0.1:8888/hls/<key>/index.m3u8`，MediaMTX 返回 404。
- `/whep/` 不是 MediaMTX 的固定前缀：WHEP 端点为 `http://<host>:8889/<streamKey>/whep`。上面的 `/webrtc/` 段把它映射为 `https://域名/webrtc/<streamKey>/whep`；若要使用 `/whep/` 前缀，把 location 改为 `location /whep/`，并同步设置 `WEBRTC_BASE_URL=https://域名/whep`。WebRTC 需要同时放行 TCP 8889（信令）与 UDP 8189（ICE）。
- `/socket.io/` 必须设置 `Upgrade` 与 `Connection "upgrade"`，否则 Socket.IO 降级为轮询或直接失败。
- 若只反代 3000、删掉 `/hls/` 段，播放仍可用（3000 内部已反代 `/hls`）；单独反代 8888 可减轻 Node 负担。
- HTTPS 时把 `APP_BASE_URL` 写成 `https://...`，登录 Cookie 会自动加 `Secure`。
- 防火墙放行：80/443（Web）、1935（推流）；使用 WebRTC 再放行 8889/TCP 与 8189/UDP。
- **App 下载分发**：`apps/web/dist/downloads/dxg_v{版本号}.apk`（如 `dxg_v1.0.0.apk`，由 `mobile/android` 构建产物复制改名，经 `web/public/downloads/` 原样带出）。一体化托管（3000）实测返回 `Content-Type: application/vnd.android.package-archive` + 正确 `Content-Length`，可直接下载；`/app` 是下载推广页（安装引导 + 扫码下载）。**命名规范：`dxg_v{版本号}.apk`，发版 = 版本号递增（dxg_v1.0.1.apk …），页面「版本 v1.0.0」文案与文件名一一对应**。**发布新版 APK 的步骤**：构建 Android 后把 `app-release.apk` 复制到 `apps/web/public/downloads/` 并改名为 `dxg_v{版本号}.apk`（旧版本号的包删除，只保留最新），再 `pnpm --filter web build`，并同步更新 `apps/web/src/pages/AppDownload.tsx` 里的 `APP_VERSION / UPDATED_AT / FALLBACK_SIZE`（下载按钮与二维码的地址由 `APP_VERSION` 自动拼出 `/downloads/dxg_v{版本号}.apk`，无需另改）。该 APK 已被 `.gitignore` 忽略（`apps/web/public/downloads/`），**换机部署时必须先复制再构建**。若改用纯 nginx 静态托管 dist（不经过 Node），nginx 默认 MIME 表已含 `.apk` → `application/vnd.android.package-archive`；万一老版本 nginx 未识别，在 `nginx.conf` 的 `http{}` 或 server 块加一行 `types { application/vnd.android.package-archive apk; }`，并建议对下载路径附加 `location /downloads/ { add_header Content-Disposition 'attachment; filename="dxg_v1.0.0.apk"'; }` 以强制「保存文件」语义。

---

## 8. 进程守护（Linux systemd）

以下假设代码部署在 `/opt/starlive`、运行用户为 `starlive`：

```bash
sudo useradd -r -s /usr/sbin/nologin starlive
sudo mkdir -p /opt/starlive/recordings /opt/starlive/logs
sudo chown -R starlive:starlive /opt/starlive
```

`/etc/systemd/system/starlive.service`：

```ini
[Unit]
Description=StarLive NestJS
After=network.target mysql.service redis-server.service

[Service]
Type=simple
User=starlive
WorkingDirectory=/opt/starlive
EnvironmentFile=/opt/starlive/.env
ExecStart=/usr/bin/node apps/server/dist/main.js
Restart=always
RestartSec=3
LimitNOFILE=65535

[Install]
WantedBy=multi-user.target
```

`/etc/systemd/system/mediamtx.service`：

```ini
[Unit]
Description=MediaMTX
After=network.target

[Service]
Type=simple
User=starlive
WorkingDirectory=/opt/starlive
ExecStart=/opt/starlive/infra/bin/mediamtx /opt/starlive/infra/mediamtx.yml
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
```

启用：

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now mediamtx starlive
sudo systemctl status starlive --no-pager
journalctl -u starlive -f
```

`ExecStart` 里的 node 路径以 `which node` 为准；用 nvm 安装时通常不是 `/usr/bin/node`，需写成绝对路径。

---

## 9. 已知坑与排查

### 9.1 房间状态查不到 / 推流被拒

**现象**：OBS 报 `path 'xxx' is not configured`；或房间一直 `idle`，后台看不到开播。
**原因**：`infra/mediamtx.yml` 缺 `paths: all_others:`，或 `api: yes` 被改成 `no`。
**处理**：按第 5 节恢复这两项，重启 MediaMTX。

### 9.2 `/hls` 404（多一层前缀）

**现象**：播放地址 `http://host:3000/hls/<key>/index.m3u8` 返回 404，MediaMTX 日志显示找不到路径 `hls/<key>`。
**原因**：反代代码误用 `req.originalUrl`，把 `/hls` 前缀原样转发给 MediaMTX。
**处理**：`apps/server/src/main.ts` 的 `hlsProxy` 必须使用 `req.url`（已修复，勿改回）。用第 6.4 节的 curl 验证返回 200。

### 9.3 pnpm / Node 版本不兼容

**现象**：`pnpm -v` 为 10.x 或 `node -v` 为 v20，安装报引擎/peer 校验错误，或构建、启动行为与文档不一致。
**原因**：环境里是 billd 那套 Node 20 + pnpm 10，与仓库声明的 `packageManager: pnpm@11.17.0` 和 Node ≥22.13 不符。
**处理**：切到 Node ≥22.13 与 pnpm 11.17.0，删除 `node_modules` 后重新 `pnpm install --frozen-lockfile`。

### 9.4 Redis 重启后功能开关丢失

**现象**：重启 Redis 后维护模式、录制开关、礼物配置等恢复默认；管理员权限不受影响（已改存 MySQL）。
**原因**：Redis 未开持久化（本机 `CONFIG GET appendonly` 为 `no`）。
**处理**：用 `redis-server --daemonize yes --appendonly yes` 启动，或在 `redis.conf` 设 `appendonly yes`；已有数据先 `redis-cli BGSAVE`。

### 9.5 生产安全配置缺失

**现象**：会话可被伪造，或用户能免费充值。
**原因**：`JWT_SECRET` 仍是 `dev-secret-change-me`；`PAYMENT_MOCK_ENABLED=true`。
**处理**：`JWT_SECRET` 用 `openssl rand -hex 32` 生成；生产固定 `PAYMENT_MOCK_ENABLED=false`，改完重启服务（旧会话全部失效属预期）。

### 9.6 MediaMTX 启动即退出

**现象**：日志 `ERR: json: unknown field ...`，进程退出，9997 无监听。
**原因**：配置项与二进制版本不匹配，最常见是 `webrtcAllowOrigins` 复数写法。
**处理**：按第 5 节改成 `webrtcAllowOrigin: "*"`。

### 9.7 Docker Compose 路径未验证

`infra/docker-compose.yml` 可作为编排参考，但直接 `docker compose up` 前必须为容器单独准备一份 MediaMTX 配置，否则推流鉴权失败：

1. 复制 `infra/mediamtx.yml` 为 `infra/mediamtx.docker.yml`，把 `authHTTPAddress` 从 `http://127.0.0.1:3000/api/stream/hook` 改为 `http://server:3000/api/stream/hook`（容器内 127.0.0.1 指向 MediaMTX 自己）。
2. 把 compose 中 mediamtx 服务的挂载改为 `./mediamtx.docker.yml:/mediamtx.yml`。
3. `MEDIAMTX_AUTH_HOOK` 由 compose 注入为 `http://server:3000/api/stream/hook`，无需改动 `.env`；本机二进制部署继续使用 `infra/mediamtx.yml`。

本手册的验证路径是二进制直部署；容器方式未在本机验证。

### 9.8 其它排查命令

```bash
# 端口占用
lsof -nP -iTCP:3000 -sTCP:LISTEN

# 后端日志
tail -f logs/server.log

# MediaMTX 日志
tail -f logs/mediamtx.log

# 当前推流路径与字节数
curl -s http://127.0.0.1:9997/v3/paths/list

# MySQL 连接与表
mysql -uroot -e "SELECT COUNT(*) FROM starlive.users;"
```

常见错误对照：

| 现象 | 根因 | 处理 |
|---|---|---|
| 启动报 `ER_BAD_DB_ERROR: Unknown database 'starlive'` | 未执行 schema.sql | 执行 4.3 |
| 启动报 `ER_NO_SUCH_TABLE` | 表未建全 | 重新执行 `mysql -uroot < apps/server/db/schema.sql` |
| 访问 `/` 返回 404 | 前端未构建 | 执行 `pnpm --filter @starlive/web run build` 后重启 |
| 登录 401 `invalid_token` | `JWT_SECRET` 变更或 Cookie 域不符 | 重新登录；检查 `APP_BASE_URL` |
| 播放 502 `hls upstream unavailable` | MediaMTX 未启动或端口不符 | 启动 MediaMTX，核对 `HLS_PROXY_TARGET` |
| 弹幕/礼物不实时 | Nginx 未转发 WebSocket Upgrade | 按第 7 节补 `/socket.io/` 配置 |

### 9.9 安全提示：推流钩子当前不拒绝

`POST /api/stream/hook` 对任何请求都返回 `{"allowed":true}`，只做「推流成功 → 房间置 active」的状态同步，不校验 streamKey 归属。知道 streamKey 的人即可向该路径推流。生产环境应：

- 不对外暴露 9997；1935 仅对可信来源开放，或在 MediaMTX 前置鉴权；
- streamKey 视为密码，不在公开页面展示（接口仅对房主/管理员返回）。

---

## 10. 日常运维

### 10.1 启停顺序

启动：Redis → MediaMTX → NestJS。
停止：NestJS → MediaMTX → Redis。

服务端收到 `SIGTERM`/`SIGINT` 会先停止接收新连接再退出，`systemctl stop` 与 `docker stop` 均可平滑关闭。

### 10.2 健康检查

```bash
curl -fsS http://127.0.0.1:3000/api/health
```

返回 `code=0` 且 `data.redis=up` 视为健康。该接口不检查 MySQL；MySQL 可用性用 `mysqladmin ping` 单独监控。

### 10.3 日志

| 来源 | 位置 |
|---|---|
| NestJS | 标准输出（`logs/server.log` 或 `journalctl -u starlive`） |
| MediaMTX | 标准输出（`logs/mediamtx.log`） |
| Nginx | `/var/log/nginx/access.log`、`error.log` |

### 10.4 备份

```bash
mkdir -p backup

# MySQL（业务数据，最重要）
mysqldump -uroot --single-transaction starlive > backup/starlive-$(date +%F).sql

# Redis（实时态；开了 AOF 时 data/appendonlydir 也需备份）
redis-cli BGSAVE

# 录制文件
tar czf backup/recordings-$(date +%F).tar.gz recordings/

# 配置与密钥
cp .env backup/env-$(date +%F).bak
```

恢复 MySQL：

```bash
mysql -uroot starlive < backup/starlive-2026-11-13.sql
```

### 10.5 升级流程

```bash
cd /path/to/live-platform
git pull

# 依赖有变更时
pnpm install --frozen-lockfile

# 表结构有变更时（schema.sql 只建表，字段变更需手工 ALTER）
mysql -uroot < apps/server/db/schema.sql

pnpm --filter @starlive/shared run build
pnpm --filter @starlive/web run build
pnpm --filter @starlive/server run build

# 重启
sudo systemctl restart starlive
```

前端 `index.html` 为 `no-cache`、带哈希的静态资源为长缓存，发版后用户刷新即可拿到新版本，无需清 CDN。

### 10.6 安全基线

- `JWT_SECRET` 为 32 字节随机值，且不写入仓库。
- `PAYMENT_MOCK_ENABLED=false`。
- 6379 / 3306 / 9997 只监听 `127.0.0.1` 或由防火墙拦截。
- MySQL 使用独立账号（非 root）并限制来源网段。
- 全站 HTTPS，`APP_BASE_URL` 使用 `https://`。
- 定期备份 MySQL 与 `recordings/`。

---

## 11. 验收清单

- [ ] `node -v` ≥ 22.13，`pnpm -v` 为 11.x
- [ ] `mysql -uroot -e "USE starlive; SHOW TABLES;"` 返回 11 张表
- [ ] `redis-cli ping` 返回 `PONG`
- [ ] `curl http://127.0.0.1:9997/v3/paths/list` 返回 JSON
- [ ] `curl http://127.0.0.1:3000/api/health` 返回 `redis:"up"`
- [ ] 浏览器打开 3000 端口能看到页面（不是 404）
- [ ] 初始化向导创建管理员成功，可登录后台
- [ ] OBS/FFmpeg 推流成功，房间状态变为 `active`
- [ ] `http://host:3000/hls/<streamKey>/index.m3u8` 返回 200
- [ ] 两个浏览器互发弹幕可实时收到
- [ ] Nginx 下 `/socket.io` 长连接正常（Network 面板为 `101 Switching Protocols`）
- [ ] `.env` 中 `JWT_SECRET` 已替换、`PAYMENT_MOCK_ENABLED=false`

---

依据：仓库当前代码（`apps/server/src`、`infra/mediamtx.yml`、`apps/server/db/schema.sql`）与本机实测（Node v22.23.2 / pnpm 11.17.0 / Redis 8.10.3 / MySQL 26.10.0 / MediaMTX 1.11.3）。

文档生成日期：2026-11-13
