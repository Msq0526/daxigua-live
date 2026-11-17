# TVBox 直播源接入

大西瓜直播（毕业设计）提供 TVBox / OK影视 / 影视仓等壳 App 的直播源接口，
在电视大屏上像看电视一样观看全部在播频道。

> **会员专享**：电视频道模式仅对会员开放。TVBox 壳不支持登录态（无法带
> JWT/Cookie），因此采用「token 化地址」方案——个人专属订阅地址里带
> `?token=xxx`，后端校验 token 与会员状态。

---

## 1. 接口一览（均挂在 server 的 `/api` 前缀下）

| 接口 | 格式 | 适用壳 |
|---|---|---|
| `GET /api/tvbox/live.txt` | TVBox TXT（`分组,#genre#` + `名称,地址`） | TVBox、影视仓等大多数壳 |
| `GET /api/tvbox/m3u` | `#EXTM3U`（`#EXTINF:-1 tvg-logo="" group-title="大西瓜直播",名称`） | OK影视 / 部分影视仓版本 |
| `GET /api/tvbox/config.json` | TVBox 点播配置壳（live 内嵌 txt 直链 + epg） | 想只填一个地址的用户 |
| `GET /api/tvbox/my-url` | JSON：返回个人专属三个订阅地址（需登录，不校验会员） | Web「我的」/「电视频道模式」页 |

### 频道来源

- 只输出 **active（在播）+ 公开 + 无密码 + 有推流 key** 的房间；私密房、密码房、
  封禁房、未开播房间一律不出现。
- 房间名按 `rooms.title` 输出；名称里的半角/全角逗号会破坏「名称,地址」切分，
  统一替换为 `·`，换行符压成空格。
- 播放地址统一走 server `:3000` 的 `/hls` 反代（单端口部署，外网/局域网可达性与
  API 一致），不直连 MediaMTX `:8888`（仅监听本机时不可达）。
- 混流（连麦）进行中的房间自动切到 `mix_<roomId>` 合成流，与 Web 端行为一致。

### 响应头

- `Content-Type: text/plain; charset=utf-8`（TXT/M3U；config.json 同为 text/plain，
  部分壳对 application/json 的 config 反而解析失败）
- `Access-Control-Allow-Origin: *`（浏览器类壳跨域拉取）
- `Cache-Control: no-store`（频道列表随开播/下播实时变化）

---

## 2. 会员门禁：token 机制

### 2.1 为什么需要 token

TVBox 壳只有「配置地址」一个输入框，不能登录、不能带请求头。
所以把身份做成地址的一部分：

```
http://<host>:3000/api/tvbox/live.txt?token=<JWT>
```

### 2.2 token 从哪来

1. 在 Web 端登录（账号密码 / OAuth 均可）；
2. 打开「电视频道模式」页（`/tv`）或「我的」页；
3. 页面调用 `GET /api/tvbox/my-url`（带登录 Cookie），
   后端用同一个 `jwtSecret` 为你签发 **30 天专属 token**（payload 含
   `scope: "tvbox"`），并拼好三个完整订阅地址 + 二维码；
4. 复制地址或扫码填入壳即可。token 过期后回到该页重新复制即可（自动续期）。

### 2.3 校验逻辑（`apps/server/src/tvbox/tvbox.service.ts`）

| 场景 | 结果 |
|---|---|
| 无 token | `403` 纯文本 `会员无效`（壳上显示订阅失败） |
| token 签名错误 / 过期 / 不是本系统签发 | `403` `会员无效` |
| token 有效但用户无未过期 `memberships` 记录 | `403` `会员无效` |
| token 有效且会员 active | `200` 正常输出频道列表 |

口径与 `VipService.isVipActive` 一致：`memberships` 表存在
`expires_at > now` 的记录即会员生效。

### 2.4 安全说明（生产化前必读）

毕业设计为局域网演示场景，当前实现已知限制：

- **无鉴权接口的反面**：token 放 URL 明文，会进壳的配置文件与网络日志；
  token 本质是 JWT 快照（30 天），**泄露 = 会员权益泄露**，请勿分享。
  管理后台侧未提供 token 吊销——如需强制下线，更换 `JWT_SECRET` 可使全部
  token 失效（同时踢掉所有 Web 会话）。
- **生产需加**：
  - 独立 token 表（随机串、可吊销、可限设备数）替代 JWT 复用；
  - 全站 HTTPS（token 在 URL 里，HTTP 下会被中间链路看到）；
  - 对 `/api/tvbox/*` 做限流（复用 `assertRateLimit`）与访问日志脱敏；
  - 按设备维度下发不同 token，便于追责与单独吊销。
- `/api/tvbox/*` 目前无验证码/限流（壳不支持交互），公网部署请务必加网关层限流。

---

## 3. 三种接入方式

三个地址在「电视频道模式」页（登录 + 会员后）可复制/扫码，任选其一填入壳：

| 方式 | 填入位置 | 地址形态 |
|---|---|---|
| ① TXT 直链 | 配置地址 | `http://<host>:3000/api/tvbox/live.txt?token=…` |
| ② M3U 直链 | 配置地址 | `http://<host>:3000/api/tvbox/m3u?token=…` |
| ③ 配置 JSON | 配置地址 | `http://<host>:3000/api/tvbox/config.json?token=…` |

- 多数壳直接认 ①；OK影视/部分影视仓只认 ②；③ 适合「只填一个地址」的壳，
  epg 用公共 `http://epg.51zmt.top:8000/api/diyp/`（无节目时留空即可）。
- `<host>` 取决于观看位置，见下文「局域网演示注意事项」。

### 3.1 手机版（TVBox / OK影视 / 影视仓 App）

1. 安装壳 App（毕业设计演示用任意 TVBox 内核壳均可）；
2. 首页「配置地址」/ 设置 → 「配置地址」；
3. **扫码**：用壳内扫一扫对准 `/tv` 页对应二维码；或**手动粘贴**完整地址
   （注意保留 `?token=…`）；
4. 确定后返回首页，频道列表自动加载；点频道即可播放。

> 截图位：壳的「配置地址」输入框 + 填入后首页出现「大西瓜直播」分组的界面。

### 3.2 电视版（TVBox TV / 影视仓 TV）

1. U 盘或 adb 安装 TV 版壳，打开后按遥控器「设置」；
2. 选「配置地址」；
3. 输入完整地址——推荐用手机扫码后「截图传屏」或局域网内输入：
   电视遥控器输入 token 不现实，可在手机上先复制地址，通过微信「文件传输助手」
   / TV 助手类 App 传到电视剪贴板再粘贴；
4. 保存返回，频道墙自动出现；方向键换台，OK 键播放。

> 截图位：TV 版设置页「配置地址」+ 频道墙 OK 键播放界面。

---

## 4. 局域网演示注意事项

- **模拟器（Android Emulator）**：模拟器里的 `127.0.0.1` 是模拟器自己，
  访问宿主机要用 `10.0.2.2`。地址填：
  `http://10.0.2.2:3000/api/tvbox/live.txt?token=…`
  （前提：server 以 `HOST=0.0.0.0` 监听；当前 `.env` 是 `HOST=127.0.0.1`，
  模拟器演示时改为 `0.0.0.0` 并重启 server。）
- **真机 / 电视盒子**：与电脑同一 Wi-Fi，填电脑局域网 IP：
  ```
  # macOS 查本机局域网 IP
  ipconfig getifaddr en0
  ```
  地址形如 `http://192.168.x.x:3000/api/tvbox/live.txt?token=…`。
  同理需 `HOST=0.0.0.0`，且 macOS 防火墙放行 3000 端口。
- **`appBaseUrl` 一致性**：订阅地址里的播放地址由 `APP_BASE_URL` 拼出。
  演示时把 `.env` 的 `APP_BASE_URL` 改成 `http://<局域网IP>:3000` 再生成
  订阅地址，否则壳拿到的是 `127.0.0.1` 的播放地址，会「列表能刷出来、
  点进去黑屏」。改动后重新在 `/tv` 页复制一次地址（token 不用换）。
- **MediaMTX**：`/hls` 反代由 server 内置（`HLS_PROXY_TARGET` 指向
  `http://127.0.0.1:8888`），壳/电视无需直连 8888。

---

## 5. 输出示例

`GET /api/tvbox/live.txt?token=…`：

```
大西瓜直播,#genre#
小明的直播间,http://192.168.1.10:3000/hls/room_xxx/index.m3u8
脱口秀·之夜,http://192.168.1.10:3000/hls/room_yyy/index.m3u8
```

`GET /api/tvbox/m3u?token=…`：

```
#EXTM3U
#EXTINF:-1 tvg-logo="" group-title="大西瓜直播",小明的直播间
http://192.168.1.10:3000/hls/room_xxx/index.m3u8
```

`GET /api/tvbox/config.json?token=…`：

```json
{
  "live": [
    {
      "name": "大西瓜直播",
      "type": 0,
      "url": "http://192.168.1.10:3000/api/tvbox/live.txt?token=…",
      "epg": "http://epg.51zmt.top:8000/api/diyp/",
      "logo": ""
    }
  ],
  "vod": [],
  "_notice": "大西瓜直播（毕业设计）仅提供直播源，点播暂未开放"
}
```

无 token / 会员过期：`HTTP 403`，响应体纯文本 `会员无效`。

---

## 6. 单测与验收

- `apps/server/src/tvbox/tvbox.service.spec.ts`：15 例
  （txt/m3u/config 格式、active 过滤、名称逗号转义、混流切换、
  无 token 403 / 无效 token 403 / 过期会员 403 / 有效会员 200、my-url 地址下发）。
- `cd apps/server && npx vitest run` 全绿后，用 curl 验证：

```bash
# 无 token → 403 会员无效
curl -i "http://127.0.0.1:3000/api/tvbox/live.txt"
# 有效 token → 200 频道列表
curl -i "http://127.0.0.1:3000/api/tvbox/live.txt?token=<你的token>"
```
