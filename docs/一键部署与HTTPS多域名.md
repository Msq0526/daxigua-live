# 一键部署 · 域名 / HTTPS / 多域名轮换

> 从仓库拉代码 → 一台空 Ubuntu 服务器 → 一条命令部署好（含 HTTPS 证书）；再配好多域名，App 端自动切换。
> 适用：Ubuntu 22.04 / 24.04，root 执行；服务器需能访问 GitHub 与 Let's Encrypt。

---

## 一、最短路径（3 条命令）

```bash
# 1. 拉代码
git clone https://github.com/Msq0526/daxigua-live.git /opt/daxigua-live
cd /opt/daxigua-live

# 2. 一键部署（不带域名：先跑起来，用 http://服务器IP:3000 访问）
bash apps/server/scripts/deploy-linux.sh

# 3. 配域名 + HTTPS（域名 A 记录先解析到这台服务器；多个域名用逗号分隔）
bash apps/server/scripts/deploy-linux.sh \
  --domain live.example.com,backup.example.com \
  --email you@example.com
```

第 3 步可以反复执行：加域名、换证书、改配置都走它（幂等，不会重装已有环境）。

部署完成后打开 `https://live.example.com` → 按页面提示创建管理员账号。

> **部署脚本做了什么**：装 Node22/pnpm/MySQL/Redis/ffmpeg → 装 MediaMTX（自动生成并注入流鉴权回调密钥）→
> `pnpm install && pnpm build` → 生成 `.env`（JWT/数据库密码自动生成）→ 建库 + 全部迁移 + 同步机器人账号 →
> 注册 systemd 服务（主服务 / MediaMTX / 同步机器人，开机自启 + 崩溃重启）→ 配 nginx 反代 + Let's Encrypt 证书 →
> 写备用域名到后台配置 → 防火墙只放行必要端口。

---

## 二、域名与 HTTPS 细节

### 2.1 脚本自动做的事

| 项目 | 说明 |
|---|---|
| DNS | 不代管；脚本会打印本机公网 IP，提醒你把域名的 A 记录指过来 |
| nginx | 所有域名写在同一个 `server_name` 里，共用一份反代配置（含 WebSocket 升级头、WebRTC 信令反代） |
| 证书 | `certbot --nginx` 为**所有域名签一张证书**（多 SAN），自动配 80→443 跳转；`certbot.timer` 负责续期 |
| 站点地址 | `.env` 写入 `APP_BASE_URL` / `WEBRTC_BASE_URL`（取第一个域名） |
| 备用域名 | 第 2 个及之后的域名自动写进后台「App 备用域名」 |
| 防火墙 | ufw 放行 22 / 80 / 443 / 1935（RTMP 推流）+ 8189（WebRTC 媒体） |
| Cookie | 无 HTTPS 时 `COOKIE_SECURE=false`（用 `http://IP:3000` 才能登录）；配好证书后自动改为 `true` |

### 2.2 只想要 HTTP（内网 / 临时测试）

```bash
bash apps/server/scripts/deploy-linux.sh --no-https
```

### 2.3 后来要加域名

```bash
# 把「旧域名 + 新域名」一起传给脚本（会扩展同一张证书的 SAN）
bash apps/server/scripts/deploy-linux.sh --domain old.com,new.com --email you@example.com
```

### 2.4 手动检查证书

```bash
certbot certificates                 # 看已签域名与到期时间
certbot renew --dry-run              # 演练续期（不改真实证书）
systemctl list-timers | grep certbot # 续期定时器
```

---

## 三、多域名轮换（主域名打不开时自动切换）

域名被墙 / 被污染是这类站点最常见的故障。项目里做了三层：

### 3.1 App：地址列表 + 自动故障切换（核心）

App 的「服务器设置」支持**填多个地址，每行一个**：

```
https://live.example.com
https://backup.example.com
https://backup2.example.com
```

- 第一个是首选；请求发生**网络层失败**（超时 / DNS 失败 / 连接被拒）时，自动切到下一个可用地址并继续请求，
  用户无感；HTTP 4xx/5xx 不触发切换（服务器是通的，不能把「密码错误」当成域名挂了）。
- 能通的地址会被移到列表前面（下次启动优先用）。
- 后台「站点设置 → App 备用域名」可以下发备用域名：已安装的 App 启动时自动拉取并合并，
  **换域名不用重新发版**，运营改配置即可。
- 地址列表存在本机，覆盖安装不丢。

### 3.2 服务端：下发备用域名

- 后台「站点设置 → App 备用域名」填：`https://backup1.example.com, https://backup2.example.com`
- 公开接口：`GET /api/system/endpoints` → `{"domains":["https://backup1.example.com", ...]}`
  （只返回 http(s) 源地址，不含任何密钥）
- 部署脚本在执行 `--domain a.com,b.com` 时，会自动把 `b.com` 写进这个配置。

### 3.3 Web：多域名同时可用

nginx 的 `server_name` 包含全部域名，任意一个域名都能打开网站（证书同一张）。
浏览器的「自动切换」需要 DNS 层做（Cloudflare 负载均衡 / 多个 A 记录 + 健康检查），这不是代码能控制的；
实际运营中通常把主域名和备用域名都给用户，或用 App 的自动切换兜底。

---

## 四、升级已有部署

```bash
cd /opt/daxigua-live
git pull
bash apps/server/scripts/deploy-linux.sh            # 幂等：只更新依赖/构建/服务，不动已有 .env
# 如果这次改动了 HTTPS 配置或想加域名：
bash apps/server/scripts/deploy-linux.sh --domain a.com,b.com --email you@example.com
```

- `.env` **不会被覆盖**；新版本新增的变量（如 `STREAM_HOOK_KEY`）会补写。
- 数据库迁移是幂等的（脚本每次都会执行 `schema.sql` + 全部 migrations）。
- 服务会重启，正在直播的流会断开（建议在低峰期升级）。

---

## 五、手动部署（不想用脚本时）

最短手动步骤见 [部署指南-快速命令版.md](部署指南-快速命令版.md)；
Nginx / 证书 / WebRTC 反代的具体配置见 [DEPLOY.md](DEPLOY.md) 第 9 节与
[流鉴权与部署变更-20261124.md](流鉴权与部署变更-20261124.md)。

关键点（容易错）：

1. 反代必须带 WebSocket 升级头（`/socket.io/`），否则弹幕/礼物不实时。
2. WebRTC 信令（`/<流路径>/whip|whep`）要反代到 `127.0.0.1:8889`，并把 `.env` 的
   `WEBRTC_BASE_URL` 设成站点域名——否则 HTTPS 页面连 `http://:8889` 会被浏览器当混合内容拦掉。
3. UDP 8189 要在防火墙上放行（音视频媒体直连，不过 nginx）。
4. 流鉴权回调密钥（`STREAM_HOOK_KEY`）必须设置并写进 MediaMTX 配置的 `authHTTPAddress`。

---

## 六、常见问题

| 现象 | 原因 / 处理 |
|---|---|
| certbot 报 `Challenge failed` | 域名 A 记录没指到本机，或 80 端口没开；先 `curl ifconfig.me` 核对 IP |
| 打开网站一直转圈 | `systemctl status daxigua-server`；看 `journalctl -u daxigua-server -n 100` |
| 弹幕/礼物不更新 | nginx 漏了 `/socket.io/` 的 Upgrade 头 |
| 开播一直「连接中」 | `WEBRTC_BASE_URL` 没设或 WebRTC 信令 location 没配；8889 反代是否生效 |
| App 换服务器后登录态异常 | 登录态属于原服务器；App 里保存新地址会提示退出登录，重新登录即可 |
| App 切不到备用域名 | 确认备用域名也做了 HTTPS 且能打开 `/api/health`；后台「App 备用域名」保存后重启 App |
