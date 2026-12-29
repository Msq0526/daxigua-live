<div align="center">

# 大西瓜直播 🍉

**自托管直播平台 · Web + Android 全端** · Self-hosted live-streaming platform

西瓜币经济 · 付费连麦 · VIP 会员 · 充值等级 · 邮箱验证注册 · 管理员审批开播
Currency economy · Paid mic · VIP membership · Recharge levels · Email-verified signup · Approval-based broadcasting

[功能](#-功能总览) · [架构](#-架构) · [快速开始](#-快速开始) · [配置](#-配置) · [文档](#-文档)

</div>

---

## 📦 功能总览

### 直播核心
| 功能 | 说明 |
|---|---|
| 低延迟播放 | WHEP（WebRTC 秒开）优先，LL-HLS 兜底，弱网自适应 |
| 推流 | 主播端浏览器 WHIP 直推（无需 OBS）/ Android App 摄像头推流 / RTMP 入 |
| 外部直播源 | 管理员可填第三方流地址（含防盗链 FLV，实测可播），观众侧不泄漏源参数 |
| 房间状态对账 | 15s 轮询 MediaMTX paths，推流中断自动复位房间状态 |
| 连麦 | 付费连麦（申请即扣费、拒绝/取消全额退款、已上麦不退）、独立推流位、观众多画面 |

### 经济系统（西瓜币 XG，1 元 = 1 币，汇率可配）
| 功能 | 说明 |
|---|---|
| 充值 | 收款码（人工核账）+ 易支付 / 支付宝 / 微信 Native 网关（回调验签、幂等入账、自动到账） |
| 充值等级 VIP1~10 | 按累计充值定级（每级 ×10），自然月保持制，免费连麦次数逐级递增，专属徽章 🍉🍊🍇🍓🍑🍍🥭🍈🍋👑 |
| VIP 会员 | 500 币 / 24h，付费分区畅看 |
| 付费直播间 | 房主自定价（1~1000 币/分钟），双边结算，3 分钟试看（MySQL 粘性防重置） |
| 礼物 / 提现 | 礼物打赏、提现申请 + 后台审核，全链路交易流水 |

### 账号与治理
| 功能 | 说明 |
|---|---|
| 注册 | **邮箱验证码必验**（防烂注册）：hash 存储、错 5 次作废、60s 限发、IP 限流；SMTP 可配；部署方可关成「只要用户名和密码」 |
| 邀请码 | 注册时可选填邀请码（后台生成、可停用，填了必须有效）；后台「邀请统计」按邀请码看注册账号的充值 / 消费 / 收入明细，可筛选、排序、导出 CSV |
| 开播权限 | **管理员审批制**：申请 → 审批 → 发权限，未审批不能开播（Web/App 双端一致） |
| 管理后台 | 12 个管理页：用户/邀请统计/权限 RBAC/开播审批/订单/提现/房间/录播/审计/公告/收款码/系统设置 |
| 收款码管理 | 后台上传多张收款码、健康检查、故障自动切换 |
| 分区 / 排行 / 搜索 | 娱乐直播 / 免费直播两分区（config 驱动）、三榜排行（房间/用户/VIP）、实时搜索 |

### 多端
| 端 | 说明 |
|---|---|
| Web | 28 页（React + Vite），暗色玻璃拟态主题，🍉 品牌 |
| Android | RN 裸工程：WHIP 摄像头推流、**免费美颜**（原生 GL 着色器管线，无商业 SDK）、网关充值（跳转/扫码）、开播权限门禁、个人资料页 |
| Android 原生重构 | `native-android/`：Kotlin + Compose 工程，正式版沿用 `cn.starlive.app` 包名（2.0.0 / versionCode 15），替代旧 RN 客户端；旧 `mobile/` 保留作备选 |
| App 下载页 | Web 端 `/app` 推广页：APK 直接下载 + 扫码安装引导 |

## 🏗 架构

```
┌──────────┐  WHIP/RTMP   ┌───────────┐  HLS/WHEP  ┌─────────┐
│  主播端   │ ───────────▶ │ MediaMTX  │ ─────────▶ │ 观众端   │
│ Web/App  │              │ (流媒体)   │            │ Web/App │
└──────────┘              └─────┬─────┘            └────┬────┘
                                │ auth hook              │
                         ┌──────▼────────────────────────▼──────┐
                         │         NestJS API (:3000)           │
                         │ 房间/连麦/钱包/会员/等级/权限/管理       │
                         └───┬──────────┬──────────┬───────────┘
                             │          │          │
                       ┌─────▼──┐  ┌────▼───┐  ┌───▼─────┐
                       │ MySQL  │  │ Redis  │  │ SMTP /  │
                       │资金/身份│  │实时/缓存│  │ 支付网关 │
                       └────────┘  └────────┘  └─────────┘
```

- **MySQL**：资金、身份、订单、权限（唯一事实源；DB 写失败宁可 500 不放行）
- **Redis**：弹幕、在线心跳、排行 zset、限流计数
- **MediaMTX**：RTMP 入 / WHEP + HLS 出，auth hook 联动房间状态
- **支付**：provider 模式（manual / epay / localpay / alipay / wechat 可插拔），回调验签 + 幂等入账 + 关闭单守卫
- **实时**：REST 写库后经 WebSocket 向全房广播（弹幕 / 礼物特效 / 房间状态 / 禁言），REST 与 WS 共用同一 JWT 鉴权

## 🚀 快速开始

### 本地开发

```bash
# 依赖：Node 22 · pnpm（版本见 package.json 的 packageManager）· MySQL 8 · Redis · ffmpeg · MediaMTX（配置在 infra/）
pnpm install
pnpm -r build

# 配置：至少把 MYSQL_PASSWORD 改成本机 MySQL 的密码（没有密码就留空）
cp .env.example .env

# 初始化数据库：建库 → 基线 → 迁移（每个迁移只执行一次并登记，重复执行是空操作）
node apps/server/scripts/migrate.mjs

# 流媒体（另开一个终端；MediaMTX 二进制自行下载到 infra/bin/）
cd infra && ./bin/mediamtx mediamtx.yml

# 一体化启动（Web + API 同源 :3000）
pnpm start
```

开发调试（前端热更新）：

```bash
pnpm dev:server   # NestJS 后端 (:3000)
pnpm dev:web      # Vite 前端 (:5173, /api 代理到 :3000)
```

### Android App

一键部署默认构建 `native-android/` 的原生客户端（Kotlin + Compose，包名 `cn.starlive.app`）。**第一次构建会自动生成并持久化正式签名密钥**，不需要手工上传；也可以提前把自己的 keystore 放进 `signing/` 使用：

```bash
# 直接一键部署，会自动生成 signing/ 签名、准备 JDK 17 / Android SDK 并发布 APK 到 /app
bash deploy.sh docker --domain live.example.com --email you@example.com
# 裸机：bash deploy.sh --domain live.example.com --email you@example.com
# 自带签名（迁移 / 多机共用）：把 keystore 和 keystore.properties 放到项目根目录 signing/（模板见 signing/README.md）
```

只构建原生 APK：

```bash
APP_BUILD_TARGET=native APP_SITE_URL=https://live.example.com bash mobile/scripts/build-apk.sh
```

- 版本号取 `native-android/version.properties`（当前 **2.0.0** / versionCode 15），一键部署/自动同步在源码变化时自动递增。
- `mobile/` 旧 React Native 构建保留作备选：`APP_BUILD_TARGET=mobile bash mobile/scripts/build-apk.sh`；旧包使用公开 debug 签名，不能覆盖升级原生正式签名包。
- 原生包只编 arm64-v8a；`/app` 下载页版本号从 `/api/system/app-latest` 动态读取，自动跟服务器上最高版本 APK 一致。
- 原生客户端当前没有旧 RN 的「App 内检查更新」，更新请从 `/app` 下载页安装；后续可再接入原生自动更新。
- 签名密钥丢失后无法继续更新同一包名；旧 RN 使用公开 debug 签名，切到原生正式签名后旧用户需要卸载重装。

### 服务器一键部署 · Docker（推荐，换机器最省事）

```bash
git clone https://github.com/Msq0526/daxigua-live.git /opt/daxigua-live && cd /opt/daxigua-live
bash deploy.sh docker --domain live.example.com,backup.example.com --email you@example.com
# 不带 --domain：纯 HTTP 先跑起来（http://服务器IP）
# 多了一个专门做「域名导航页」的域名（打开先显示首用 / 备用 / 收藏域名，60 秒无操作自动进首用域名）：加 --nav-domain nav.example.com
```

自动生成 `.env`（随机密钥）→ 构建镜像 → 启动 MySQL / Redis / 应用 / Caddy（流服务器 MediaMTX 与录播 Worker
跟平台跑在同一个应用容器里）→ 容器启动时自动建库与迁移 → 一张覆盖全部域名的 Let's Encrypt 证书 → 构建 APK 上架 `/app`。

- **数据都在数据卷里**（数据库、Redis、上传的收款码、录播、APK、证书）：容器随时可以删除重建，重启、升级都不丢数据；
  只有 `docker compose down -v` 才会删数据卷。
- **升级**：`git pull && bash deploy.sh docker`（镜像重建、容器替换；新增的迁移自动执行）。

### 服务器一键部署 · 裸机 systemd（Ubuntu 22.04 / 24.04，不用 Docker）

```bash
git clone https://github.com/Msq0526/daxigua-live.git /opt/daxigua-live && cd /opt/daxigua-live
sudo bash deploy.sh --domain live.example.com,backup.example.com --email you@example.com
```

装依赖、构建、建库、注册 systemd、配 nginx + 一张覆盖全部域名的 Let's Encrypt 证书、写备用域名，
一条命令完成；重复执行是幂等的。

两种方式的详细说明（端口、HTTPS、数据卷、备份与恢复、升级、排障）见 **[docs/部署指南.md](docs/部署指南.md)**。

### 首次初始化

启动后访问 `http://localhost:3000` 进入初始化向导创建管理员；登录后台 `/admin` 完成收款码、支付网关、分区、SMTP 等配置。

## ⚙️ 配置

所有敏感配置走环境变量（`.env.example` 有全量注释），**永不提交仓库**：

| 变量 | 说明 |
|---|---|
| `SMTP_HOST / PORT / USER / PASS / FROM` | 发件邮箱（QQ/163 授权码即可），邮箱验证码用 |
| `EMAIL_VERIFY_REQUIRED` | 默认 `true`（注册必验邮箱） |
| `EMAIL_VERIFY_DEV_BYPASS` | 开发旁路（验证码直显页面），**生产必须 false** |
| `EPAY_PID / EPAY_KEY / EPAY_GATEWAY` | 易支付商户三件套（个人可用） |
| `LOCALPAY_MID / LOCALPAY_SECRET / LOCALPAY_CHANNEL_CODE / LOCALPAY_API_KEY` | 易支付本地接口（内置 `services/pay-local-api`，回调域名 `https://主域名/api/pay/notify`） |
| `ALIPAY_APP_ID / ALIPAY_PRIVATE_KEY / ALIPAY_PUBLIC_KEY` | 支付宝官方（需营业执照） |
| `WECHAT_APP_ID / WECHAT_MCH_ID / WECHAT_API_V3_KEY ...` | 微信支付 APIv3 |
| `JWT_SECRET` | 登录态签名密钥，务必修改 |
| `REDIS_URL` | Redis 连接串 |

支付网关也可在管理后台「系统设置」在线配置（Redis 优先，热生效，无需重启）；同名环境变量作为兜底。
`localpay` 例外：它的商户号/密钥/通道编码只配置在 `.env`（本机 `pay-local-api` 进程也要读同一份），后台只能启停。

## 📚 文档

| 文档 | 内容 |
|---|---|
| [docs/部署指南.md](docs/部署指南.md) | **生产环境一键部署：多域名 / HTTPS 证书 / App 自动切换 / 升级与排障（唯一部署文档）** |
| [docs/API.md](docs/API.md) | 全量接口（16 controllers / 130+ routes） |
| [docs/支付网关架构.md](docs/支付网关架构.md) | 支付回调验签 / 幂等入账 / 异常场景时序 |
| [docs/本地支付接口接入.md](docs/本地支付接口接入.md) | 易支付本地接口（pay-local-api）接入：域名 / HTTPS / 回调 / 排障 |
| [docs/容量规划与扩容方案.md](docs/容量规划与扩容方案.md) | 单机 500~1000 人 → CDN 扩容阶梯（1w~10w） |
| [docs/架构与开发计划-v1.0.md](docs/架构与开发计划-v1.0.md) | 架构与开发计划 |

## 🧪 测试

```bash
cd apps/server && npx vitest run
cd ../web && npx vitest run
# 支付验签、幂等入账、邮箱验证、权限、连麦结算、房间状态、转推对账、播放凭据等
```

## 📄 许可证

基于 [StarLive](https://github.com/SMNETSTUDIO/StarLive)（Apache-2.0）二次开发，遵循原许可证。
