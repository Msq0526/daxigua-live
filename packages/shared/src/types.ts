/**
 * 核心领域类型
 */

export interface UserProfile {
  id: string;
  name: string;
  username: string;
  email?: string;
  avatarUrl?: string;
  banned: boolean;
  muted: boolean;
  isSuperAdmin?: boolean;
  roleId?: string;
  permissions?: string[];
  /** 充值等级激活徽标 emoji（未激活/未登录为空串） */
  levelBadge?: string;
}

export type RoomStatus = "idle" | "connected" | "active";

export interface Room {
  id: string;
  title: string;
  announcement?: string;
  ownerId: string;
  isPublic: boolean;
  passwordHash?: string;
  category?: string;
  tags?: string[];
  status: RoomStatus;
  streamId?: string;
  streamKey?: string;
  playbackId?: string;
  playbackUrl?: string;
  provider?: string;
  banned: boolean;
  createdAt: number;
  /** 房间级录播开关（admin 设置，Worker 开播时读取） */
  recordEnabled?: boolean;
  /** 付费直播间开关（观众进房前可见） */
  isPaid?: boolean;
  /** 付费房每分钟价格（币） */
  pricePerMinCoins?: number;
  /** 房间类型：normal=普通直播间；redirect=内容源自动创建的观看房（仅可观看） */
  roomType?: "normal" | "redirect";
}

export interface Balance {
  coins: number;
  totalRecharged: number;
  totalWithdrawn: number;
  frozenCoins: number;
}

export type TransactionType =
  | "recharge"
  | "gift_send"
  | "gift_receive"
  | "redpacket_send"
  | "redpacket_receive"
  | "redpacket_refund"
  | "withdrawal"
  | "admin_adjust"
  | "mic_pay"
  | "mic_income"
  | "mic_refund"
  | "vip_pay"
  | "pv_pay"
  | "pv_income"
  | "pv_refund"
  | "room_fee"
  | "lottery_fee"
  | "lottery_income";

export interface Transaction {
  id: string;
  userId: string;
  type: TransactionType;
  amount: number;
  balanceAfter: number;
  meta?: string;
  ts: number;
}

export interface GiftDefinition {
  id: string;
  name: string;
  icon?: string;
  price: number;
}

export type RedpacketMode = "random" | "equal";

export interface Redpacket {
  id: string;
  roomId: string;
  senderId: string;
  total: number;
  count: number;
  mode: RedpacketMode;
  createdAt: number;
  expiresAt: number;
}

export interface Lottery {
  id: string;
  roomId: string;
  ownerId: string;
  title: string;
  winnerCount: number;
  startedAt: number;
  endsAt: number;
  drawn: boolean;
  /** 奖品类型：mic=免费连麦 1 次（后续新增奖品扩枚举） */
  prize?: "mic";
}

export type PaymentOrderStatus = "pending" | "paid" | "failed" | "refunded";

export interface PaymentOrder {
  id: string;
  userId: string;
  amount: number;
  coins: number;
  provider: string;
  status: PaymentOrderStatus;
  createdAt: number;
}

export type WithdrawalStatus = "pending" | "processing" | "completed" | "rejected";

export interface WithdrawalRequest {
  id: string;
  userId: string;
  amount: number;
  fee: number;
  status: WithdrawalStatus;
  createdAt: number;
}

/** GET /vip/status 响应数据 */
export interface VipStatus {
  /** 会员是否生效中 */
  active: boolean;
  /** 生效到期时间戳（ms），未开通/已过期为 0；永久会员为远期哨兵值（2100） */
  expiresAt: number;
  /** 开通价格（币）——默认档价格，兼容旧前端 */
  priceCoins: number;
  /** 每次续费延长时长（小时）——旧单档口径 */
  durationHours: number;
  /** 会员功能总开关 */
  enabled: boolean;
  /** 免费房试看时长（秒） */
  freeTrialSeconds: number;
  /** 是否永久会员（expires_at 已达远期哨兵） */
  permanent?: boolean;
  /** 会员档位列表（管理后台自定义，days=0 表示永久） */
  packages?: VipPackage[];
}

/** VIP 会员档位（后台自定义：天数 + 价格；days=0 表示永久会员） */
export interface VipPackage {
  /** 时长（天）；0 = 永久会员 */
  days: number;
  /** 价格（币） */
  coins: number;
  /** 标签（可选，如「限时特惠」） */
  label?: string;
}

/**
 * POST /watch/heartbeat 响应数据。
 * - owner：房主/admin/场控，不计费
 * - vip：免费房 + 会员生效，免试看
 * - trial：免费房试看中
 * - paid：付费房按分钟计费中
 */
export interface WatchHeartbeat {
  ok: boolean;
  mode: "owner" | "vip" | "trial" | "paid";
  /** 仅 trial：本次心跳后的剩余试看秒数 */
  remainingSeconds?: number;
  /** 已累计观看秒数（试看计时持久化在服务端，退出重进不重置） */
  watchedSeconds?: number;
  /**
   * 播放凭据（播放会话 ID）：拉流地址带上 ?tok=<playSid> 才能看。
   * 每次心跳续期；试看到期 / 余额不足时服务端直接吊销（不再下发），流随即中断。
   */
  playSid?: string;
}

export interface SystemFeatures {
  maintenanceEnabled: boolean;
  maintenanceMessage?: string;
  registrationEnabled: boolean;
  /** 注册是否必须邮箱验证码（.env 的 EMAIL_VERIFY_REQUIRED；false = 只需用户名和密码，客户端据此隐藏验证码栏） */
  emailVerifyRequired: boolean;
  /** 注册界面出不出「邀请码（选填）」一栏；关掉后注册接口收到邀请码直接报「邀请码无效」 */
  inviteCodeEnabled: boolean;
  /** 密码强度策略（注册/改密需 ≥10 位且含大小写字母、数字、特殊符号；旧账号下次密码登录时核验，不达标强制改密） */
  passwordPolicyEnabled: boolean;
  recordingEnabled: boolean;
  transcodingEnabled: boolean;
  lotteryEnabled: boolean;
  publicListEnabled: boolean;
  /** 影视库对不对用户开放（默认关）：关着时客户端不显示影视页，公开的 /vod/* 接口一律 403；后台上传和管理不受影响 */
  vodEnabled: boolean;
  /** 用户社交总开关（默认关）：关注、公开主页、在线观众头像；关着时弹幕昵称对普通观众打码（房主/管理员除外） */
  userSocialEnabled: boolean;
  /** 瓜友圈是否对用户开放（后台功能开关，默认开；关掉后网页入口隐藏、用户端接口 403） */
  momentsEnabled: boolean;
  /**
   * 是否给客户端下发 WebRTC(WHEP) 低延迟播放地址（默认取 .env 的 WEBRTC_PLAYBACK_ENABLED，true）。
   * 后台可运行时切换：关掉后网页 / App 都只走 HLS —— HLS 分片能被 CDN 跨观众缓存；
   * WebRTC 媒体是 UDP/TCP 直连源站、不经过 CDN（人多了源站带宽扛不住）。
   */
  webrtcPlaybackEnabled?: boolean;
}

/** StreamProvider 抽象 */
export interface StreamProvider {
  readonly name: string;
  createStream(input: { title: string; roomId: string }): Promise<{
    streamId: string;
    streamKey: string;
    playbackId: string;
    playbackUrl?: string;
  }>;
  getStream(streamId: string): Promise<{ status: RoomStatus }>;
  deleteStream(streamId: string): Promise<void>;
  listRecordings(streamId: string): Promise<RecordingAsset[]>;
}

export interface RecordingAsset {
  id: string;
  streamId: string;
  duration?: number;
  createdAt: number;
  downloadUrl?: string;
}

/** PaymentProvider 抽象 */
export interface PaymentProvider {
  readonly name: string;
  createOrder(order: {
    orderId: string;
    amount: number;
    coins: number;
    subject: string;
  }): Promise<PayResult>;
  verifyCallback(payload: unknown): Promise<VerifiedPayment>;
  queryOrder(orderId: string, providerRef?: string): Promise<PaymentOrderStatus>;
  refund(orderId: string, providerRef?: string): Promise<void>;
  /** 网关是否已配置可用；未实现视为恒可用（如 mock） */
  isConfigured?(): Promise<boolean>;
}

export interface PayResult {
  type: "form" | "url" | "qrcode";
  payload: string;
  /** 网关侧引用（如 Stripe session id），用于后续查单/退款 */
  providerRef?: string;
}

export interface VerifiedPayment {
  orderId: string;
  amount: number;
  providerTradeNo: string;
}

/* ---------------- 排行榜（GET /rank/*） ---------------- */

export type RankPeriod = "day" | "week" | "all";
export type RoomRankMetric = "viewers" | "gifts";
export type UserRankMetric = "coins_spent" | "gifts_received";

/** GET /rank/rooms 行 */
export interface RoomRankRow {
  roomId: string;
  title: string;
  ownerName: string;
  metricValue: number;
}

/** GET /rank/users 行 */
export interface UserRankRow {
  userId: string;
  userName: string;
  metricValue: number;
}

/** GET /rank/vip 行 */
export interface VipRankRow {
  userId: string;
  userName: string;
  expiresAt: number;
}
