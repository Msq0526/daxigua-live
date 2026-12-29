import "dotenv/config";

function env(key: string, def = ""): string {
  return process.env[key] ?? def;
}

function envInt(key: string, def: number): number {
  const v = parseInt(env(key, String(def)), 10);
  return Number.isFinite(v) ? v : def;
}

/** NODE_ENV 是否生产环境（启动安全闸口的统一判定） */
export const isProduction = env("NODE_ENV", "development") === "production";

// ── H1：JWT_SECRET 兜底安全 ─────────────────────────────
// production 且未显式配置 JWT_SECRET：拒绝启动（兜底密钥可离线伪造 isSuperAdmin token）。
// dev/test 保留兜底方便本地起服务，但必须 console.warn 提醒。
const JWT_SECRET_DEFAULT = "dev-secret-change-me";
const jwtSecretRaw = env("JWT_SECRET", "");
if (!jwtSecretRaw) {
  if (isProduction) {
    throw new Error(
      "[config] 生产环境必须显式设置 JWT_SECRET（openssl rand -hex 32），拒绝使用不安全兜底密钥启动",
    );
  }
  // eslint-disable-next-line no-console
  console.warn(
    "[config] JWT_SECRET 未设置，开发环境使用不安全兜底密钥（生产环境将拒绝启动）",
  );
}

// ── C4：mock 支付网关生产硬禁 ────────────────────────────
// mock 网关仅限沙箱联调：生产环境默认不注册；只有显式 PAYMENT_MOCK_ENABLED=true 才开启
// （明知道有风险仍要开——例如生产压测），开启时打一条醒目日志。
// 绝不能反过来「没显式开启就拒绝启动」——那样线上被迫注册一个假的支付网关才能起来，
// 而按部署脚本生成的 .env（没有这一项）会无限重启。
const paymentMockExplicit = env("PAYMENT_MOCK_ENABLED", "");
if (isProduction && paymentMockExplicit === "true") {
  // eslint-disable-next-line no-console
  console.warn(
    "[config] ⚠ 生产环境已显式开启 mock 支付网关（PAYMENT_MOCK_ENABLED=true）：它会以「mock」充值方式对用户可见，仅限压测 / 联调，正式运营请去掉这一项",
  );
}
const paymentMockEnabled =
  paymentMockExplicit === "true" ? true : paymentMockExplicit === "false" ? false : !isProduction;

// ── M6：dev bypass 生产强制关闭 ─────────────────────────
// EMAIL_VERIFY_DEV_BYPASS 会把验证码直接返回给前端（注册门禁失效），生产一律视为 false。
const emailVerifyDevBypassRaw = env("EMAIL_VERIFY_DEV_BYPASS", "") === "true";
if (emailVerifyDevBypassRaw && isProduction) {
  // eslint-disable-next-line no-console
  console.warn(
    "[config] 生产环境检测到 EMAIL_VERIFY_DEV_BYPASS=true，已强制关闭（验证码不得绕过邮箱验证下发）",
  );
}
const emailVerifyDevBypass = emailVerifyDevBypassRaw && !isProduction;

/**
 * 短链跳转（跳跳猫，独立容器）后台地址：给大西瓜后台的「短链跳转」菜单用。
 * 优先 JUMP_ADMIN_URL；没配时按 JUMP_ADMIN_DOMAIN 和当前部署的 HTTPS/端口拼出来（未配置后台域名为空串）。
 */
function buildJumpAdminUrl(): string {
  const explicit = env("JUMP_ADMIN_URL", "").trim();
  if (explicit) return explicit;
  const raw = env("JUMP_ADMIN_DOMAIN", "").split(/[,，\s]+/).map((s) => s.trim()).filter(Boolean)[0] ?? "";
  if (!raw) return "";
  const host = raw
    .replace(/^https?:\/\//i, "")
    .replace(/\/.*$/, "")
    .replace(/:\d+$/, "")
    .toLowerCase();
  if (!host) return "";
  const https = env("DOMAINS", "").trim() !== "";
  const scheme = https ? "https" : "http";
  const defPort = https ? "443" : "80";
  const port = (https ? env("HTTPS_PORT", defPort) : env("HTTP_PORT", defPort)).trim() || defPort;
  return `${scheme}://${host}${port !== defPort ? `:${port}` : ""}/admin`;
}

export const config = {
  port: envInt("PORT", 3000),
  // 监听地址：默认全接口（容器/公网部署），仅本机访问可设 HOST=127.0.0.1
  host: env("HOST", "0.0.0.0"),
  appBaseUrl: env("APP_BASE_URL", "http://localhost:3000"),
  // 域名导航页：这些域名（逗号分隔）的首页返回「首用 / 备用 / 收藏域名」导航页；留空 = 关闭（见 common/nav-page.ts）
  navDomain: env("NAV_DOMAIN", ""),
  // 短链跳转（跳跳猫）后台地址：后台侧边栏「🔗 短链跳转」用它；留空 = 不显示入口
  jumpAdminUrl: buildJumpAdminUrl(),
  // 跳跳猫 SSO 内部校验共享密钥（Docker 部署由 deploy.sh 自动生成）：跳跳猫容器拿一次性 token 回调校验
  jumpSsoKey: env("JUMP_SSO_KEY", ""),

  // 前端构建产物目录（留空则默认 apps/web/dist）
  webDist: env("WEB_DIST", ""),
  // 单端口部署时 /hls 转发目标（MediaMTX HLS 服务）
  hlsProxyTarget: env("HLS_PROXY_TARGET", "http://localhost:8888"),

  redisUrl: env("REDIS_URL", "redis://localhost:6379"),

  // ── H2：反向代理信任开关 ────────────────────────────────
  // false（默认）：clientIp 只取 socket 远端 IP，不读 X-Forwarded-For（防止伪造 XFF 绕过限流）
  // true：部署在 nginx/负载均衡后面时开启，取 XFF 从右往左第一个非可信条目
  trustProxy: env("TRUST_PROXY", "false") === "true",

  // ── M1：CORS 白名单 ───────────────────────────────────
  // 逗号分隔的允许来源；未配置时：dev 宽松（反射任意源 + warn），production 只允许同源
  corsOrigins: env("CORS_ORIGINS", "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean),

  jwtSecret: jwtSecretRaw || JWT_SECRET_DEFAULT,
  sessionTtl: envInt("SESSION_TTL", 604800),
  sessionCookie: "session",
  viewerCookie: "viewer_session",
  // 前端与 API 跨站部署时设 COOKIE_SAMESITE=none（要求 https）
  cookieSameSite: env("COOKIE_SAMESITE", "lax") as "lax" | "none" | "strict",
  cookieSecure: env("COOKIE_SECURE", "") === "true",

  oauthProviderName: env("OAUTH_PROVIDER_NAME", "OAuth"),
  oauthClientId: env("OAUTH_CLIENT_ID", ""),
  oauthClientSecret: env("OAUTH_CLIENT_SECRET", ""),
  oauthRedirectUri: env("OAUTH_REDIRECT_URI", ""),
  oauthAuthUrl: env("OAUTH_AUTH_URL", "https://connect.linux.do/oauth2/authorize"),
  oauthTokenUrl: env("OAUTH_TOKEN_URL", "https://connect.linux.do/oauth2/token"),
  oauthUserInfoUrl: env("OAUTH_USERINFO_URL", "https://connect.linux.do/api/user"),

  streamProvider: env("STREAM_PROVIDER", "selfhosted"),
  // WebRTC(WHEP) 播放地址前缀：本地默认直连 MediaMTX:8889；生产可设为 nginx 反代的 /whep
  webrtcBaseUrl: env("WEBRTC_BASE_URL", "http://localhost:8889"),
  // 是否下发 WHEP 地址（默认开）。WebRTC 媒体走 UDP 直连源站、不能走 CDN；
  // 设 WEBRTC_PLAYBACK_ENABLED=false 可强制客户端走 HLS（可被 CDN 缓存）
  webrtcPlaybackEnabled: env("WEBRTC_PLAYBACK_ENABLED", "true") !== "false",
  // 在线观众超过该值时不再下发 WHEP，让新观众走可被 CDN 缓存的 HLS；0 表示不限制。
  webrtcMaxViewers: (() => {
    const n = Number(env("WEBRTC_MAX_VIEWERS", "50"));
    return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 50;
  })(),
  mediamtxApi: env("MEDIAMTX_API", "http://localhost:9997"),
  mediamtxAuthHook: env("MEDIAMTX_AUTH_HOOK", "http://localhost:3000/api/stream/hook"),
  muxTokenId: env("MUX_TOKEN_ID", ""),
  muxTokenSecret: env("MUX_TOKEN_SECRET", ""),

  ffmpegPath: env("FFMPEG_PATH", "ffmpeg"),
  // ffprobe（检测上传视频的编码 / 时长）：留空 = 与 ffmpeg 同目录下的 ffprobe（没有就只按原样保留，不做转换）
  ffprobePath: env("FFPROBE_PATH", ""),
  recordingDir: env("RECORDING_DIR", "./recordings"),
  // 直播封面（一场一张，截好存成图片文件）：默认放在录像目录下的 thumbnails/，跟录像数据卷走
  thumbnailDir: env("THUMBNAIL_DIR", ""),

  // 后台上传的视频：分片临时文件、原片、成品、封面都放在这个目录（Docker 部署挂在数据卷 videos 上）
  vodDir: env("VOD_DIR", "./videos"),
  // 服务器本地路径导入视频库的根目录（Docker 部署只读挂载到 /app/import）；本地开发默认项目下的 import/
  vodImportDir: env("VOD_IMPORT_DIR", "./import"),
  // 本地导入勾选「导入后删除源文件」时实际删除的目录（Docker 部署为可写挂载到同一宿主目录的 /app/import-rm）；
  // 未配置时退回 vodImportDir（本地开发 / 裸机部署）
  vodImportDeleteDir: env("VOD_IMPORT_DELETE_DIR", ""),

  // ── 导入频道健康检查（room-health）─────────────────────
  // 「在播」的判据是服务器自己转推出来的流有没有新画面；源断了房间下架，源恢复后自动重新上架
  roomHealthEnabled: env("ROOM_HEALTH_ENABLED", "true") === "true",
  // 多久看一次服务器自己的流（毫秒），默认 5s
  roomHealthWatchMs: envInt("ROOM_HEALTH_WATCH_MS", 5000),
  // 服务器上的流超过这么久没有新画面就下架（毫秒），默认 20s
  roomHealthStallMs: envInt("ROOM_HEALTH_STALL_MS", 20_000),
  // 下架的频道去探源时的单次超时（毫秒）
  roomHealthTimeoutMs: envInt("ROOM_HEALTH_TIMEOUT_MS", 5000),
  // 同时探源的并发数
  roomHealthConcurrency: envInt("ROOM_HEALTH_CONCURRENCY", 10),

  // ── 源目录自动同步 ────────────────────────────────────
  // 项目目录下的 sources/（Docker 部署由 compose 挂进容器）：放进去的源文件自动识别格式、拉取、探活，
  // 并定时让平台里的频道和源保持一致。目录不存在或为空 = 没有源，什么都不做。
  sourcesDir: env("SOURCES_DIR", "./sources"),
  sourcesSyncEnabled: env("SOURCES_SYNC_ENABLED", "true") === "true",
  // 每隔多久把每个源重新同步一轮（最小 5 分钟）
  sourcesSyncIntervalMs: Math.max(5, envInt("SOURCES_SYNC_INTERVAL_MINUTES", 30)) * 60_000,

  epayPid: env("EPAY_PID", ""),
  epayKey: env("EPAY_KEY", ""),
  epayGateway: env("EPAY_GATEWAY", ""),

  // 本地支付接口（services/pay-local-api，易支付上游的本地封装）：
  // 上游商户号/密钥只放这里，后台只能启停；凭证同时给 pay-local-api 和回调验签使用。
  localpayApiBase: env("LOCALPAY_API_BASE", "http://127.0.0.1:3100"),
  localpayMid: env("LOCALPAY_MID", ""),
  localpaySecret: env("LOCALPAY_SECRET", ""),
  localpayChannelCode: env("LOCALPAY_CHANNEL_CODE", ""),
  localpayApiKey: env("LOCALPAY_API_KEY", ""),
  localpayNotifyUrl: env("LOCALPAY_NOTIFY_URL", ""),

  alipayAppId: env("ALIPAY_APP_ID", ""),
  alipayPrivateKey: env("ALIPAY_PRIVATE_KEY", ""),
  alipayPublicKey: env("ALIPAY_PUBLIC_KEY", ""),
  alipayGateway: env("ALIPAY_GATEWAY", "https://openapi.alipay.com/gateway.do"),

  wechatAppId: env("WECHAT_APP_ID", ""),
  wechatMchId: env("WECHAT_MCH_ID", ""),
  // APIv3 密钥（回调解密）
  wechatApiV3Key: env("WECHAT_API_KEY", ""),
  // 商户 API 证书序列号 + 商户 API 私钥（请求签名）
  wechatSerialNo: env("WECHAT_SERIAL_NO", ""),
  wechatPrivateKey: env("WECHAT_PRIVATE_KEY", ""),

  stripeSecretKey: env("STRIPE_SECRET_KEY", ""),
  stripeWebhookSecret: env("STRIPE_WEBHOOK_SECRET", ""),
  // Stripe 计费货币：订单金额（元）按该货币单位直接计费
  stripeCurrency: env("STRIPE_CURRENCY", "usd").toLowerCase(),

  // mock 支付网关：可无条件入账，仅限沙箱联调；生产环境启动即拒绝（见文件顶部 C4 闸口）
  paymentMockEnabled,

  adminUserIds: env("ADMIN_USER_IDS", "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean),

  // ── 注册邮箱验证 ─────────────────────────────────────
  // SMTP（生产可用 QQ/163 免费邮箱 + 授权码；全部留空 = 未配置邮件服务）
  smtpHost: env("SMTP_HOST", ""),
  smtpPort: envInt("SMTP_PORT", 465),
  smtpUser: env("SMTP_USER", ""),
  smtpPass: env("SMTP_PASS", ""),
  smtpFrom: env("SMTP_FROM", ""),
  // 注册是否必须邮箱验证码（默认必须）
  emailVerifyRequired: env("EMAIL_VERIFY_REQUIRED", "true") === "true",
  // 验证码有效期（分钟）
  emailVerifyExpireMinutes: envInt("EMAIL_VERIFY_EXPIRE_MINUTES", 10),
  // 开发旁路：无 SMTP 时验证码直接返回给前端展示（生产环境强制视为 false，见文件顶部 M6）
  emailVerifyDevBypass,

  // ── 外部源转码档位（服务器性能远强于本地，不可拿本机性能把质量定死）──
  // low    = ultrafast + 720p（单路约 43% CPU，8 核本机可 12-18 路；本地/低配默认）
  // high   = veryfast + 1080p（画质/帧率优先，服务器多核可支撑；生产推荐）
  // copy   = 不转码直拷（仅无 B 帧的普通源；B站等带 B 帧源必须转码否则 DTS 报错）
  transcodeProfile: env("TRANSCODE_PROFILE", "high") as "low" | "high" | "copy",
  // 目标帧率（fps），按档位：low=25 / high=30（服务器可调更高）
  transcodeFps: envInt("TRANSCODE_FPS", 25),
  // 目标高度（像素），low=720 / high=1080；档位未命中时用该值
  transcodeHeight: envInt("TRANSCODE_HEIGHT", 720),
  // 导入源转码的视频码率上限（kbps）：不设时高动态画面会被压到很高码率，多路并发打满源站上行。
  // 默认 2500（2.5 Mbps，满足 720p/1080p 直播）；写 0 关闭限制。
  transcodeMaxBitrateKbps: envInt("TRANSCODE_MAX_BITRATE", 2500),
  // B站源批量导入并发上限（路）：8 核本机 6；服务器多核可调大（每路约 43%/43%/30% CPU 随档位）
  biliImportConcurrency: envInt("BILI_IMPORT_CONCURRENCY", 6),
  // 活跃拉流总量熔断（路）：8 核本机 12；服务器多核可调大（转码常驻进程会累积）
  maxTotalPulls: envInt("MAX_TOTAL_PULLS", 12),
  // error 源周期恢复轮询间隔（分钟）：下播/风控/断流的源每轮重解析重拉，0 关闭
  externalRecoverMinutes: envInt("EXTERNAL_RECOVER_MINUTES", 5),
} as const;
