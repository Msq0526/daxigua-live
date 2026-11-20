import "dotenv/config";

function env(key: string, def = ""): string {
  return process.env[key] ?? def;
}

function envInt(key: string, def: number): number {
  const v = parseInt(env(key, String(def)), 10);
  return Number.isFinite(v) ? v : def;
}

export const config = {
  port: envInt("PORT", 3000),
  // 监听地址：默认全接口（容器/公网部署），仅本机访问可设 HOST=127.0.0.1
  host: env("HOST", "0.0.0.0"),
  appBaseUrl: env("APP_BASE_URL", "http://localhost:3000"),

  // 前端构建产物目录（留空则默认 apps/web/dist）
  webDist: env("WEB_DIST", ""),
  // 单端口部署时 /hls 转发目标（MediaMTX HLS 服务）
  hlsProxyTarget: env("HLS_PROXY_TARGET", "http://localhost:8888"),

  redisUrl: env("REDIS_URL", "redis://localhost:6379"),

  jwtSecret: env("JWT_SECRET", "dev-secret-change-me"),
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
  mediamtxApi: env("MEDIAMTX_API", "http://localhost:9997"),
  mediamtxAuthHook: env("MEDIAMTX_AUTH_HOOK", "http://localhost:3000/api/stream/hook"),
  muxTokenId: env("MUX_TOKEN_ID", ""),
  muxTokenSecret: env("MUX_TOKEN_SECRET", ""),

  ffmpegPath: env("FFMPEG_PATH", "ffmpeg"),
  recordingDir: env("RECORDING_DIR", "./recordings"),

  // ── redirect 房死链健康检查（room-health）──────────────
  // 定时探测 redirect 房 playback_url；连续 2 次不可达标记 last_check_failed=1（广场不返回）
  roomHealthEnabled: env("ROOM_HEALTH_ENABLED", "true") === "true",
  // 探测轮询间隔（毫秒），默认 45s（连续 2 次不可达 ≈ 90s 内下线；僵死/等待信号房快速摘除出广场）
  roomHealthIntervalMs: envInt("ROOM_HEALTH_INTERVAL_MS", 45_000),
  // 单条探测超时（毫秒）
  roomHealthTimeoutMs: envInt("ROOM_HEALTH_TIMEOUT_MS", 5000),
  // 首轮/每轮并发数
  roomHealthConcurrency: envInt("ROOM_HEALTH_CONCURRENCY", 10),

  epayPid: env("EPAY_PID", ""),
  epayKey: env("EPAY_KEY", ""),
  epayGateway: env("EPAY_GATEWAY", ""),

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

  // mock 支付网关：可无条件入账，仅限沙箱联调；生产环境需显式开启
  paymentMockEnabled:
    env("PAYMENT_MOCK_ENABLED", "") === "true"
      ? true
      : env("PAYMENT_MOCK_ENABLED", "") === "false"
        ? false
        : env("NODE_ENV", "development") !== "production",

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
  // 开发旁路：无 SMTP 时验证码直接返回给前端展示（仅限开发，生产禁用）
  emailVerifyDevBypass: env("EMAIL_VERIFY_DEV_BYPASS", "false") === "true",

  // ── 外部源转码档位（服务器性能远强于本地，不可拿本机性能把质量定死）──
  // low    = ultrafast + 720p（单路约 43% CPU，8 核本机可 12-18 路；本地/低配默认）
  // high   = veryfast + 1080p（画质/帧率优先，服务器多核可支撑；生产推荐）
  // copy   = 不转码直拷（仅无 B 帧的普通源；B站等带 B 帧源必须转码否则 DTS 报错）
  transcodeProfile: env("TRANSCODE_PROFILE", "low") as "low" | "high" | "copy",
  // 目标帧率（fps），按档位：low=25 / high=30（服务器可调更高）
  transcodeFps: envInt("TRANSCODE_FPS", 25),
  // 目标高度（像素），low=720 / high=1080；档位未命中时用该值
  transcodeHeight: envInt("TRANSCODE_HEIGHT", 720),
  // B站源批量导入并发上限（路）：8 核本机 6；服务器多核可调大（每路约 43%/43%/30% CPU 随档位）
  biliImportConcurrency: envInt("BILI_IMPORT_CONCURRENCY", 6),
  // 活跃拉流总量熔断（路）：8 核本机 12；服务器多核可调大（转码常驻进程会累积）
  maxTotalPulls: envInt("MAX_TOTAL_PULLS", 12),
} as const;
