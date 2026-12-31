# StarLive 接口清单

面向接盘开发与前端/客户端联调。路由以 `apps/server/src/**/*.controller.ts` 为准，逐条核对过。

- Base URL：`http://<host>:3000/api`（Web 端与后端同源，前端直接用 `/api/...`）
- 全局前缀 `/api` 在 `apps/server/src/main.ts` 中通过 `setGlobalPrefix("api")` 设置
- `@Controller()` 无前缀的控制器（钱包、治理）直接挂在 `/api` 下，例如 `/api/balance`、`/api/room-user-mute`

---

## 1. 通用约定

### 1.1 响应格式

成功（HTTP 200）：

```json
{ "code": 0, "message": "ok", "data": { } }
```

失败（HTTP 4xx/5xx，无 `data`）：

```json
{ "code": 1002, "message": "房间已被封禁" }
```

- `code` 是业务错误码，与 HTTP 状态码分开判定（如业务码 `1002` 配 HTTP 403）。
- 前端判断成功用 `code === 0`，不要只看 HTTP 状态。
- 404 路由不存在时返回 `{"code":404,"message":"Cannot GET /api/xxx"}`。
- `POST /api/payment/callback/:provider` 例外：易支付/支付宝要求纯文本 `success`，其余网关返回 `{"code":0,...}`。

### 1.2 鉴权

| 场景 | 方式 |
|---|---|
| Web 浏览器 | 登录后服务端下发 httpOnly Cookie `session`，后续请求自动携带 |
| App / RN / 脚本 | 登录响应体里的 `token`，请求头 `Authorization`，值以 `Bearer` 开头 |
| 游客身份 | `POST /api/auth/guest` 下发 Cookie `viewer_session`（仅用于在线人数/游客弹幕） |
| Socket.IO | 握手 `auth.token`，其次 `Authorization` 头，最后 Cookie `session` |

登录/注册/初始化接口同时返回 `token` 并写 Cookie，两种方式任选。Cookie 名固定为 `session`，有效期由 `SESSION_TTL` 控制（默认 7 天）。

鉴权等级（下文表格中的「鉴权」列）：

| 标记 | 含义 |
|---|---|
| 公开 | 无需登录 |
| 可选 | 未登录可访问，登录后返回个性化字段（`OptionalAuthGuard`） |
| 登录 | 必须登录，否则 401 `not_authenticated` |
| 管理员 | 任意管理员（有至少一个权限点或超管），否则 403 `no_permission` |
| 超管 | 仅超级管理员，否则 403 `super_admin_required` |
| 内部 | 仅 MediaMTX 调用，不应对外暴露 |

> 管理后台的细分权限（`users.*`、`rooms.*`、`withdrawals.*` 等）目前只用于前端隐藏入口；后端 `/api/admin/*` 统一只校验「是管理员」，仅 `roles`/`user-roles`/`payment-*` 额外要求超管。接盘改造时若要收紧，需在 `RequireAdminGuard` 上补权限点参数。

### 1.3 限流

基于 Redis 固定窗口，超限返回 HTTP 429 + `code: 4001`。

| 接口 | 限制 |
|---|---|
| `POST /api/auth/register` | 5 次 / 300 秒 / IP |
| `POST /api/auth/login` | 10 次 / 60 秒 / IP |
| `POST /api/auth/password-force-change` | 与登录共用 10 次 / 60 秒 / IP |
| `POST /api/payment/create-order` | 10 次 / 60 秒 / 用户 |
| `POST /api/payment/claim` | 10 次 / 60 秒 / 用户 |

客户端 IP 取 `X-Forwarded-For` 首段，Nginx 必须设置该头，否则所有请求会算到同一个 IP。

### 1.4 错误码

| code | 含义 |
|---|---|
| 0 | 成功 |
| 401 | 未登录 / token 无效 |
| 403 | 无权限 |
| 404 | 资源不存在 |
| 1001 | 账号被封禁 |
| 1002 | 房间被封禁 |
| 1003 | 账号被禁言 |
| 1004 | 房间内被禁言 |
| 2001 | 余额不足 |
| 2002 | 金额/参数无效 |
| 2003 | 低于最低提现额 |
| 3001 | 房间需要密码 |
| 3002 | 房间密码错误 |
| 4001 | 触发限流 |
| 4002 | 命中敏感词 |
| 5000 | 服务器内部错误 |
| 5001 | 支付校验失败 |
| 5002 | 订单已支付 |
| 5102 | 网关无关事件（内部用于应答 2xx 忽略） |
| 6001 | 红包重复领取 |
| 6002 | 红包已过期 |
| 6003 | 红包已领完 |
| 7001 | 抽奖未开始/已结束 |
| 7002 | 重复参与抽奖 |

---

## 2. 认证与账号 `/api/auth`

| 方法 | 路径 | 鉴权 | 说明 |
|---|---|---|---|
| GET | `/api/auth/setup-status` | 公开 | 是否需要初始化，`data.needsSetup` |
| POST | `/api/auth/setup` | 公开（仅未初始化时） | 创建超级管理员，返回 `{user, token}` 并写 Cookie |
| POST | `/api/auth/register` | 公开 | 注册并自动登录，限流 5/300s/IP。邮箱验证开着（默认）：`email`、`emailCode` 必填；关着（`.env` 里 `EMAIL_VERIFY_REQUIRED=false`）：只要用户名和密码，邮箱选填、不校验验证码。可选 `inviteCode`：填了必须是后台生成的、没停用的邀请码，否则报「邀请码无效」 |
| POST | `/api/auth/login` | 公开 | 账号密码登录，限流 10/60s/IP |
| POST | `/api/auth/logout` | 公开 | 清除 `session` Cookie |
| GET | `/api/auth/me` | 可选 | 当前用户；未登录 `data.user=null` |
| POST | `/api/auth/profile-update` | 登录 | 修改昵称/邮箱/头像 |
| POST | `/api/auth/password-change` | 登录 | 修改密码（密码策略开启时需满足强度要求） |
| POST | `/api/auth/password-force-change` | 公开 | 登录返回 `PASSWORD_CHANGE_REQUIRED` 后强制改密并登录：`{account, oldPassword, newPassword}`；仅密码策略开启且旧密码不达标时可用，与登录共用限流 |
| POST | `/api/auth/guest` | 公开 | 生成游客 ID，写 `viewer_session` Cookie |
| GET | `/api/auth/oauth-status` | 公开 | 第三方登录是否已配置 |
| GET | `/api/auth/oauth-initiate?redirect=/` | 公开 | 302 跳转授权页 |
| GET | `/api/auth/oauth-bind-initiate` | 登录 | 302，把第三方身份绑定到当前账号 |
| GET | `/api/auth/oauth-bind-status` | 登录 | 绑定状态 |
| POST | `/api/auth/oauth-unbind` | 登录 | 解绑第三方账号 |
| GET | `/api/auth/oauth-callback` | 公开 | 授权回调，302 回前端页面 |

请求体：

```jsonc
// POST /api/auth/setup
{ "username": "admin", "password": "强密码", "email": "admin@example.com" }

// POST /api/auth/register（EMAIL_VERIFY_REQUIRED=true：email、emailCode 必填，验证码先走 /auth/send-code；
//                        false：只要 username、password，email 可不传。
//                        inviteCode 选填：后台「邀请统计」里生成的邀请码，不分大小写；
//                        填了必须存在且没停用，否则返回「邀请码无效」、不建账号。请求体里的其他字段一律忽略）
{ "username": "alice", "password": "强密码", "email": "a@example.com", "emailCode": "123456", "inviteCode": "PROMO2026" }

// POST /api/auth/login（account 支持用户名或邮箱）
{ "account": "alice", "password": "强密码" }

// POST /api/auth/profile-update（字段均可选）
{ "name": "新昵称", "email": "new@example.com", "avatarUrl": "https://..." }

// POST /api/auth/password-change
{ "oldPassword": "旧密码", "newPassword": "新密码" }

// POST /api/auth/password-force-change（仅密码策略开启且旧密码不达标时）
{ "account": "alice", "oldPassword": "旧密码", "newPassword": "至少10位含大小写/数字/符号" }
```

登录响应：

```json
{
  "code": 0,
  "message": "ok",
  "data": {
    "user": { "id": "u_xxx", "username": "alice", "name": "Alice", "avatarUrl": null },
    "token": "eyJhbGciOiJIUzI1NiIs..."
  }
}
```

`GET /api/auth/me` 额外返回 `isSuperAdmin`、`roleId`、`permissions`，前端据此显示后台入口。

密码强度策略（后台「功能开关 → 密码强度策略」，默认关闭）：开启后，密码必须至少 10 位且同时包含大写字母、小写字母、数字和特殊符号。注册 / 改密 / 管理员重置密码都按此校验；登录时若当前密码不达标，`POST /api/auth/login` 返回 `{ code: 8001, message: ... }`（不签发会话），客户端应引导调用 `/api/auth/password-force-change` 完成改密。旧账号没有明文密码，后台「用户管理」中显示「待核验」，会在其下一次密码登录时自动核验并记录结果；不达标即触发强制改密。

初始化判断：没有超级管理员（`is_super_admin=1` 或 `role_id='super_admin'`）、Redis 无初始化标记、且未配置 `ADMIN_USER_IDS` 时 `needsSetup=true`。系统完成初始化后调用 `setup` 返回 403「系统已完成初始化」。

---

## 3. 用户主页 `/api/user`

| 方法 | 路径 | 鉴权 | 说明 |
|---|---|---|---|
| GET | `/api/user/public?userId=u_xxx` | 可选 | 公开主页：昵称、头像、粉丝数、直播间列表；登录后附带 `isFollowing` |

---

## 4. 直播间 `/api/room`

| 方法 | 路径 | 鉴权 | 说明 |
|---|---|---|---|
| GET | `/api/room/thumbnail?roomId=` | 公开 | 直播封面（FFmpeg 截帧 JPEG）；未开播/失败返回 404，前端回退占位图 |
| POST | `/api/room/create` | 登录 | 创建直播间，同时生成 streamKey 与播放地址 |
| GET | `/api/room/get?roomId=&password=` | 可选 | 房间详情；私密房需密码，房主/管理员豁免 |
| GET | `/api/room/list?mine=&category=` | 可选 | 房间列表；`mine=true` 需登录，只返回自己的房间 |
| POST | `/api/room/update` | 登录 | 修改标题/是否公开 |
| POST | `/api/room/tags-update` | 登录 | 修改分类与标签 |
| POST | `/api/room/announcement-update` | 登录 | 修改公告 |
| POST | `/api/room/stream-reset` | 登录 | 重新生成推流密钥（迁移到当前直播流服务），直播中禁止 |
| DELETE | `/api/room/delete` | 登录 | 删除房间（`roomId` 放在请求体） |
| POST | `/api/room/:roomId/heartbeat` | 可选 | 观众心跳，刷新在线人数 |
| GET | `/api/room/viewers?roomId=` | 公开 | 在线观众（注册用户最多 30 人 + 游客数） |
| POST | `/api/room/follow` | 登录 | 关注主播 |
| POST | `/api/room/unfollow` | 登录 | 取消关注 |
| GET | `/api/room/follow-status?targetUserId=` | 可选 | 是否已关注 |
| GET | `/api/room/following` | 登录 | 我关注的主播列表 |
| POST | `/api/room/:roomId/stream-status` | 登录 | 手动设置房间状态 `idle`/`connected`/`active`（当前只校验登录，不校验房主） |

请求体：

```jsonc
// POST /api/room/create
{
  "title": "今晚八点开黑",
  "customRoomId": "my-room",      // 可选，会被 slug 化；冲突时自动加后缀
  "announcement": "欢迎",
  "isPublic": true,
  "password": "1234",             // 可选，设置后为私密房
  "category": "游戏",
  "tags": ["王者荣耀", "排位"]
}

// POST /api/room/update
{ "roomId": "room_xxx", "title": "新标题", "isPublic": false }

// POST /api/room/tags-update
{ "roomId": "room_xxx", "category": "音乐", "tags": ["翻唱"] }

// POST /api/room/stream-reset
{ "roomId": "room_xxx" }

// DELETE /api/room/delete
{ "roomId": "room_xxx" }

// POST /api/room/:roomId/heartbeat
{ "guestId": "g_xxx" }            // 未登录游客传 guestId

// POST /api/room/:roomId/stream-status
{ "status": "active" }
```

房间对象（`GET /api/room/get`，房主/管理员视角）：

```json
{
  "id": "room_xxx",
  "title": "今晚八点开黑",
  "announcement": "欢迎",
  "ownerId": "u_xxx",
  "isPublic": true,
  "category": "游戏",
  "tags": ["王者荣耀"],
  "status": "active",
  "streamId": "room_room_xxx_ab12cd34",
  "streamKey": "room_room_xxx_ab12cd34",
  "playbackId": "room_room_xxx_ab12cd34",
  "playbackUrl": "https://live.example.com/hls/room_room_xxx_ab12cd34/index.m3u8",
  "whepUrl": "https://live.example.com/webrtc/room_room_xxx_ab12cd34/whep",
  "provider": "selfhosted",
  "banned": false,
  "viewerCount": 12,
  "registeredCount": 8,
  "guestCount": 4,
  "createdAt": 1794553259818
}
```

- 非房主、非管理员访问时，`streamKey`、`streamId` 被移除，`passwordHash` 永不返回。
- `status` 会实时向 MediaMTX 查询并回写；MediaMTX 不可达时退回库中状态。
- `whepUrl` 由 `WEBRTC_BASE_URL` 拼接，默认 `http://localhost:8889`；生产必须改成公网可达地址（如 `https://live.example.com/webrtc`）。
- 私密房无密码返回 `code:3001`，密码错误返回 `code:3002`。

创建/重置推流返回：

```json
{
  "code": 0,
  "message": "ok",
  "data": {
    "provider": "selfhosted",
    "streamKey": "room_room_xxx_ab12cd34",
    "playbackUrl": "https://live.example.com/hls/room_room_xxx_ab12cd34/index.m3u8"
  }
}
```

推流地址：`rtmp://<host>:1935/<streamKey>`。

---

## 5. 弹幕 `/api/danmaku`

| 方法 | 路径 | 鉴权 | 说明 |
|---|---|---|---|
| POST | `/api/danmaku/send` | 可选 | 发送弹幕；登录用户用 JWT 身份，游客传 `guestId` |
| GET | `/api/danmaku/list?roomId=&since=` | 公开 | 增量拉取，`since` 为毫秒时间戳 |
| GET | `/api/danmaku/recent?roomId=` | 公开 | 最近一屏弹幕（进房回填） |

```jsonc
// POST /api/danmaku/send
{
  "roomId": "room_xxx",
  "content": "主播好",
  "guestId": "g_xxx",     // 游客必传
  "name": "游客123",       // 可选，未登录时的显示名
  "avatar": "https://..." // 可选
}
```

发送成功后服务端向房间广播 `danmaku` 事件；命中敏感词返回 `code:4002`，被禁言返回 `code:1003/1004`。

---

## 6. 礼物 `/api/gift`

| 方法 | 路径 | 鉴权 | 说明 |
|---|---|---|---|
| GET | `/api/gift/list` | 公开 | 礼物列表（默认 5 种：小心心/玫瑰花/跑车/火箭/皇冠） |
| POST | `/api/gift/send` | 登录 | 送礼，扣余额并给主播入账 |
| GET | `/api/gift/room-rewards?roomId=` | 公开 | 房间打赏记录 |
| GET | `/api/gift/earnings?days=14` | 登录 | 主播收益统计，默认 14 天 |

```jsonc
// POST /api/gift/send（count 1-100）
{ "roomId": "room_xxx", "giftId": "rocket", "count": 1 }
```

余额不足返回 `code:2001`；成功广播 `gift` 事件。

---

## 7. 钱包与充值 `/api`

> 这两个控制器没有 `@Controller` 前缀，路由直接位于 `/api` 根下。

| 方法 | 路径 | 鉴权 | 说明 |
|---|---|---|---|
| GET | `/api/balance` | 登录 | 余额：`coins`/`totalRecharged`/`totalWithdrawn` |
| GET | `/api/balance/transactions?limit=50` | 登录 | 资金流水，上限 100 |
| GET | `/api/withdrawal/distribute` | 登录 | 提现收款账户 |
| POST | `/api/withdrawal/distribute` | 登录 | 设置收款账户 |
| POST | `/api/withdrawal/request` | 登录 | 发起提现，冻结等额资金 |
| POST | `/api/payment/create-order` | 登录 | 创建充值订单，限流 10/60s |
| GET | `/api/payment/orders?limit=20` | 登录 | 我的充值订单 |
| POST | `/api/payment/claim` | 登录 | 声明已转账（收款码渠道），转人工核账 |
| POST | `/api/payment/order-sync` | 登录 | 主动向网关同步订单状态 |
| ALL | `/api/payment/callback/:provider` | 公开 | 支付网关异步通知（易支付 get、Stripe 用 rawBody 验签） |

```jsonc
// POST /api/withdrawal/distribute
{ "payeeId": "alipay_account", "payeeName": "张三" }

// POST /api/withdrawal/request（amount 为星币数量，受 min_withdrawal / withdrawal_fee 限制）
{ "amount": 100 }

// POST /api/payment/create-order
{ "coins": 1000, "provider": "manual" }

// POST /api/payment/claim
{ "orderId": "po_xxx", "payerNote": "转账备注", "screenshotUrl": "https://..." }

// POST /api/payment/order-sync
{ "orderId": "po_xxx" }
```

`create-order` 响应：

```json
{
  "orderId": "po_xxx",
  "amount": 10,
  "coins": 1000,
  "remarkCode": "A1B2C3",
  "payResult": { "type": "qrcode", "payload": "..." }
}
```

- `amount` 单位元，`coins` 为到账星币，汇率取后台 `gift_coin_ratio`（默认 1 元 = 100 币）。
- `payResult.type` 为 `form`（跳转表单）、`url`（跳转链接）、`qrcode`（二维码内容）。
- 订单状态：`pending`（待支付）、`pending_review`（用户声明已转账，待核账）、`paid`、`failed`、`refunded`、`expired`。
- 提现状态：`pending`、`processing`、`completed`、`rejected`。

### 支付方式列表

| 方法 | 路径 | 鉴权 | 说明 |
|---|---|---|---|
| GET | `/api/payment/providers` | 公开 | 当前可用支付渠道，`data.providers`；默认只有 `manual` |

内置渠道名：`manual`（收款码人工核账）、`epay`（易支付）、`alipay`、`wechat`、`stripe`、`mock`（仅联调）。渠道需在后台配置并启用后才会出现在该列表。

---

## 8. 红包 `/api/redpacket`

| 方法 | 路径 | 鉴权 | 说明 |
|---|---|---|---|
| POST | `/api/redpacket/create` | 登录 | 发红包，从余额扣款 |
| POST | `/api/redpacket/claim` | 登录 | 抢红包 |
| GET | `/api/redpacket/list?roomId=` | 公开 | 房间红包列表 |

```jsonc
// POST /api/redpacket/create
{ "roomId": "room_xxx", "total": 100, "count": 10, "mode": "random" }  // mode: random | equal

// POST /api/redpacket/claim
{ "redpacketId": "rp_xxx" }
```

`create` 返回 `{ id }`；`claim` 返回 `{ amount }`。失败码：6001 重复领取、6002 过期、6003 已领完、2001 余额不足。广播事件 `redpacket.created` / `redpacket.claimed`。

---

## 9. 抽奖 `/api/lottery`

| 方法 | 路径 | 鉴权 | 说明 |
|---|---|---|---|
| POST | `/api/lottery/create` | 登录 | 主播创建抽奖（仅房主） |
| POST | `/api/lottery/join` | 登录 | 参与抽奖 |
| POST | `/api/lottery/draw` | 登录 | 开奖（仅房主） |
| GET | `/api/lottery/get?roomId=` | 公开 | 房间当前抽奖（无则 `data=null`） |
| GET | `/api/lottery/history?roomId=` | 公开 | 历史抽奖 |

```jsonc
// POST /api/lottery/create
{ "roomId": "room_xxx", "title": "抽一个幸运观众", "winnerCount": 1, "durationSec": 60 }

// POST /api/lottery/join
{ "lotteryId": "lt_xxx" }

// POST /api/lottery/draw
{ "lotteryId": "lt_xxx" }
```

`create` 返回 `{ id, endsAt }`；`draw` 返回 `{ winners, winnerNames }`。广播事件 `lottery.started` / `lottery.joined` / `lottery.drawn`。

---

## 10. 录播 `/api/recording`

| 方法 | 路径 | 鉴权 | 说明 |
|---|---|---|---|
| GET | `/api/recording/list?roomId=` | 公开 | 房间录播列表（本地 + 流服务，倒序） |
| GET | `/api/recording/download?recordingId=` | 公开 | 取下载地址 `{ url }` |
| POST | `/api/recording/share-create` | 登录 | 创建分享链接（房主或有 `recordings.*` 权限） |
| GET | `/api/recording/share-info?token=` | 公开 | 分享详情 |
| GET | `/api/recording/share-list?roomId=` | 登录 | 房间的分享列表 |
| POST | `/api/recording/share-revoke` | 登录 | 撤销分享 |

```jsonc
// POST /api/recording/share-create
{ "recordingId": "rec_xxx", "permanent": false }   // 默认 7 天有效

// POST /api/recording/share-revoke
{ "token": "..." }
```

---

## 11. 房间治理 `/api`

> 无控制器前缀，路由直接在 `/api` 下。

| 方法 | 路径 | 鉴权 | 说明 |
|---|---|---|---|
| POST | `/api/room-moderators-manage` | 登录（房主/房管/管理员） | 任命/撤销房管 |
| GET | `/api/room-moderators-list?roomId=` | 公开 | 房管列表 |
| POST | `/api/room-user-mute` | 登录（房主/房管/管理员） | 禁言用户或游客 |
| POST | `/api/room-user-unmute` | 登录（房主/房管/管理员） | 解除禁言 |
| GET | `/api/room-muted-users?roomId=` | 公开 | 当前禁言名单 |
| GET | `/api/room-moderation-log?roomId=` | 公开 | 房间操作日志 |
| POST | `/api/report-create` | 登录 | 举报房间/弹幕/用户 |

```jsonc
// POST /api/room-moderators-manage
{ "roomId": "room_xxx", "targetUserId": "u_xxx", "action": "add" }   // add | remove

// POST /api/room-user-mute
{ "roomId": "room_xxx", "userId": "u_xxx", "guestId": "g_xxx", "name": "昵称", "durationSec": 600 }

// POST /api/room-user-unmute
{ "roomId": "room_xxx", "identity": "u_xxx" }   // 注册用户传 userId，游客传 guestId

// POST /api/report-create
{ "roomId": "room_xxx", "danmakuId": "dm_xxx", "targetUserId": "u_xxx", "reason": "辱骂" }
```

禁言成功广播 `mute` 事件，被禁言者立即收到提示。

---

## 12. 管理后台 `/api/admin`

全部需要管理员身份。标注「超管」的额外要求 `is_super_admin`。

### 12.1 概览与配置

| 方法 | 路径 | 鉴权 | 说明 |
|---|---|---|---|
| GET | `/api/admin/stats` | 管理员 | 用户数/房间数/公开房间数/待处理提现 |
| GET | `/api/admin/trends?days=14` | 管理员 | 近 7-30 天新增用户/房间/充值 |
| GET | `/api/admin/config` | 管理员 | 全部系统配置 |
| POST | `/api/admin/config-update` | 管理员 | 更新系统配置（键值对） |
| POST | `/api/admin/announcement` | 管理员 | 发布全站公告 `{title, content}` |
| GET | `/api/admin/features` | 管理员 | 功能开关 |
| POST | `/api/admin/features-update` | 管理员 | 更新开关（布尔/字符串键值对） |
| POST | `/api/admin/broadcast-reload` | 管理员 | 强制所有在线页面刷新 |

### 12.2 用户

| 方法 | 路径 | 鉴权 | 说明 |
|---|---|---|---|
| GET | `/api/admin/users` | 管理员 | 用户列表 |
| POST | `/api/admin/user-flag` | 管理员 | 封禁/禁言单个用户 |
| POST | `/api/admin/users-batch-flag` | 管理员 | 批量封禁/禁言 |
| POST | `/api/admin/user-update` | 管理员 | 修改昵称/邮箱/头像 |
| POST | `/api/admin/user-password` | 管理员 | 重置用户密码 |
| GET | `/api/admin/user-transactions?userId=&limit=20` | 管理员 | 用户资金流水 |
| POST | `/api/admin/balance-adjust` | 管理员 | 手工调整余额（正负均可，写审计） |
| GET | `/api/admin/invites/codes` | 管理员 | 邀请码列表，每个码带汇总：`users` 注册人数、`payers` 充值人数、`paidFen` 充值金额（分）、`paidCoins`、`spend`、`refund`、`income`、`balance`；另有 `uncoded` = 没填邀请码的账号数（权限 `users.read`） |
| GET | `/api/admin/invites/users?code=PROMO2026` | 管理员 | 账号明细：某个邀请码注册的账号，每个带充值 / 消费 / 收入汇总；不传 `code` = 全部账号（权限 `users.read`） |
| POST | `/api/admin/invite-create` | 管理员 | 新建邀请码（权限 `users.invite`）；统一存大写，重复返回 409；超级管理员 / 管理员角色不限数量，其他账号限 1 个 |
| POST | `/api/admin/invite-update` | 管理员 | 改备注 / 停用或启用（权限 `users.invite`）；停用后不能再用来注册，已注册的照常统计 |

```jsonc
// POST /api/admin/invite-create（邀请码 2–32 位，字母 / 数字 / 下划线 / 连字符）
{ "code": "promo2026", "remark": "地推" }

// POST /api/admin/invite-update（两项都可选）
{ "code": "PROMO2026", "remark": "新备注", "disabled": true }

// GET /api/admin/invites/users 的一行。金额单位：充值金额是「分」，其余都是「币」
{
  "id": "u_xxx", "username": "alice", "name": "alice", "email": "a@example.com",
  "inviteCode": "PROMO2026",        // null = 注册时没填
  "createdAt": 1733500000000, "banned": false,
  "coins": 20,                      // 当前余额
  "orderCount": 2, "paidFen": 1980, "paidCoins": 1980,   // 已核账的充值订单
  "spend": 100,                     // 花出去的币（没减退款）
  "refund": 0,                      // 没花成退回来的币（红包 / 连麦 / 私密通话退款）
  "income": 5,                      // 收礼、抢红包等别人给的钱
  "withdrawal": 0, "adminAdjust": 0,
  "spendByType": { "gift_send": 80, "redpacket_send": 0, "mic_pay": 0, "pv_pay": 0, "vip_pay": 20, "room_fee": 0, "lottery_fee": 0 },
  "lastSpendAt": 1733500123456      // 最后一次消费的时间；没消费过是 null
}
```

邀请统计的口径：「消费」= 花出去的币（送礼、发红包、连麦、私密通话、会员、付费房、抽奖）减去退回，即 `spend - refund`；
「充值」= 已核账的充值订单（`payment_orders.status = 'paid'`）；管理员调整和提现单列，都不算消费。

```jsonc
// POST /api/admin/user-flag
{ "userId": "u_xxx", "field": "banned", "value": true }     // field: banned | muted

// POST /api/admin/users-batch-flag
{ "userIds": ["u_1", "u_2"], "field": "banned", "value": true }

// POST /api/admin/user-update
{ "userId": "u_xxx", "name": "新昵称", "email": "x@example.com", "avatarUrl": "https://..." }

// POST /api/admin/user-password
{ "userId": "u_xxx", "password": "新密码" }

// POST /api/admin/balance-adjust
{ "userId": "u_xxx", "delta": 100, "reason": "活动补偿" }
```

### 12.3 房间与录播

| 方法 | 路径 | 鉴权 | 说明 |
|---|---|---|---|
| GET | `/api/admin/rooms` | 管理员 | 房间列表 |
| POST | `/api/admin/room-update` | 管理员 | 修改房间信息 |
| POST | `/api/admin/room-ban` | 管理员 | 封禁/解封房间 |
| POST | `/api/admin/room-delete` | 管理员 | 删除房间 |
| POST | `/api/admin/rooms-batch` | 管理员 | 批量封禁/解封/删除 |
| GET | `/api/admin/recordings` | 管理员 | 录播列表 |
| POST | `/api/admin/recording-delete` | 管理员 | 删除录播 |
| POST | `/api/admin/recordings-batch-delete` | 管理员 | 批量删除录播 |
| GET | `/api/admin/danmaku?roomId=` | 管理员 | 房间弹幕（治理用） |

```jsonc
// POST /api/admin/room-update
{ "roomId": "room_xxx", "title": "标题", "isPublic": true, "category": "游戏", "announcement": "公告" }

// POST /api/admin/room-ban
{ "roomId": "room_xxx", "banned": true }

// POST /api/admin/rooms-batch
{ "roomIds": ["room_1"], "action": "ban" }      // ban | unban | delete

// POST /api/admin/recordings-batch-delete
{ "recordingIds": ["rec_1", "rec_2"] }
```

### 12.4 提现与订单

| 方法 | 路径 | 鉴权 | 说明 |
|---|---|---|---|
| GET | `/api/admin/withdrawals?status=pending` | 管理员 | 提现列表，默认 pending |
| POST | `/api/admin/withdrawal-process` | 管理员 | 审核单笔（通过/驳回） |
| POST | `/api/admin/withdrawals-batch` | 管理员 | 批量审核 |
| GET | `/api/admin/orders?status=` | 管理员 | 充值订单列表 |
| POST | `/api/admin/order-complete` | 管理员 | 收款码核账：确认到账并入币 |
| POST | `/api/admin/order-reject` | 管理员 | 收款码核账：驳回 |

```jsonc
// POST /api/admin/withdrawal-process
{ "id": "wd_xxx", "action": "approve" }     // approve | reject

// POST /api/admin/withdrawals-batch
{ "ids": ["wd_1", "wd_2"], "action": "reject" }

// POST /api/admin/order-complete
{ "orderId": "po_xxx" }

// POST /api/admin/order-reject
{ "orderId": "po_xxx" }
```

### 12.5 角色与权限（RBAC）

角色 = 身份 + 后台权限 + 权益。内置 `super_admin`（超级管理员）、`admin`（管理员）、
`member`（会员：与充值 VIP 同权益）、`broadcaster`（主播：可直接开播）、`user`（普通用户）；
内置角色不能修改/删除，可另建自定义角色。一个账号可挂多个角色。
**账号的后台权限和身份全部由角色决定**：账号没有单独的后台权限，角色权限并集生效；
旧的 `user_admin_permissions` 账号级权限表已停用，不再参与鉴权。
角色分配权限 `users.roles` 可以授予非超管账号：可以给账号分配 / 移除角色，
但不能分配权限超过自己的角色，也不能分配 / 取消超级管理员（超管仍可操作）。

| 方法 | 路径 | 鉴权 | 说明 |
|---|---|---|---|
| GET | `/api/admin/roles` | 超管或 `users.roles` | 角色列表（含权限、权益、是否内置、手动分配人数） |
| GET | `/api/admin/role-users` | `users.roles` | 角色分配页的账号列表（只含昵称 / 用户名 / 角色，不含邮箱余额） |
| POST | `/api/admin/role-create` | 超管 | 新建自定义角色 |
| POST | `/api/admin/role-update` | 超管 | 改自定义角色（内置角色拒绝） |
| POST | `/api/admin/role-delete` | 超管 | 删除未被使用的自定义角色 |
| POST | `/api/admin/user-roles-set` | `users.roles` | 覆盖设置用户的多个角色；不能越权分配 |
| POST | `/api/admin/user-role-set` | `users.roles` | 旧单角色接口，`roleId=null` 表示只保留普通用户默认身份 |

```jsonc
// POST /api/admin/role-create / role-update（role-update 多传 roleId）
{
  "name": "客服",
  "description": "接待用户",
  "permissions": ["users.read", "users.invite"],
  "grantsVip": false,
  "grantsBroadcast": false,
  "grantsExternalSource": false
}

// POST /api/admin/user-roles-set
{ "userId": "u_xxx", "roleIds": ["member", "broadcaster"] }
```

权限点：`system.*`、`users.*`、`stats.read`、`rooms.*`、`moderation.*`、`recordings.*`、`withdrawals.*`、`orders.read`、`audit.read`，`*` 表示全部。

### 12.6 审计与内容治理

| 方法 | 路径 | 鉴权 | 说明 |
|---|---|---|---|
| GET | `/api/admin/audit?limit=100` | 管理员 | 管理操作审计日志 |
| GET | `/api/admin/sensitive-words` | 管理员 | 敏感词列表 |
| POST | `/api/admin/sensitive-word-add` | 管理员 | 添加敏感词 |
| POST | `/api/admin/sensitive-word-remove` | 管理员 | 删除敏感词 |
| GET | `/api/admin/reports?status=` | 管理员 | 举报列表 |
| POST | `/api/admin/report-process` | 管理员 | 处理举报 |

```jsonc
// POST /api/admin/sensitive-word-add / remove
{ "word": "违禁词" }

// POST /api/admin/report-process
{ "reportId": "rp_xxx", "action": "resolve" }   // resolve | dismiss
```

### 12.7 支付网关（仅超管）

| 方法 | 路径 | 鉴权 | 说明 |
|---|---|---|---|
| GET | `/api/admin/payment-gateways` | 超管 | 各网关配置/启用状态 |
| GET | `/api/admin/payment-config?provider=epay` | 超管 | 读取网关配置 |
| POST | `/api/admin/payment-config-update` | 超管 | 更新网关配置 |

```jsonc
// POST /api/admin/payment-config-update
{ "provider": "epay", "config": { "pid": "...", "key": "...", "gateway": "..." } }
```

### 12.8 admin 全权治理：录播 / 房间管控 / 大盘统计

| 方法 | 路径 | 鉴权 | 说明 |
|---|---|---|---|
| POST | `/api/admin/rooms/:id/record` | 管理员 | 房间级录播开关 `{ enable: boolean }`，写 `rooms.record_enabled`；Worker 未启动时仍保存状态并返回提示 |
| POST | `/api/admin/rooms/:id/force-stop` | 管理员 | 强推下播：踢流 + 复位 idle + 广播断流提示（未开播 409） |
| GET | `/api/admin/rooms-active` | 管理员 | 在播房间列表（status='active'，含 viewerCount/streamKey/recordEnabled） |
| GET | `/api/admin/overview-v2` | 管理员 | 大盘 V2：usersTotal/roomsTotal/roomsLive/vodCount/giftTotalSum/recordEnabledState |
| GET | `/api/admin/gift-stats?limit=100` | 管理员 | 主播收礼 Top 榜（gift_receive 按主播聚合，总币数倒序，默认 100） |

```jsonc
// POST /api/admin/rooms/:id/record
{ "enable": true }
// 响应（Worker 未启动分支）
{ "ok": true, "roomId": "room_x", "recordEnabled": true, "workerAlive": false,
  "message": "录播 Worker 未启动，已保存开关状态" }

// POST /api/admin/rooms/:id/force-stop
{ "ok": true, "roomId": "room_x", "status": "idle", "streamKicked": true,
  "message": "已强制下播，房间内观众将收到断流提示" }

// GET /api/admin/gift-stats
[ { "rank": 1, "userId": "u_x", "username": "主播名", "giftCount": 12, "totalCoins": 5000 } ]

// GET /api/admin/overview-v2
{ "usersTotal": 10, "roomsTotal": 8, "roomsLive": 0, "vodCount": 3, "giftTotalSum": 16,
  "recordEnabledState": { "global": false, "rooms": [ { "roomId": "room_x", "title": "A", "status": "idle", "recordEnabled": false } ] } }
```

### 12.9 admin 观看权限（全权巡查）

admin（超管）进任意直播间免全部限制：付费房免票、免费房免试看、私密房免密码、被封禁房放行。相关短路点：

| 链路 | 位置 | 行为 |
|---|---|---|
| 房间详情 `GET /api/room/get` | `rooms.service.get` | `room.banned` 仅对 admin 放行 |
| 观看心跳 `POST /api/watch/heartbeat` | `vip.service.heartbeat` | admin → `mode=owner` 免计费/免试看 |
| WS 加入 `join_room` | `realtime.gateway.handleJoinRoom` | banned/密码房 admin 放行 |
| 进场特效 `room.entry` | 同网关 | admin 恒 VIP10 👑 / tier 3 最高档 |

---

## 13. 系统公开信息 `/api/system`

| 方法 | 路径 | 鉴权 | 说明 |
|---|---|---|---|
| GET | `/api/system/features` | 公开 | 功能开关（维护模式、开放注册、邮箱验证、邀请码栏、录制、抽奖等） |
| GET | `/api/system/announcement` | 公开 | 全站公告 |
| GET | `/api/system/config` | 公开 | 前端展示配置，不含密钥 |
| GET | `/api/system/app-latest` | 公开 | 最新 App 安装包（版本 / 相对下载地址 / 大小 / 更新时间）；服务器上没有安装包时四项为 `null` |

`GET /api/system/features` 返回：

```json
{
  "maintenanceEnabled": false,
  "maintenanceMessage": "",
  "registrationEnabled": true,
  "emailVerifyRequired": true,
  "inviteCodeEnabled": true,
  "recordingEnabled": false,
  "transcodingEnabled": false,
  "lotteryEnabled": true,
  "publicListEnabled": true
}
```

- `emailVerifyRequired`：注册是否必须邮箱验证码。只跟 `.env` 的 `EMAIL_VERIFY_REQUIRED` 走（后台「系统设置」的功能开关改不了它）；
  网页和 App 据此决定注册界面出不出邮箱和验证码栏。
- `inviteCodeEnabled`：注册界面出不出「邀请码（选填）」一栏（后台「系统设置 → 功能开关」可关，默认开）。关掉后注册接口收到 `inviteCode` 也报「邀请码无效」（不给「填了却没记」的错觉），不填照常注册。

`GET /api/system/config` 返回：

```json
{
  "currencyName": "星币",
  "currencySymbol": "SC",
  "currencyIcon": "/assets/coin.svg",
  "currencyAppVisible": false,
  "coinRatio": 100,
  "minWithdrawal": 10,
  "withdrawalFee": 20,
  "manualQrAlipay": "/assets/qr-alipay.png",
  "manualQrWechat": "/assets/qr-wechat.png",
  "manualPayTip": "转账时请在备注里填写订单备注码，到账后由管理员确认。"
}
```

`GET /api/system/app-latest` 返回（App「检查更新」用）。以服务器 `/downloads/` 目录里实际存在的 `dxg_v<版本>.apk` 为准，取版本最高的一个：

```json
{
  "version": "1.5.0",
  "url": "/downloads/dxg_v1.5.0.apk",
  "sizeBytes": 39244274,
  "updatedAt": 1764892800000
}
```

- `version` 取自文件名；`sizeBytes` 是文件大小；`updatedAt` 是文件修改时间（毫秒时间戳）。
- `url` 是相对路径：App 按自己当前连上的服务器地址补全（主域名被墙切到备用域名后，下载地址跟着切）。
- 目录不存在 / 没有安装包时四项都是 `null`（HTTP 仍是 200）。

---

## 14. 流媒体钩子与健康检查

| 方法 | 路径 | 鉴权 | 说明 |
|---|---|---|---|
| POST | `/api/stream/hook` | 内部 | MediaMTX 推流鉴权钩子；`action=publish` 时把房间置为 `active` |
| GET | `/api/health` | 公开 | 健康检查：`{status, redis, ts}` |

`POST /api/stream/hook` 由 MediaMTX 调用（`authHTTPAddress`），参数来自 query 或 JSON body（控制器合并两者）：

```json
{ "action": "publish", "path": "room_room_xxx_ab12cd34", "protocol": "rtmp" }
```

当前实现恒返回 `{"allowed":true}`，仅做状态同步，不做推流拒绝。**不要把它暴露成公开可调接口**，否则任何人都能伪造开播状态。

`GET /api/health` 响应：

```json
{ "code": 0, "message": "ok", "data": { "status": "ok", "redis": "up", "ts": 1794561293398 } }
```

只检查 Redis；MySQL 需另行监控。

---

## 14.5 TVBox 直播源 `/api/tvbox`

TVBox/OK影视/影视仓等壳 App 的直播源接口（**会员专享，token 化地址**）。
完整机制、接入步骤与局域网演示注意事项见 `docs/TVBox接入.md`。

| 方法 | 路径 | 鉴权 | 说明 |
|---|---|---|---|
| GET | `/api/tvbox/live.txt?token=` | TVBox token | TXT 格式（`大西瓜直播,#genre#` + `名称,HLS地址`） |
| GET | `/api/tvbox/m3u?token=` | TVBox token | `#EXTM3U` 格式 |
| GET | `/api/tvbox/config.json?token=` | TVBox token | 配置壳（live+epg，vod 暂空） |
| GET | `/api/tvbox/my-url` | 登录 | 下发个人专属三个订阅地址（token 30 天） |

- 频道 = active + 公开 + 无密码 + 有推流 key 的房间；名称含逗号转义为 `·`；
  播放地址走 `APP_BASE_URL/hls/<streamKey>/index.m3u8`（server 内置反代）。
- 前三个接口：无 token / token 无效 / 会员过期 → `403` 纯文本 `会员无效`
  （壳上表现为订阅失败）。token 在 `/tv` 页登录后复制（`my-url` 下发）。
- 响应头 `Content-Type: text/plain; charset=utf-8` +
  `Access-Control-Allow-Origin: *`。

**订阅源管理（后台；源目录自动同步相关）**

| 方法 | 路径 | 鉴权 | 说明 |
|---|---|---|---|
| GET | `/api/tvbox/subs` | 管理员 + `content.read` | 订阅列表。来自源目录的订阅带 `autoSync`、`syncSourceFile`、`nextSyncAt`、`lastSyncAt`、`lastSyncOk`、`lastSyncError`、`lastSyncSummary`（新增 / 更新 / 移除 / 重复等计数） |
| GET | `/api/tvbox/subs/auto-sync` | 管理员 + `content.read` | 源目录状态：`enabled`、`dir`、`exists`、`fileCount`、`pausedCount`、`intervalMinutes`、`lastScanAt`、`error` |
| POST | `/api/tvbox/subs/sync` | 管理员 + `content.import` | 立即同步一个来自源目录的订阅。body `{ id, force? }`；`force=true` 表示管理员确认源确实缩水了，不再拦骤减保护。返回本次同步的计数；失败时 `message` 是原因 |
| DELETE | `/api/tvbox/subs` | 管理员 + `content.import` | 删除订阅，连同它生成的直播间。来自源目录的订阅，它带进来的影视条目一并删除；返回里的 `sourceFile` 是对应的源文件名（不是来自目录的为 `null`）。文件还留在目录里的话，约一分钟后会重新导入 |
| DELETE | `/api/tvbox/subs/batch` | 管理员 + `content.import` | 批量删除，body `{ ids: [] }`；`sourceFiles` 是其中来自源目录的那些对应的文件名 |

源目录自动同步本身不需要调用接口：把源文件放进项目的 `sources/` 目录即可（见 `sources/README.md`、`docs/部署指南.md` 3.8）。

---

## 14.6 影视点播 `/api/vod`（TVBox-lite 直连版，会员专享）

管理员维护直连影视源（m3u8/mp4），用户浏览卡片、点击播放。
无爬虫解析引擎（TVBox 那种 JSON/MAC 配置解析不在本期范围）。

| 方法 | 路径 | 鉴权 | 说明 |
|---|---|---|---|
| GET | `/api/vod/list` | 登录 | 影视卡片列表（按 `sort` 升序）。**只回 `id/name/cover/category/sort`，绝不返回 url**；`?tag=<标签id>` 按标签筛选。后台上传的视频封面是站内地址，这里补成完整地址：主机取这次请求访问的域名（见 14.7「播放与封面」） |
| GET | `/api/vod/:id/play` | 登录 + **会员** | 播放地址下发 `{playUrl}`；非会员 `403 {"code":403,"message":"开通会员后可观看"}`。后台上传的视频（见 14.7）在这里下发带 12 小时签名令牌的本站地址，主机同样是这次请求访问的域名 |
| GET | `/api/admin/vod/list` | 管理员 | 直链全量列表（含 url）。**不含**后台上传的视频（它们由 14.7 的视频库管理） |
| POST | `/api/admin/vod/create` | 管理员 | 新增 `{name, url, cover?, category?, sort?, tagIds?}`；url 须 http(s)/rtmp(s) 开头 ≤512 |
| PUT | `/api/admin/vod/update` | 管理员 | 更新 `{id, ...同上（均可选，未传保持原值）}`；对上传的视频调用会被拒绝（提示去视频库操作） |
| DELETE | `/api/admin/vod/delete` | 管理员 | 删除 `{id}`；对上传的视频调用会被拒绝 |

- 表 `vod_sources`（迁移 `apps/server/db/migrations/011_vod.sql`）：
  `id VARCHAR(32) PK / name / url / cover 可空 / category 默认'电视剧' / sort 默认0 / created_at BIGINT`，预置 3 条公开测试流
- 安全约定：列表接口永不带地址字段；url 仅在 play 接口按需下发且校验会员
  （`memberships.expires_at > now`，与 `/vip/status` 同一判定）
- 前台：Web `/vod`（卡片墙+分类 chips+👑会员专享角标，点卡片拿 playUrl 播放，
  非会员弹 VipDialog）；Android 底部「🎬 影视」tab（VodScreen，同套会员 gate，
  非会员引导去「我的」页开会员）
- 管理后台：并入「📦 内容源管理」合并页 `/admin/content`（侧栏「📦 内容源管理」，三 tab：
  🎬 影视点播 / 📺 外部直播源 / 🤖 TVBox 订阅）；旧路由 `/admin/vod`、`/external`（有权限态）
  均重定向到 `/admin/content` 避免死链
- 单测：`apps/server/src/vod/vod.controller.spec.ts`（列表排序与无 url 断言、
  未登录 401 由 AuthGuard 保证、会员/非会员 play、admin CRUD 校验与 NOT_FOUND、上传视频的 play 与直链接口拒改、
  走备用域名进来时封面 / 播放地址按请求的主机拼）

---

## 14.7 视频库（后台上传视频）`/api/admin/vod-upload`、`/api/vod-media`、`/api/vod-cover`

管理员把本地视频传到本站：浏览器分片上传（每片 8MB）→ 服务端合并 → 用 ffprobe 看编码 →
原样保留 / 重新封装 / 转成 MP4（H.264）→ 截封面 → 写入 `vod_sources`（`url = local://<上传id>`）并绑定标签。
处理完成的视频就是一条普通影视条目：用户在 `/vod` 按标签筛选、`/api/vod/:id/play` 拿地址观看，会员校验不变，网页和 App 都不用改。

**管理接口**（`/api/admin/vod-upload/*`，管理员 + 权限点 `content.upload`；超管恒可）

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/config` | `{maxBytes, chunkSize, allowExts, policy, freeBytes}`：单个上限、分片大小、允许的扩展名、转换策略、磁盘剩余 |
| POST | `/init` | `{fileName, size, mime?, title?, category?, tagIds?}` → `{id, chunkSize, received, resumed}`。同一管理员、同名同大小的「上传中」会话直接复用（`received` = 已收到的分片序号，续传用）。同时最多 5 个未完成的上传 |
| PUT | `/chunk?uploadId=&index=` | 请求体 = 这一片的二进制（`application/octet-stream`），服务端流式写盘；同一片重发是幂等的 |
| GET | `/status?uploadId=` | `{id, status, received, bytesReceived, total, progress, vodId, error}` |
| POST | `/complete` | `{id}`：分片齐全 → 状态 `merging` 并交给后台处理（立即返回，页面轮询 status / list） |
| POST | `/abort` | `{id}`：放弃还在上传的（删分片和记录）；已在处理 / 完成的返回 409 |
| GET | `/list?status=&tag=&kw=&page=&pageSize=` | `{total, items}`：视频库列表。`status` = `uploading/merging/processing/ready/failed`，`tag` 标签 id，`kw` 标题 / 文件名 |
| POST | `/update` | `{id, title?, category?, sort?, tagIds?}`：入库前改上传记录，入库后改影视条目 |
| POST | `/delete` | `{id}`：连文件一起删（正在处理的先取消）；入库了的连影视条目一起删 |
| POST | `/batch-delete` | `{ids}` → `{removed}` |
| POST | `/reprocess` | `{id}`：处理失败的重新排队（原片或成品还在才行） |

列表条目：`{id, vodId, title, category, sort, tagIds, fileName, size, fileSize, status, error, durationMs, width, height, transcoded, cover, playCount, progress, createdAt}`；
`cover` 是站内地址 `/api/vod-cover/<上传id>`，`progress` 只对上传中 / 处理中有意义（0-100）。

**播放与封面**（不带登录态：网页播放器和 App 都不带请求头，凭据在地址里）

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/vod-media/:id/:token/video` | `:token` 是 `/api/vod/:id/play` 下发的签名令牌（`scope=vod`、绑定视频 id、12 小时有效）；校验不过 403。响应支持 `Range`（`sendFile`），`Cache-Control: private, max-age=3600, no-transform` |
| GET | `/api/vod-cover/:uploadId` | 封面图（公开，`max-age=86400`） |

- 地址里的主机是**这次请求访问的域名**（`Host` 头，含端口；`/api/vod/list`、`/api/vod/hot` 里补全的封面地址同理），协议取后台的「站点对外地址」：
  用户走备用域名 / IP 进来，拿到的就是备用域名 / IP 的地址，App 自动切换域名后照样能播能显示封面。
  请求的主机是 localhost / 回环 / 容器内部名字时（代理没透传、内部调用）沿用「站点对外地址」。实现：`apps/server/src/common/site-base.ts`。

- 状态流转：`uploading → merging → processing → ready`，任一步出错 → `failed`（`error` 里是原因，可 `/reprocess`）。
  平台重启后 `merging / processing` 的任务自动接着做；48 小时没动静的 `uploading` 会话每小时清一次。
- 带 `scope` 的令牌（播放地址、TVBox 订阅）不能当登录态用（`verifySessionToken` 直接拒绝）。
- 配置：`VOD_DIR`（文件根目录，Docker 部署是数据卷 `/app/videos`）；后台「系统设置 → 影视 · 视频上传」里的
  `vod_upload_max_mb`（默认 5120）、`vod_upload_transcode`（`auto` / `off`）。
- 表 `vod_uploads`（迁移 `032_vod_uploads.sql`）。
- 单测：`apps/server/src/vod-upload/vod-upload.util.spec.ts`（分片规划、ffprobe 解析、处理决策、ffmpeg 参数）、
  `vod-upload.service.spec.ts`（真实临时目录 + mock 数据库：会话 / 分片 / 完成 / 列表 / 编辑 / 删除 / 重试 / 播放地址与令牌 / 路径限制）、
  `vod-upload-process.spec.ts`（用真实的 ffmpeg / ffprobe 把合并 → 探测 → 保留 / 重新封装 / 转码 → 封面 → 入库整条链路跑一遍，
  含重启续跑与取消；机器上没有 ffmpeg 时整组跳过）、`apps/server/src/common/site-base.spec.ts`（地址的主机替换规则）。

---

## 15. Socket.IO

- 地址：`http://<host>:3000/socket.io`（默认命名空间 `/`，与页面同源）
- 鉴权：握手 `auth.token`（推荐 App/RN），其次 `Authorization` 请求头（`Bearer` 方案），最后 Cookie `session`
- 房间模型：每个直播间对应服务端房间 `room:<roomId>`，一个连接同一时间只属于一个直播间（加入新房自动退出旧房）

### 15.1 客户端 → 服务端

| 事件 | 载荷 | 说明 |
|---|---|---|
| `join_room` | `{ roomId, password? }` | 加入直播间；私密房需密码，失败收 `join_denied` |
| `leave_room` | `{ roomId }` | 离开直播间 |
| `heartbeat` | 无 | 心跳，服务端回 `pong` |

```js
import { io } from "socket.io-client";

const socket = io("https://live.example.com", {
  auth: { token: localStorage.getItem("token") },   // 未登录可不传
  transports: ["websocket", "polling"],
});

socket.emit("join_room", { roomId: "room_xxx", password: "1234" });

socket.on("join_denied", ({ roomId, reason }) => {
  // reason: "unavailable"（房间不存在/被封） | "password"（密码错误）
});

setInterval(() => socket.emit("heartbeat"), 25000);
socket.on("pong", ({ ts }) => {});
```

> 在线人数由 REST `POST /api/room/:roomId/heartbeat` 维护并广播 `presence`；Socket 的 `heartbeat` 只用于连接保活与延迟探测。

### 15.2 服务端 → 客户端

| 事件 | 载荷 | 触发时机 |
|---|---|---|
| `danmaku` | `{id, roomId, userId?, guestId?, name, avatar?, color?, content, ts}` | 有人发弹幕 |
| `gift` | `{id, roomId, fromUserId?, fromName, fromAvatar?, giftId, giftName, giftIcon?, count, price, ts}` | 有人送礼 |
| `presence` | `{roomId, viewerCount, registeredCount, guestCount}` | 在线人数变化 |
| `room.status` | `{roomId, status, ts}` | 房间状态变为 `idle`/`connected`/`active` |
| `redpacket.created` | `{id, roomId, total, count, mode, ts}` | 新红包 |
| `redpacket.claimed` | `{redpacketId, roomId, userName, amount, ts}` | 有人抢到红包 |
| `lottery.started` | `{id, roomId, title, winnerCount, ts}` | 抽奖开始 |
| `lottery.joined` | `{id, roomId, title, winnerCount, ts}` | 有人参与 |
| `lottery.drawn` | `{id, roomId, winners, winnerNames?, participants?, ts}` | 开奖 |
| `mute` | `{roomId, userId?, guestId?, durationSec?}` | 被禁言，前端应立即提示并禁发 |
| `system.reload` | `{reason, ts}` | 全站广播刷新（维护模式/管理员手动触发） |
| `join_denied` | `{roomId, reason}` | 仅发给发起加入的连接 |
| `pong` | `{ts}` | 心跳应答 |

前端接入顺序：`join_room` → 拉 `/api/danmaku/recent` 与 `/api/room/get` → 监听上述事件 → 定时 `heartbeat`。

---

## 16. 典型调用流程

### 16.1 登录 → 建房 → 推流

```bash
BASE=http://127.0.0.1:3000

# 1) 登录，保存 Cookie
curl -s -c cookie.txt -H "Content-Type: application/json" \
  -d '{"account":"alice","password":"你的密码"}' \
  "$BASE/api/auth/login"

# 2) 建房，拿到 streamKey / playbackUrl
curl -s -b cookie.txt -H "Content-Type: application/json" \
  -d '{"title":"测试直播","isPublic":true}' \
  "$BASE/api/room/create"

# 3) 推流（另开终端；streamKey 用上一步返回值）
ffmpeg -re -f lavfi -i "testsrc2=size=1280x720:rate=25" \
  -c:v libx264 -preset veryfast -tune zerolatency -pix_fmt yuv420p \
  -f flv "rtmp://127.0.0.1:1935/<streamKey>"

# 4) 确认房间已开播
curl -s "$BASE/api/room/get?roomId=<roomId>"

# 5) 确认 HLS 可播放
curl -s -o /dev/null -w "%{http_code}\n" "$BASE/hls/<streamKey>/index.m3u8"
```

### 16.2 Bearer 方式（App/脚本）

```bash
TOKEN=$(curl -s -H "Content-Type: application/json" \
  -d '{"account":"alice","password":"你的密码"}' \
  http://127.0.0.1:3000/api/auth/login | python3 -c 'import sys,json;print(json.load(sys.stdin)["data"]["token"])')

AUTH="Bearer $TOKEN"
curl -s -H "Authorization: $AUTH" http://127.0.0.1:3000/api/balance
```

### 16.3 送礼链路

1. `GET /api/gift/list` 取礼物与单价
2. `GET /api/balance` 确认余额
3. `POST /api/gift/send` 扣款并广播 `gift`
4. 主播侧 `GET /api/gift/earnings?days=14` 查看收益

---

依据：`apps/server/src` 下 15 个 controller 的装饰器与实际路由、`packages/shared/src/ws-events.ts` 事件定义、`packages/shared/src/error-codes.ts` 错误码；`/api/health`、`/api/system/config`、`/api/gift/list`、`/api/payment/providers`、`/api/room/list` 在本机 3000 端口实测返回一致。

文档生成日期：2026-11-13

---

## 附录 B：付费连麦（2026-11-14 新增，controller 数 15 → 16）

> 计费与麦位管理已实现并实测；**音视频通路（连麦者的画面/声音进入直播流）尚未实现**，见文末说明。

### 用户侧

| 方法 | 路径 | 鉴权 | 说明 |
|---|---|---|---|
| GET | `/api/mic/list?roomId=` | 可选 | 麦位信息：`enabled / priceCoins / maxSeats / activeSeats / myApplication`；房主额外返回 `pending`、`pendingCount`、`isOwner` |
| POST | `/api/mic/apply` | 必须 | body `{ roomId }`。**立即从申请者余额扣 `priceCoins`，转入房主钱包**，生成 `pending` 记录，扣完排队等房主同意 |
| POST | `/api/mic/end` | 必须 | body `{ applicationId }`。本人在麦 → 下麦（不退费）；本人在排队 → 撤销并**全额退款**；房主调用 → 结束该麦位 |

### 房主 / 管理员侧

| 方法 | 路径 | 鉴权 | 说明 |
|---|---|---|---|
| POST | `/api/mic/approve` | 房主/管理员 | body `{ applicationId }`，`pending → active`，占用麦位号 |
| POST | `/api/mic/reject` | 房主/管理员 | 拒绝并**全额退款**（`mic_refund` 双向流水） |
| GET | `/api/mic/owner-list?roomId=` | 房主/管理员 | 该房间全部排队 + 在麦记录 |

### 错误码

| code | 场景 |
|---|---|
| 403 | 未开启连麦 / 主播申请自己的麦 / 非房主操作 |
| 409 | 重复申请、麦位已满、申请已被处理（新增 `ErrorCode.CONFLICT = 409`） |
| 2001 | 余额不足（提示语带所需币数与当前余额） |

### 数据与配置

- 表 `mic_applications`：`id / room_id / user_id / user_name / seat_no / price_coins / status(pending|active|ended|rejected) / created_at / approved_at / ended_at / ended_by`
- 流水类型新增 `mic_pay`（观众扣款）、`mic_income`（房主入账）、`mic_refund`（退款）
- `system_config.config` 新增三个键：`mic_enabled`（默认 `true`）、`mic_price_coins`（默认 `100`）、`mic_max_seats`（默认 `3`）
- 迁移脚本：`apps/server/db/migrations/002_mic.sql`
- Socket 事件：`mic.updated`（载荷 `MicSeatMessage`，含 `roomId`，按房间广播）

### 计费规则（当前实现）

1. 申请即扣费，钱先到房主账上（托管语义），**拒绝/撤销全额退回**。
2. 已上麦后主动下麦或被房主结束：**不退款**。
3. 同一用户同一时刻只能有 1 个 `pending/active` 连麦（跨房间也校验）。
4. 一个用户同一房间重复申请直接 409，不重复扣费。

### 未实现（下一批）

- 连麦者音视频上行：需要 WHIP/WebRTC 推流（MediaMTX 已支持 WHIP）或 SRS 混流。
- 主播端画中画/多画面合成：当前直播间只播主播一路流。
- 连麦时长计费（现在是一次性买断一个麦位）。
