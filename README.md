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
| 注册 | **邮箱验证码必验**（防烂注册）：hash 存储、错 5 次作废、60s 限发、IP 限流；SMTP 可配 |
| 开播权限 | **管理员审批制**：申请 → 审批 → 发权限，未审批不能开播（Web/App 双端一致） |
| 管理后台 | 11 个管理页：用户/权限 RBAC/开播审批/订单/提现/房间/录播/审计/公告/收款码/系统设置 |
| 收款码管理 | 后台上传多张收款码、健康检查、故障自动切换 |
| 分区 / 排行 / 搜索 | 娱乐直播 / 免费直播两分区（config 驱动）、三榜排行（房间/用户/VIP）、实时搜索 |

### 多端
| 端 | 说明 |
|---|---|
| Web | 28 页（React + Vite），暗色玻璃拟态主题，🍉 品牌 |
| Android | RN 裸工程：WHIP 摄像头推流、**免费美颜**（原生 GL 着色器管线，无商业 SDK）、网关充值（跳转/扫码）、开播权限门禁、个人资料页 |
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
- **支付**：provider 模式（manual / epay / alipay / wechat 可插拔），回调验签 + 幂等入账 + 关闭单守卫
- **实时**：REST 写库后经 WebSocket 向全房广播（弹幕 / 礼物特效 / 房间状态 / 禁言），REST 与 WS 共用同一 JWT 鉴权

## 🚀 快速开始

### 本地开发

```bash
# 依赖：Node 22 · pnpm 10 · MySQL 8 · Redis · MediaMTX（infra/ 有配置）
pnpm install
pnpm -r build

# 初始化数据库
mysql -uroot < apps/server/db/schema.sql

# 一体化启动（Web + API 同源 :3000）
pnpm start
```

开发调试（前端热更新）：

```bash
pnpm dev:server   # NestJS 后端 (:3000)
pnpm dev:web      # Vite 前端 (:5173, /api 代理到 :3000)
```

### Android App

```bash
cd mobile && npm install
cd android && ./gradlew assembleRelease
# 产物：mobile/android/app/build/outputs/apk/release/app-release.apk
```

### 服务器一键部署（含 HTTPS / 多域名）

```bash
git clone https://github.com/Msq0526/daxigua-live.git /opt/daxigua-live && cd /opt/daxigua-live
sudo bash apps/server/scripts/deploy-linux.sh   --domain live.example.com,backup.example.com --email you@example.com
```

装依赖、构建、建库、注册 systemd、配 nginx + Let's Encrypt 证书、写备用域名，一条命令完成；
重复执行是幂等的。详见 [docs/一键部署与HTTPS多域名.md](docs/一键部署与HTTPS多域名.md)。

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
| `ALIPAY_APP_ID / ALIPAY_PRIVATE_KEY / ALIPAY_PUBLIC_KEY` | 支付宝官方（需营业执照） |
| `WECHAT_APP_ID / WECHAT_MCH_ID / WECHAT_API_V3_KEY ...` | 微信支付 APIv3 |
| `JWT_SECRET` | 登录态签名密钥，务必修改 |
| `REDIS_URL` | Redis 连接串 |

支付网关也可在管理后台「系统设置」在线配置（Redis 优先，热生效，无需重启）；同名环境变量作为兜底。

## 📚 文档

| 文档 | 内容 |
|---|---|
| [docs/一键部署与HTTPS多域名.md](docs/一键部署与HTTPS多域名.md) | **一键部署 / 自有域名 / HTTPS 证书 / 多域名自动切换（App）** |
| [docs/部署指南-从0到1.md](docs/部署指南-从0到1.md) | **新环境从零部署全栈 + 聚合站监控 24h 无人值守（Win/Linux）** |
| [docs/DEPLOY.md](docs/DEPLOY.md) | 生产部署（nginx MIME、APK 分发、MediaMTX 安装） |
| [docs/API.md](docs/API.md) | 全量接口（16 controllers / 130+ routes） |
| [docs/支付网关架构.md](docs/支付网关架构.md) | 支付回调验签 / 幂等入账 / 异常场景时序 |
| [docs/容量规划与扩容方案.md](docs/容量规划与扩容方案.md) | 单机 500~1000 人 → CDN 扩容阶梯（1w~10w） |
| [docs/P1-进度记录.md](docs/P1-进度记录.md) | 开发过程全记录 |

## 🧪 测试

```bash
cd apps/server && npx vitest run
# 17 文件 / 142 例全绿（支付验签、幂等入账、邮箱验证、权限、连麦结算、房间状态）
```

## 📄 许可证

基于 [StarLive](https://github.com/SMNETSTUDIO/StarLive)（Apache-2.0）二次开发，遵循原许可证。
