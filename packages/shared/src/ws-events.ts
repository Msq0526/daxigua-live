/**
 * WebSocket 事件协议（客户端与服务端共享）
 */

export const WS_EVENTS = {
  // 客户端 → 服务端
  JOIN_ROOM: "join_room",
  LEAVE_ROOM: "leave_room",
  HEARTBEAT: "heartbeat",

  // 服务端 → 客户端
  DANMAKU: "danmaku",
  GIFT: "gift",
  /** 用户进入直播间（带等级/进场特效档位） */
  ROOM_ENTRY: "room.entry",
  REDPACKET_CREATED: "redpacket.created",
  REDPACKET_CLAIMED: "redpacket.claimed",
  LOTTERY_STARTED: "lottery.started",
  LOTTERY_JOINED: "lottery.joined",
  LOTTERY_DRAWN: "lottery.drawn",
  PRESENCE: "presence",
  ROOM_STATUS: "room.status",
  MUTE: "mute",
  /** 有人被踢出直播间 / 拉黑：客户端发现是自己就退出房间并提示（服务端同时掐掉播放凭据） */
  ROOM_KICK: "room.kick",
  /** 连麦麦位变化（申请/上麦/下麦） */
  MIC_UPDATED: "mic.updated",
  /** 1v1 私密视频通话状态变化（仅双方与后台消费） */
  PV_UPDATED: "pv.updated",
  /**
   * 直播间的「主播忙碌」状态：主播正在私密通话中 / 通话结束。全房间广播，
   * 只带剩余时间，不带通话 ID 与发起人——同房观众只需要知道要等多久，不需要知道在和谁通话。
   */
  PV_BUSY: "pv.busy",
  /** 全站广播：要求所有在线页面刷新（维护模式切换 / 管理员手动触发） */
  SYSTEM_RELOAD: "system.reload",
} as const;

export type WsEventName = (typeof WS_EVENTS)[keyof typeof WS_EVENTS];

/** 弹幕消息 */
export interface DanmakuMessage {
  id: string;
  roomId: string;
  userId?: string;
  guestId?: string;
  name: string;
  avatar?: string;
  color?: string;
  content: string;
  ts: number;
}

/** 礼物事件 */
export interface GiftMessage {
  id: string;
  roomId: string;
  fromUserId?: string;
  fromName: string;
  fromAvatar?: string;
  giftId: string;
  giftName: string;
  giftIcon?: string;
  count: number;
  price: number;
  ts: number;
}

/** 在线人数 */
/** 连麦麦位（付费连麦） */
export interface MicSeatMessage {
  /** 麦位申请/占用记录 id */
  id: string;
  roomId: string;
  userId: string;
  userName: string;
  seatNo: number;
  priceCoins: number;
  /** 1=本次申请使用了免费连麦次数（不扣币）；0=付费 */
  freeMic?: number;
  /** pending=待房主同意 active=在麦上 ended=已下麦 rejected=已拒绝 */
  status: "pending" | "active" | "ended" | "rejected";
  createdAt: number;
  approvedAt?: number;
  /** 连麦推流路径（仅 active 提供）：即 MediaMTX 路径名，推流端 RTMP/WHIP 目标 */
  streamKey?: string;
  /** HLS 拉流地址（/hls/<streamKey>/index.m3u8，走 server 代理） */
  playbackUrl?: string;
  /** WHEP 播放地址（WebRTC 低延迟拉流） */
  whepUrl?: string;
  ts: number;
}

export interface PresenceMessage {
  roomId: string;
  viewerCount: number;
  registeredCount: number;
  guestCount: number;
}

/** 房间状态变更 */
export interface RoomStatusMessage {
  roomId: string;
  status: "idle" | "connected" | "active";
  ts: number;
}

/** 房间里有人被禁言（房管操作 / 刷屏自动禁言）：userId 或 guestId 命中自己的客户端显示禁言提示 */
export interface RoomMuteMessage {
  roomId: string;
  userId?: string;
  guestId?: string;
  /** 禁言多少秒；0 / 缺省 = 永久 */
  durationSec?: number;
  /** 原因（自动禁言时带给被禁言的人看） */
  reason?: string;
}

/** 房间里有人被踢出 / 拉黑：userId 或 guestId 命中自己的客户端退出房间 */
export interface RoomKickMessage {
  roomId: string;
  userId?: string;
  guestId?: string;
  /** 到什么时候不能再进（ms 时间戳）；permanent = 拉黑 */
  until?: number;
  permanent?: boolean;
}

/** 红包事件 */
export interface RedpacketMessage {
  id: string;
  roomId: string;
  total: number;
  count: number;
  mode: "random" | "equal";
  ts: number;
}

export interface RedpacketClaimedMessage {
  redpacketId: string;
  roomId: string;
  userName: string;
  amount: number;
  ts: number;
}

/** 抽奖事件 */
export interface LotteryMessage {
  id: string;
  roomId: string;
  title: string;
  winnerCount: number;
  /** 奖品类型：mic=免费连麦 1 次 */
  prize?: "mic";
  /** 本次是否免费发起（前 3 次/日） */
  free?: boolean;
  ts: number;
}

export interface LotteryDrawnMessage {
  id: string;
  roomId: string;
  winners: string[];
  /** 中奖者用户名（弹窗展示用） */
  winnerNames?: string[];
  participants?: number;
  /** 奖品类型：mic=免费连麦 1 次 */
  prize?: "mic";
  ts: number;
}

/** 客户端 → 服务端 载荷 */
export interface JoinRoomPayload {
  roomId: string;
  password?: string;
}

/** 进场特效档位（由服务端按用户充值等级映射） */
export type EntryEffectTier = 0 | 1 | 2 | 3;

/**
 * 用户进入直播间广播（room.entry）：
 * level/effectTier 由服务端在 join 时注入，前端按档位渲染进场特效。
 *   tier 0 = 普通进场（VIP1~2 / 游客）
 *   tier 1 = 银色字幕条（VIP3~5）
 *   tier 2 = 金色字幕条 + 动画（VIP6~8）
 *   tier 3 = 全屏横幅 + 专属动画（VIP9~10，admin 恒为 3）
 */
export interface RoomEntryMessage {
  roomId: string;
  userId?: string;
  guestId?: string;
  name: string;
  avatar?: string;
  level: number;
  levelBadge: string;
  effectTier: EntryEffectTier;
  ts: number;
}

/** 1v1 私密视频通话状态变化（广播不含流地址——地址仅经鉴权接口下发给双方与后台） */
export interface PrivateCallMessage {
  callId: string;
  roomId: string;
  userId: string;
  userName: string;
  status: "pending" | "active" | "ended" | "rejected";
  /** 通话时长（分钟，approve 时确定） */
  minutes: number;
  /** 通话到期时间戳（ms），active 才有 */
  expiresAt?: number;
  ts: number;
}

/** 直播间公开的「主播忙碌」状态（不含通话 ID / 发起人） */
export interface PrivateCallBusyMessage {
  roomId: string;
  /** true = 主播正在私密通话中 */
  inCall: boolean;
  /** 通话到期时间戳（ms）；inCall 为 true 时有 */
  expiresAt?: number;
  /** 本档通话时长（分钟） */
  minutes?: number;
  /** 接通时间戳（ms） */
  startedAt?: number;
  ts: number;
}
