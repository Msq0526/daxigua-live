# 本地支付接口（下单 / 查单 / 余额 / 回调）

根据对接文档封装的一个本地 Node.js HTTP 服务，文档公开的接口已全部覆盖：

- 上游创建订单：`POST /api/services/app/Api_PayOrder/CreateOrderPay`
- 上游订单查询：`POST /api/services/app/Api_PayOrder/QueryPayOrder`
- 上游余额查询：`POST /api/services/app/Api_PayOrder/QueryBalance`
- 本地创建订单：`POST /api/pay/create`
- 本地订单查询：`POST /api/pay/query`
- 本地余额查询：`POST /api/pay/balance`
- 本地异步回调：`POST /api/pay/notify`

商户号、商户密钥和 MD5 签名都由本地服务处理，调用方不需要、也不允许传 `mid` 和 `sign`。回调会完成验签、落盘，并可选转发给业务接口。无第三方依赖，Node.js 18.17+ 可直接运行。

> 文档中的异步回调已经实现。推荐把 `notifyUrl` 设置为 `https://你的域名/api/pay/notify`；用域名还是 IP、Nginx 如何只暴露回调路径见第 6 节和第 7 节。

## 1. 快速启动

```powershell
cd <项目>/services/pay-local-api
Copy-Item .env.example .env
notepad .env
npm start
```

也可以直接双击 `start.bat`。不需要执行 `npm install`。Linux 服务器部署见第 7 节。

启动成功后会看到：

```text
本地支付接口已启动
监听地址：http://127.0.0.1:3000
下单接口：POST http://127.0.0.1:3000/api/pay/create
查单接口：POST http://127.0.0.1:3000/api/pay/query
余额查询：POST http://127.0.0.1:3000/api/pay/balance
回调接收：POST http://127.0.0.1:3000/api/pay/notify
健康检查：GET  http://127.0.0.1:3000/health
回调落盘：<项目>/services/pay-local-api/data/pay-notifications.jsonl
回调转发：未配置（仅落盘）
上游地址：http://RfBseViEKZlMAmu7ArWO.itxt002.xyz
```

健康检查：

```powershell
Invoke-RestMethod -Uri 'http://127.0.0.1:3000/health'
```

## 2. 必填配置

打开 `.env`，至少填写商户信息：

```dotenv
MERCHANT_ID=你的商户号
MERCHANT_SECRET=你的商户密钥
DEFAULT_CHANNEL_CODE=你的通道编码
DEFAULT_NOTIFY_URL=https://pay.example.com/api/pay/notify
```

- `MERCHANT_ID` / `MERCHANT_SECRET`：对应文档里的 `mid`、`Secret`，在平台「个人信息」页面查看或向运营客服索要。
- `DEFAULT_CHANNEL_CODE`：对应文档里的 `channelCode`，下单请求不传时使用。
- `DEFAULT_NOTIFY_URL`：下单请求不传 `notifyUrl` 时使用，必须公网可访问、不能带查询参数。
- `UPSTREAM_BASE_URL` 默认就是文档给出的 API 域名。如果平台域名变化，改这一项即可。
- `DEFAULT_CHANNEL_CODE` / `DEFAULT_NOTIFY_URL` 也可以不配置，改为每次请求传入。

其余配置：

| 配置项 | 默认值 | 说明 |
| --- | --- | --- |
| `HOST` | `127.0.0.1` | 监听地址；改成非回环地址（如 `0.0.0.0`）时必须设置 `LOCAL_API_KEY` |
| `PORT` | `3000` | 本地端口 |
| `UPSTREAM_TIMEOUT_MS` | `15000` | 请求上游的超时时间（毫秒） |
| `LOCAL_API_KEY` | 空 | 本地访问密钥；设置后必须携带，非回环 `HOST` 时必填；回调接口不校验它 |
| `CALLBACK_STORE_PATH` | `data/pay-notifications.jsonl` | 回调 JSONL 落盘路径，相对路径以项目目录为基准 |
| `CALLBACK_FORWARD_URL` | 空 | 可选，验签后转发回调到业务接口；留空只落盘 |
| `CALLBACK_FORWARD_TIMEOUT_MS` | `5000` | 转发回调的超时时间（毫秒） |

## 3. 本地接口

### 3.1 创建订单

`POST /api/pay/create`

请求体支持 `application/json` 和 `application/x-www-form-urlencoded`。

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `merOrderTid` | 是 | 商户单号，1–30 位，只能包含字母、数字、`-`、`_` |
| `money` | 是 | 金额（元），最多 2 位小数，例如 `100.00` |
| `channelCode` | 否* | 通道编码；不传使用 `DEFAULT_CHANNEL_CODE` |
| `notifyUrl` | 否* | 回调地址；不传使用 `DEFAULT_NOTIFY_URL`，不能带查询参数 |
| `returnUrl` | 否 | 支付成功后的跳转地址 |
| `clientUserPayRemark` | 否 | 付款人备注，传了会返回并参与签名 |
| `clientUserId` | 否 | 商户端用户 ID |
| `clientUserName` | 否 | 商户端用户昵称 |
| `clientIp` | 否 | 用户真实 IP |

\* 上游接口要求 `channelCode` 和 `notifyUrl` 必填，所以本地请求或 `.env` 默认值至少要能提供其中一个。

金额会被规范化为两位小数，例如传 `100` 会按 `100.00` 发给上游。不要传 `mid`、`sign`，这两个字段由本地服务生成；传入会被拒绝。

PowerShell 示例：

```powershell
$json = @{
  merOrderTid         = 'ORDER_20261228_001'
  money               = '100.00'
  clientUserPayRemark = '测试订单'
} | ConvertTo-Json

$body = [System.Text.Encoding]::UTF8.GetBytes($json)

Invoke-RestMethod `
  -Method Post `
  -Uri 'http://127.0.0.1:3000/api/pay/create' `
  -ContentType 'application/json; charset=utf-8' `
  -Body $body
```

curl 示例：

```powershell
curl.exe -X POST "http://127.0.0.1:3000/api/pay/create" -H "Content-Type: application/json" --data-raw "{\"merOrderTid\":\"ORDER_20261228_001\",\"money\":\"100.00\"}"
```

成功时透传上游响应，格式类似：

```json
{
  "status": 0,
  "errMsg": null,
  "result": {
    "tid": "PK4712510946468534831",
    "merOrderTid": "2310140101445119",
    "payUrl": null,
    "payOrderStatus": 0,
    "money": 0
  },
  "milliseconds": 1
}
```

### 3.2 查询订单

`POST /api/pay/query`

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `merOrderTid` | 是 | 创建订单时使用的商户单号 |

```powershell
$json = @{ merOrderTid = 'ORDER_20261228_001' } | ConvertTo-Json

Invoke-RestMethod `
  -Method Post `
  -Uri 'http://127.0.0.1:3000/api/pay/query' `
  -ContentType 'application/json' `
  -Body $json
```

成功响应：

```json
{
  "status": 0,
  "errMsg": null,
  "result": {
    "tid": "PK4712510946468534831",
    "merOrderTid": "2310140101445119",
    "payUrl": null,
    "payOrderStatus": 1,
    "money": 100.00,
    "rate": 1,
    "ratecommion": 2
  }
}
```

订单状态 `payOrderStatus`：`0` 待处理、`1` 成功、`2` 失败、`3` 异常、`4` 超时关闭。

### 3.3 余额查询

`POST /api/pay/balance`

请求体传 `{}` 或空即可，不需要传任何业务字段，也不需要传 `mid`、`sign`。

```powershell
Invoke-RestMethod `
  -Method Post `
  -Uri 'http://127.0.0.1:3000/api/pay/balance' `
  -ContentType 'application/json' `
  -Body '{}'
```

成功响应：

```json
{
  "status": 0,
  "errMsg": null,
  "result": {
    "merName": "商户名称",
    "mid": "M200002",
    "Balance": 0
  }
}
```

上游请求只包含 `mid` 和 `sign`。

### 3.4 异步回调通知

`POST /api/pay/notify`

- Content-Type 必须是 `application/json`；
- 不需要 `LOCAL_API_KEY`，上游不会带这个头，回调通过 `sign` 验签；
- 文档要求的返回是纯文本 `success`（不是 JSON）。

把 `.env` 或下单请求里的回调地址设置为：

```text
https://pay.example.com/api/pay/notify
```

本地处理流程：

1. 校验回调 `sign`：排除 `sign`、过滤空值、ASCII 排序、末尾直接拼 `&商户密钥`、MD5 大写；
2. 校验 `merOrderTid`、`tid`、`money`、`status` 等必要字段；
3. 先把原始回调追加写入 `CALLBACK_STORE_PATH` 指定的 JSONL 文件；
4. 如果配置了 `CALLBACK_FORWARD_URL`，把原始 JSON 转发给业务接口，业务接口返回 2xx 才算成功；
5. 全部成功后返回 HTTP 200 和纯文本 `success`。

如果验签、字段、落盘或转发失败，会返回 HTTP 4xx/5xx 和纯文本 `fail`，让上游重试。转发超时或业务接口返回非 2xx 时，回调已经落盘，但仍返回 `fail`。

配置示例：

```dotenv
CALLBACK_STORE_PATH=data/pay-notifications.jsonl
CALLBACK_FORWARD_URL=http://127.0.0.1:8081/pay/notify
CALLBACK_FORWARD_TIMEOUT_MS=5000
```

- `CALLBACK_FORWARD_URL` 留空时只落盘，不转发，仍会返回 `success`；业务侧可以读取该文件，或继续使用查单接口。转发请求体是原始回调 JSON（保留 `sign`），并会带 `X-Request-Id`；不要把它指向本服务自己的 `/api/pay/notify`，否则会递归。
- 落盘文件每行一条：

```json
{"receivedAt":"2026-12-28T10:00:00.000Z","requestId":"...","payload":{"merOrderTid":"...","tid":"...","money":"499.00","status":1,"sign":"..."}}
```

- 上游可能重复通知，业务侧请按 `merOrderTid` 或 `tid` 做幂等。
- 回调接口需要公网可达，推荐只通过 Nginx 公开 `/api/pay/notify` 这一个路径，见第 7 节。

### 3.5 本地访问密钥

如果 `.env` 中设置了 `LOCAL_API_KEY`（或 `HOST` 不是本机回环地址，此时强制要求设置），创建订单、查单、余额查询请求必须二选一带上：

```text
X-API-Key: 你设置的密钥
Authorization: Bearer 你设置的密钥
```

回调接口 `/api/pay/notify` 不校验这个密钥，它使用支付平台的 `sign` 验签。`/health` 也不需要密钥。

## 4. 签名规则

本地服务自动完成签名，规则与文档一致：

1. 排除 `sign` 字段，过滤空值字段；
2. 参数名按 ASCII 字典序升序排列；
3. 拼成 `key1=value1&key2=value2&...`；
4. **末尾直接追加 `&商户密钥`**，不是 `&Secret=商户密钥`；
5. 对结果做 MD5，输出 32 位大写十六进制。

文档样例的待签名串为：

```text
channelCode=3333&merOrderTid=2310140101445119&mid=M200002&money=100.00&notifyUrl=https://localhost:44311&<商户密钥>
```

如果传了 `clientUserPayRemark`、`clientUserId`、`clientUserName`、`clientIp`、`returnUrl` 等可选字段，它们也会参与签名。只在请求里传了且非空的字段才会参与。

本地请求不需要自己算签名；直接调用 `/api/pay/create`、`/api/pay/query`、`/api/pay/balance` 即可。回调的验签由 `/api/pay/notify` 自动完成。

## 5. 返回与错误约定

- 上游正常业务响应会原样透传，包括上游的业务失败（通常 HTTP 200 且 `status: 1`）。
- 本地参数错误：HTTP 400。
- 本地 API Key 错误：HTTP 401。
- 请求体不是支持的 Content-Type：HTTP 415。
- 上游网络错误、上游 HTTP 非 2xx、上游返回非 JSON：HTTP 502。
- 上游超时：HTTP 504。
- 回调成功返回 HTTP 200 纯文本 `success`；验签、字段或处理失败返回 HTTP 4xx/5xx 纯文本 `fail`，让上游重试。
- 回调转发失败或超时，原始回调已落盘，但本服务仍返回 `fail`。
- 本地错误统一返回：

```json
{
  "status": 1,
  "errMsg": "具体错误信息",
  "result": null
}
```

响应头里的 `X-Request-Id` 可以用于和服务日志对照。

本地服务不会自动重试创建订单请求，避免重复下单。创建请求超时或结果不明时，建议用同一个 `merOrderTid` 调用查单接口确认状态。

## 6. 回调地址用域名还是服务器真实 IP？

**结论：生产环境优先使用「域名 + HTTPS」。** 只有在没有域名、并且服务器有固定公网 IP 时，才临时使用 IP。

推荐形式：

```text
https://pay.example.com/api/pay/notify
```

本服务的回调路径就是 `/api/pay/notify`。如果业务已经有其他回调服务，则填那个服务实际接收回调的路径，不能填本服务的 `/api/pay/create` 或 `/health`。

为什么优先用域名：

- 以后换服务器、换公网 IP 时，只需要改 DNS，不用改支付平台里的 `notifyUrl`。
- 可以正常配置 HTTPS 证书，避免回调金额、订单号、用户备注等明文传输。
- 方便经过 Nginx、WAF、CDN 做访问控制、日志和限流。
- IP 地址一旦变化，上游回调会直接失败。

什么情况下可以用真实 IP：

- 服务器有固定公网 IP。
- 云服务器要使用公网 IP / EIP，不是网卡上显示的 `10.x.x.x`、`172.16.x.x`、`192.168.x.x` 内网地址。
- 云安全组、防火墙、NAT 端口映射已经放行对应端口。
- 上游允许 HTTP；如果要求 HTTPS，使用 IP 还需要能匹配该 IP 的证书，成本和限制都更高。

临时 IP 形式示例：

```text
http://203.0.113.10:8080/api/pay/notify
```

不建议把 Node 的 `3000` 端口直接暴露公网。用域名时通常由 Nginx 监听 80/443，再转发到本机服务；Nginx 只应公开回调路径，不要顺带把 `/api/pay/create`、`/api/pay/query`、`/api/pay/balance` 暴露出去。

`notifyUrl` 还要满足：

- 必须是完整的 `http://` 或 `https://` 地址；
- 必须是公网可达地址，不能是 `127.0.0.1`、`localhost` 或内网 IP；
- 按对接文档要求不能携带 `?a=b` 这类查询参数；
- 用域名时，DNS 要解析到目标公网 IP，HTTPS 证书和 443 端口要先配置好；
- 在服务器上 `curl` 能访问，不代表上游一定访问得到，最好从公网另一台机器实际验证。

> 本服务的回调接收端点已经实现。Nginx 示例配置见 `deploy/nginx-pay-local-api.conf`，只反向代理 `/api/pay/notify`。

## 7. Linux 服务器部署

业务代码本身跨平台，Linux 上可以直接运行。新增了 `start.sh` 和 systemd 服务文件。

### 7.1 环境要求

- Node.js 18.17 或更高版本；
- 建议使用系统级安装的 Node，例如 `/usr/bin/node`，不要用某个用户的 nvm 路径，因为 systemd 服务运行在 `payapi` 用户下；
- 代码目录示例使用 `/opt/pay-local-api`，如果放到其他目录，需要同步修改 service 文件。

```bash
node -v
command -v node
```

### 7.2 上传与权限

把项目上传到服务器后，例如先放在 `/tmp/pay-local-api`，再执行：

```bash
sudo mkdir -p /opt/pay-local-api
sudo cp -a /tmp/pay-local-api/. /opt/pay-local-api/

# 创建低权限运行用户（用户已存在时会跳过）
id payapi >/dev/null 2>&1 || sudo useradd --system --user-group --home-dir /opt/pay-local-api --shell /usr/sbin/nologin payapi

sudo chown -R payapi:payapi /opt/pay-local-api
cd /opt/pay-local-api
sudo -u payapi cp .env.example .env
sudo -u payapi chmod +x start.sh
sudo -u payapi mkdir -p /opt/pay-local-api/data
sudo -u payapi chmod 700 /opt/pay-local-api/data
```

编辑配置：

```bash
sudo -u payapi nano .env
```

Linux 上常用的配置：

```dotenv
MERCHANT_ID=你的商户号
MERCHANT_SECRET=你的商户密钥
DEFAULT_CHANNEL_CODE=你的通道编码
DEFAULT_NOTIFY_URL=https://pay.example.com/api/pay/notify

HOST=127.0.0.1
PORT=3000
LOCAL_API_KEY=

CALLBACK_STORE_PATH=data/pay-notifications.jsonl
CALLBACK_FORWARD_URL=
CALLBACK_FORWARD_TIMEOUT_MS=5000
```

- `CALLBACK_STORE_PATH` 在样例中位于 `/opt/pay-local-api/data/pay-notifications.jsonl`，需要 systemd 对 `data` 目录有写权限。
- 如果配置了 `CALLBACK_FORWARD_URL`，指向你本机或内网的业务回调接口；业务接口返回 2xx 后才向外返回 `success`。
- 如果不需要转发，保持 `CALLBACK_FORWARD_URL=` 为空，回调只落盘。

保存后收紧权限，避免其他用户读取商户密钥：

```bash
sudo chown payapi:payapi .env
sudo chmod 600 .env
```

### 7.3 注册 systemd 服务

service 文件通过 `ReadWritePaths=/opt/pay-local-api/data` 允许回调落盘，所以先确保 7.2 中的 `data` 目录已经创建并且属于 `payapi`。如果修改了安装目录，需要同步修改 `WorkingDirectory`、`ReadWritePaths` 和 `ExecStart`。

```bash
sudo cp deploy/pay-local-api.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now pay-local-api
```

查看状态和日志：

```bash
sudo systemctl status pay-local-api --no-pager
sudo journalctl -u pay-local-api -f
```

验证：

```bash
curl http://127.0.0.1:3000/health
```

如果 `command -v node` 不是 `/usr/bin/node`，请修改 `/etc/systemd/system/pay-local-api.service` 里的 `ExecStart`，然后执行：

```bash
sudo systemctl daemon-reload
sudo systemctl restart pay-local-api
```

手动排障时可以使用：

```bash
sudo systemctl stop pay-local-api
sudo -u payapi ./start.sh
```

### 7.4 用域名和 Nginx 只公开回调

为了只让上游访问 `/api/pay/notify`，不要让 Node 直接监听公网。推荐：

1. 把域名解析到服务器公网 IP；
2. 申请 HTTPS 证书（示例配置使用 Let's Encrypt 路径）；
3. 使用 `deploy/nginx-pay-local-api.conf`，它只反代 `location = /api/pay/notify`，其他路径返回 404；
4. `.env` 保持 `HOST=127.0.0.1`；
5. 设置 `DEFAULT_NOTIFY_URL=https://pay.example.com/api/pay/notify`。

```bash
sudo cp deploy/nginx-pay-local-api.conf /etc/nginx/conf.d/pay-local-api.conf
sudo nano /etc/nginx/conf.d/pay-local-api.conf   # 替换域名和证书路径
sudo nginx -t
sudo systemctl reload nginx
```

这个 Nginx 配置不会公开 `/api/pay/create`、`/api/pay/query`、`/api/pay/balance`，它们仍然只允许本机访问。

### 7.5 关于其他对外访问

- 默认 `HOST=127.0.0.1`，只允许本机访问，适合由本机业务或 Nginx 调用。
- 如果要让其他机器直接调用创建/查单/余额接口，改成 `HOST=0.0.0.0`，并必须设置 `LOCAL_API_KEY` 和在云安全组/防火墙中放行端口；不设置时服务会拒绝启动。
- 无论用域名还是 IP，`/api/pay/create`、`/api/pay/query`、`/api/pay/balance` 都是能操作支付的接口，不要在没有鉴权的情况下公开到公网。
- 回调地址与本地监听地址是两件事：本地可以只监听 `127.0.0.1`，但回调地址必须是公网可达的域名或公网 IP。

## 8. 安全说明

- `.env` 已被 `.gitignore` 忽略，不要把商户密钥提交到代码仓库；Linux 上建议权限设为 `600`。
- 默认只监听 `127.0.0.1`。`HOST` 不是回环地址时，如果没有设置 `LOCAL_API_KEY`，服务会拒绝启动。
- 服务日志不记录请求体、签名和商户密钥。
- `notifyUrl` 必须是上游能访问的公网地址；本地 `127.0.0.1` 地址上游无法回调。
- 回调落盘文件包含订单号、金额、用户备注和签名，Linux 上目录建议 `700`、文件权限 `600`，不要提交到代码仓库。
- 回调接口本身不校验 `LOCAL_API_KEY`，完全依赖 `sign` 验签；Nginx 只公开 `/api/pay/notify`，建议再配置请求频率限制。
- 如果通过 Nginx 或其他反向代理公开创建/查单/余额接口，仍要限制来源或增加鉴权；不要把创建、查单、余额接口裸奔到公网。
- 文档给出的上游 API 地址是 `http://`。在条件允许时请确认服务商是否提供 HTTPS，并通过 `UPSTREAM_BASE_URL` 切换；如果只能使用 HTTP，请确保运行环境到上游的网络链路可信。
- 本地服务不保存订单主数据，查单结果以上游返回为准；只额外保存回调通知原始内容用于审计和转发。

## 9. 目录结构

```text
pay-local-api/
  .env.example          配置示例
  .gitignore
  .gitattributes        强制脚本使用 LF 换行
  package.json
  start.bat             Windows 启动脚本
  start.sh              Linux 启动脚本
  README.md
  deploy/
    pay-local-api.service        systemd 服务文件
    nginx-pay-local-api.conf     只公开回调路径的 Nginx 示例
  src/
    server.js                   启动入口、配置加载
    app.js                      HTTP 路由、请求解析、错误处理
    config.js                   .env 和配置校验
    validation.js               下单/查单/余额/回调字段校验
    sign.js                     MD5 签名与验签
    upstream-client.js          上游表单请求与响应处理
    callback-forwarder.js       回调转发业务接口
    notification-store.js       回调 JSONL 落盘
    errors.js                   错误类型
  data/
    pay-notifications.jsonl     运行后生成的回调记录（已忽略）
  test/
    api.test.js                 自动化测试（mock 上游）
```

## 10. 测试

```bash
node test/api.test.js
# 或
npm test
```

测试全部使用本地 mock 上游，不会调用真实支付接口，也不会产生真实订单。

## 11. 接入大西瓜项目（daxigua-live）

大西瓜已经内置本服务（`services/pay-local-api`），不需要再单独部署一份。集成方式：

- 大西瓜的 `localpay` 支付通道调用本服务的 `/api/pay/create`、`/api/pay/query`（带 `X-API-Key`）。
- 上游异步通知到 `https://主域名/api/pay/notify`，Docker 用 Caddy、裸机用 nginx 只把这个路径反代到本服务的 `3100` 端口。
- 本服务验签后通过 `CALLBACK_FORWARD_URL` 转发到 `http://127.0.0.1:3000/api/payment/callback/localpay`，大西瓜再次验签并入账。
- 本服务只监听 `127.0.0.1:3100`（Docker 中为容器内 `0.0.0.0:3100`，不发布到宿主机），`HOST` 非回环时强制要求 `LOCAL_API_KEY`。

在大西瓜 `.env` 中配置（四项必填）：

```dotenv
LOCALPAY_MID=...
LOCALPAY_SECRET=...
LOCALPAY_CHANNEL_CODE=...
LOCALPAY_API_KEY=...
# 可选
LOCALPAY_NOTIFY_URL=https://live.example.com/api/pay/notify
# LOCALPAY_API_BASE=http://127.0.0.1:3100
# LOCALPAY_UPSTREAM_BASE_URL=http://RfBseViEKZlMAmu7ArWO.itxt002.xyz
```

注意：

- `LOCALPAY_SECRET` 必须与上游商户密钥一致（本服务和大西瓜回调验签共用）。`LOCALPAY_MID` 只给本服务下单用。
- 必须配好域名和 HTTPS。`LOCALPAY_NOTIFY_URL` 留空时，大西瓜按后台「站点对外地址」+ `/api/pay/notify` 生成。
- 不要把这个服务填到 daxigua 的 `EPAY_*`：大西瓜的彩虹易支付（epay）和这里的本地接口签名规则不同，必须使用 `localpay` 通道。
- 裸机部署时，`PAYAPI_ENV_FILE` 指向大西瓜 `.env`，`LOCALPAY_HOST=127.0.0.1`、`LOCALPAY_PORT=3100`；Docker 部署时由 supervisor 在 app 容器内启动本服务，Caddy 反代 `app:3100`。
- 服务会优先读取 `LOCALPAY_*` 变量，再回退到本 README 前面使用的旧变量名，两种接法可以共存。

## 12. 常见问题

- **启动提示缺少 `MERCHANT_ID` / `MERCHANT_SECRET`**：确认 `.env` 已从 `.env.example` 复制并填写，或直接用环境变量提供。
- **启动提示 `HOST` 非回环地址必须设置 `LOCAL_API_KEY`**：这是安全保护。设置 `LOCAL_API_KEY`，或把 `HOST` 改回 `127.0.0.1`。
- **启动提示端口被占用**：修改 `.env` 里的 `PORT`。
- **返回 400 且提示缺少 `notifyUrl` / `channelCode`**：请求里传，或在 `.env` 配置对应默认值。
- **返回 `sign验签错误`**：检查商户密钥是否正确、是否在平台重置过密钥；本地算法已经按文档样例校验。
- **返回 502 / 504**：检查上游域名连通性、当前网络代理设置和 `UPSTREAM_TIMEOUT_MS`。
- **返回 401**：检查 `LOCAL_API_KEY` 与请求头 `X-API-Key` / `Bearer` 是否一致。
- **回调地址填了但收不到**：确认域名解析、443 端口/安全组、Nginx 是否已经反代 `/api/pay/notify`；再看 `journalctl -u pay-local-api` 和 `data/pay-notifications.jsonl`。
- **回调返回 `fail`**：先检查商户密钥和 `sign` 是否匹配；如果配置了 `CALLBACK_FORWARD_URL`，再检查业务接口是否返回 2xx、是否超时。落盘失败时 systemd 会记录权限错误。
- **systemd 报回调目录不可写**：确认 `/opt/pay-local-api/data` 存在、属于 `payapi`，并且 service 中的 `ReadWritePaths` 与安装目录一致。
- **systemd 报 `node: No such file or directory`**：systemd 没有使用当前 shell 的 PATH，把 service 的 `ExecStart` 改成 `command -v node` 查到的绝对路径。
- **回调地址用域名还是 IP**：生产优先域名 + HTTPS；没有域名且有固定公网 IP 时才临时用 IP，详见第 6 节。
