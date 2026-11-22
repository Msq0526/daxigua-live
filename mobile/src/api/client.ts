import AsyncStorage from "@react-native-async-storage/async-storage";
import { API_BASE } from "../config";

const TOKEN_KEY = "starlive.token";
const USER_KEY = "starlive.user";

export interface UserProfile {
  id: string;
  name: string;
  username: string;
  email?: string;
  avatarUrl?: string;
  banned: boolean;
  muted: boolean;
  isSuperAdmin?: boolean;
  /** /auth/me 合并下发：RBAC 角色权限 + 用户级权限（broadcast / external_source），对齐 Web hasUserPerm */
  permissions?: string[];
  /** 等级徽章文案（后端可选返回） */
  levelBadge?: string;
  /** 注册时间（后端 toProfile 未下发则展示「--」，不造字段） */
  createdAt?: string | number;
}

export interface ApiEnvelope<T> {
  code: number;
  message: string;
  data: T;
}

let tokenCache: string | null = null;

export async function loadToken(): Promise<string | null> {
  if (tokenCache) return tokenCache;
  tokenCache = await AsyncStorage.getItem(TOKEN_KEY);
  return tokenCache;
}

export async function saveToken(token: string | null): Promise<void> {
  tokenCache = token;
  if (token) await AsyncStorage.setItem(TOKEN_KEY, token);
  else await AsyncStorage.removeItem(TOKEN_KEY);
}

export async function saveUser(user: UserProfile | null): Promise<void> {
  if (user) await AsyncStorage.setItem(USER_KEY, JSON.stringify(user));
  else await AsyncStorage.removeItem(USER_KEY);
}

export async function loadUser(): Promise<UserProfile | null> {
  const raw = await AsyncStorage.getItem(USER_KEY);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as UserProfile;
  } catch {
    return null;
  }
}

export class ApiError extends Error {
  code: number;
  constructor(message: string, code = -1) {
    super(message);
    this.code = code;
  }
}

async function request<T>(
  path: string,
  init: RequestInit & { auth?: boolean } = {},
): Promise<T> {
  const { auth = true, ...rest } = init;
  const headers: Record<string, string> = {
    Accept: "application/json",
    ...(rest.headers as Record<string, string> | undefined),
  };
  if (rest.body && !headers["Content-Type"]) headers["Content-Type"] = "application/json";

  if (auth) {
    const token = await loadToken();
    // 后端同时支持 Cookie(Web) 和 Authorization: Bearer(App)
    if (token) headers.Authorization = `Bearer ${token}`;
  }

  let res: Response;
  try {
    res = await fetch(`${API_BASE}${path}`, { ...rest, headers });
  } catch (e) {
    throw new ApiError(`网络错误：${(e as Error).message}`);
  }

  let body: ApiEnvelope<T> | null = null;
  try {
    body = (await res.json()) as ApiEnvelope<T>;
  } catch {
    /* 非 JSON 响应 */
  }

  if (!res.ok || (body && body.code !== 0)) {
    throw new ApiError(body?.message || `请求失败(${res.status})`, body?.code ?? res.status);
  }
  return (body as ApiEnvelope<T>).data;
}

export const api = {
  get: <T>(path: string, auth = true) => request<T>(path, { method: "GET", auth }),
  post: <T>(path: string, body?: unknown, auth = true) =>
    request<T>(path, {
      method: "POST",
      auth,
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
};

/* ---------------- 开播权限（对齐 Web：BroadcastPermCard + hasUserPerm("broadcast")） ---------------- */

export interface BroadcastApplication {
  id: string;
  userId: string;
  username?: string;
  name?: string;
  status: "pending" | "approved" | "rejected";
  note: string;
  rejectReason: string;
  reviewedBy: string;
  createdAt: number;
  reviewedAt: number;
}

export const broadcastApi = {
  /** 提交开播申请（一人一条 pending，重复 409） */
  apply: (note?: string) =>
    api.post<{ ok: true; id: string; status: string }>("/broadcast/apply", note ? { note } : {}),
  /** 查自己的申请状态（无申请返回 null） */
  my: () => api.get<BroadcastApplication | null>("/broadcast/my"),
};

/**
 * 是否拥有某项用户级权限（对齐 Web hasUserPerm）：
 * 超管恒 true；普通用户看 /auth/me 合并下发的 permissions 数组。
 * permissions 缺省（旧缓存 user 等）时按「无权限」处理，由 UI 走申请流兜底。
 */
export function hasUserPerm(user: UserProfile | null, perm: string): boolean {
  if (!user) return false;
  if (user.isSuperAdmin) return true;
  return user.permissions?.includes(perm) ?? false;
}

/* ---------------- 最近登录账号（切换账号时预填用户名） ---------------- */

const LAST_ACCOUNT_KEY = "starlive.lastAccount";

export async function saveLastAccount(account: string): Promise<void> {
  const a = account.trim();
  if (a) await AsyncStorage.setItem(LAST_ACCOUNT_KEY, a);
}

export async function loadLastAccount(): Promise<string | null> {
  try {
    return await AsyncStorage.getItem(LAST_ACCOUNT_KEY);
  } catch {
    return null;
  }
}

/* ---------------- 业务接口 ---------------- */

export interface LoginResult {
  user: UserProfile;
  token: string;
}

export const authApi = {
  login: (account: string, password: string) =>
    api.post<LoginResult>("/auth/login", { account, password }, false),
  register: (username: string, password: string, email?: string, emailCode?: string) =>
    api.post<LoginResult>("/auth/register", { username, password, email, emailCode }, false),
  sendEmailCode: (email: string) =>
    api.post<{ ok: boolean; expireMinutes: number; devCode?: string }>(
      "/auth/send-code",
      { email },
      false,
    ),
  me: () => api.get<{ user: UserProfile | null }>("/auth/me"),
};

export interface RoomListItem {
  id: string;
  title: string;
  ownerId: string;
  isPublic: boolean;
  category?: string;
  status: "idle" | "connected" | "active";
  announcement?: string;
  playbackUrl?: string;
  whepUrl?: string;
  viewerCount: number;
  /** 付费房间（可选字段，后端未就绪时不崩） */
  isPaid?: boolean;
  pricePerMinCoins?: number;
  /** 内容源观看房：仅观看（隐藏弹幕输入/礼物/连麦入口） */
  roomType?: "normal" | "redirect";
}

/** 建房入参（对齐 Web /room/create，服务端仅需要 title；其余可选） */
export interface CreateRoomInput {
  title: string;
  customRoomId?: string;
  announcement?: string;
  isPublic?: boolean;
  password?: string;
  category?: string;
  tags?: string[];
}

export const roomApi = {
  list: (params?: { q?: string; category?: string; mine?: boolean }) => {
    const sp = new URLSearchParams();
    if (params?.q) sp.set("q", params.q);
    if (params?.category) sp.set("category", params.category);
    if (params?.mine) sp.set("mine", "true");
    const qs = sp.toString();
    return api.get<RoomListItem[]>(`/room/list${qs ? `?${qs}` : ""}`);
  },
  get: (roomId: string) => api.get<RoomListItem & { streamKey?: string }>(`/room/get?roomId=${roomId}`),
  /** 创建直播间（需 broadcast 权限；一账号一房，重复建房 403） */
  create: (input: CreateRoomInput) => api.post<RoomListItem & { streamKey?: string }>("/room/create", input),
  heartbeat: (roomId: string) => api.post(`/room/${roomId}/heartbeat`, {}),
  online: (roomId: string) =>
    api.get<{ users: { id: string; name: string; avatarUrl?: string }[]; guestCount: number }>(
      `/room/online?roomId=${roomId}`,
    ),
  /** 按需转推：flv/直链频道房触发服务端 ffmpeg 转推，返回平台 HLS 播放地址 */
  playRedirect: (roomId: string) =>
    api.post<{ playUrl: string; reused: boolean }>("/room/play-redirect", { roomId }),
};

/* ---------------- 标签（全动态，对齐 Web 端 /tags/list） ---------------- */

/** 动态标签行（与 Web 端 TagRow 一致） */
export interface TagRow {
  id: string;
  name: string;
  /** 是否内置（全动态体系下恒 false） */
  builtin?: boolean;
}

export const tagsApi = {
  list: () => api.get<TagRow[]>("/tags/list"),
};

/* ---------------- 广场（四标签聚合，对齐 Web 端） ---------------- */

/** 广场标签：全部 / 娱乐直播 / 热门直播 / 精彩直播（与 Web 一致） */
export type PlazaTab = "all" | "entertainment" | "hot" | "wonderful";

export interface PlazaRoom extends RoomListItem {}

export interface PlazaPage {
  /** 本页房间；watchTop50/all/entertainment 一次拉全量，wonderful 按 page 返回对应页 */
  rooms: PlazaRoom[];
  /** wonderful 分页用：是否还有下一页 */
  hasMore: boolean;
}

export type PlazaTabParam = PlazaTab | "";

/**
 * 广场聚合接口 /room/plaza?tab=&page=&pageSize=
 * - all            所有房（娱乐直播排最前）
 * - entertainment  normal active 房
 * - hot            观看数 top50 降序
 * - wonderful      redirect 房，分页每页 50
 * 服务端未上线时由调用方降级（ListScreen 兜底走 /room/list 派生同口径数据）。
 */
export const plazaApi = {
  page: async (
    tab: PlazaTabParam,
    page = 1,
    pageSize = 50,
    tag?: string,
  ): Promise<PlazaPage> => {
    const sp = new URLSearchParams();
    if (tab) sp.set("tab", tab);
    if (tag) sp.set("tag", tag);
    sp.set("page", String(page));
    sp.set("pageSize", String(pageSize));
    const data = await api.get<PlazaPage | PlazaRoom[]>(`/room/plaza?${sp.toString()}`);
    // 兼容两种实现：{rooms, hasMore} 包装体 / 直接返回数组（按 pageSize 推断 hasMore）
    if (Array.isArray(data)) {
      return { rooms: data, hasMore: data.length >= pageSize };
    }
    return { rooms: data?.rooms ?? [], hasMore: Boolean(data?.hasMore) };
  },
};

/** 进场特效档位（服务端按充值等级映射：0 普通 / 1 银 / 2 金 / 3 金条+横幅，admin 恒 3） */
export type EntryEffectTier = 0 | 1 | 2 | 3;

export interface DanmakuItem {
  id: string;
  roomId?: string;
  userId?: string;
  name: string;
  avatar?: string;
  content: string;
  ts: number;
  /** 进场消息扩展（room.entry 合入弹幕流时带）：无 effectTier 字段按 tier0 灰字渲染 */
  entry?: boolean;
  effectTier?: EntryEffectTier;
  level?: number;
  levelBadge?: string;
}

/** 服务端 room.entry 广播体（对齐 @starlive/shared RoomEntryMessage） */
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

export const danmakuApi = {
  /** 最近弹幕（服务端已按时间倒序截断） */
  recent: (roomId: string) => api.get<DanmakuItem[]>(`/danmaku/recent?roomId=${roomId}`),
  /** 发弹幕走 REST：服务端持久化后再通过 socket 广播 */
  send: (roomId: string, content: string) =>
    api.post<DanmakuItem>("/danmaku/send", { roomId, content }),
};

export interface GiftDef {
  id: string;
  name: string;
  price: number;
  icon?: string;
}

export const giftApi = {
  list: () => api.get<GiftDef[]>("/gift/list"),
  send: (roomId: string, giftId: string, count: number) =>
    api.post("/gift/send", { roomId, giftId, count }),
};

export interface MicSeat {
  id: string;
  roomId: string;
  userId: string;
  userName: string;
  seatNo: number;
  priceCoins: number;
  status: "pending" | "active" | "ended" | "rejected";
  createdAt: number;
}

export interface MicInfo {
  enabled: boolean;
  priceCoins: number;
  maxSeats: number;
  activeSeats: MicSeat[];
  myApplication?: MicSeat;
  isOwner: boolean;
}

export const micApi = {
  list: (roomId: string) => api.get<MicInfo>(`/mic/list?roomId=${roomId}`),
  apply: (roomId: string) => api.post<{ application: MicSeat; priceCoins: number }>("/mic/apply", { roomId }),
  end: (applicationId: string) => api.post("/mic/end", { applicationId }),
};

/* ---------------- 红包（对齐 Web RedpacketPanel：/redpacket/*） ---------------- */

/** /redpacket/list 返回项（服务端 list 已算好 claimed/expired/empty） */
export interface RedpacketItem {
  id: string;
  roomId: string;
  senderId: string;
  total: number;
  count: number;
  mode: "random" | "equal";
  createdAt: number;
  expiresAt: number;
  claimed: number;
  expired: boolean;
  empty: boolean;
}

export const redpacketApi = {
  /** 房间红包列表（公开接口，最新 50 个，倒序） */
  list: (roomId: string) => api.get<RedpacketItem[]>(`/redpacket/list?roomId=${roomId}`),
  /** 发红包：扣发送方余额，重复/超额由后端报错（admin 账号 403「管理员账号不支持发红包」） */
  create: (roomId: string, total: number, count: number, mode: "random" | "equal") =>
    api.post<{ id: string }>("/redpacket/create", { roomId, total, count, mode }),
  /** 抢红包：成功返回本份金额；重复领取 6001「你已经领取过该红包」 */
  claim: (redpacketId: string) => api.post<{ amount: number }>("/redpacket/claim", { redpacketId }),
};

/* ---------------- 抽奖（对齐 Web LotteryPanel：/lottery/*） ---------------- */

/** /lottery/get 返回的进行中抽奖（无活动抽奖时为 null；开奖后服务端即清除） */
export interface LotteryInfo {
  id: string;
  roomId: string;
  ownerId: string;
  title: string;
  winnerCount: number;
  startedAt: number;
  endsAt: number;
  drawn: boolean;
  participants: number;
  /** 开奖后前端写入的中奖名单（服务端 get 开奖即清 null，web 同款用事件/开奖返回值回填展示） */
  winners?: string[];
}

/** /lottery/status 返回（非房主为 null）：今日免费次数与扣费单价（前端提示用） */
export interface LotteryStatus {
  freeLeft: number;
  used: number;
  dailyFree: number;
  price: number;
  nextCost: number;
}

export const lotteryApi = {
  /** 当前房间进行中的抽奖（公开；null = 无） */
  get: (roomId: string) => api.get<LotteryInfo | null>(`/lottery/get?roomId=${roomId}`),
  /** 房主发起配额状态（非房主返回 null，调用方按 null 处理） */
  status: (roomId: string) => api.get<LotteryStatus | null>(`/lottery/status?roomId=${roomId}`),
  /** 发起抽奖（仅房主；每日前 3 次免费，第 4 次起 charged = 连麦单价） */
  create: (roomId: string, title: string, winnerCount: number, durationSec: number) =>
    api.post<{ id: string; endsAt: number; prize: string; free: boolean; charged: number }>(
      "/lottery/create",
      { roomId, title, winnerCount, durationSec, prize: "mic" },
    ),
  /** 参与抽奖（重复参与 ALREADY_JOINED） */
  join: (lotteryId: string) => api.post<{ ok: true }>("/lottery/join", { lotteryId }),
  /** 开奖（仅房主）：返回中奖者；开奖后当前抽奖被清除，直接用返回值展示 */
  draw: (lotteryId: string) =>
    api.post<{ winners: string[]; winnerNames: string[]; prize: string }>("/lottery/draw", { lotteryId }),
};

/* ---------------- 主播直播场次收益（对齐 /room/my-sessions） ---------------- */

/** 场次行：后端直接下发 snake_case 列字段，前端原样使用 */
export interface LiveSessionItem {
  id: string;
  room_id: string;
  title: string | null;
  started_at: number;
  ended_at: number | null;
  gift_total: number;
  gift_count: number;
  status: "live" | "ended";
}

export const sessionApi = {
  /** 我的直播场次收益（按开始时间倒序，分页） */
  list: (page = 1, pageSize = 20) =>
    api.get<{ items: LiveSessionItem[]; total: number }>(
      `/room/my-sessions?page=${page}&pageSize=${pageSize}`,
    ),
};

export const walletApi = {
  balance: () => api.get<{ coins: number; totalRecharged: number; totalWithdrawn: number }>("/balance"),
  orders: () => api.get<unknown[]>("/payment/orders"),
};

export const systemApi = {
  config: () =>
    api.get<{
      currencyName: string;
      currencySymbol: string;
      coinRatio: number;
      manualQrAlipay: string;
      manualQrWechat: string;
      manualPayTip: string;
      /** 客服 QQ 号（可选）：App 客服悬浮球弹窗展示二维码用 */
      customerServiceQq?: string;
      /** 广场分区（可选，后端未就绪时前端用默认分区） */
      categories?: string[];
      /** 以下为公开配置里的展示字段（admin 只读配置卡用） */
      vipEnabled?: boolean;
      vipPriceCoins?: number;
      vipDurationHours?: number;
      paidRoomEnabled?: boolean;
    }>("/system/config", false),
  /** 功能开关（公开）：注册开关等，admin 只读配置卡用 */
  features: () =>
    api.get<{ registrationEnabled?: boolean }>("/system/features", false),
};

/* ---------------- 排行榜 ---------------- */

export type RankPeriod = "day" | "week" | "all";

export interface RoomRankItem {
  roomId: string;
  title?: string;
  ownerName?: string;
  /** metricValue 可能缺省，前端容错显示 */
  metricValue?: number;
}

export interface UserRankItem {
  userId: string;
  userName?: string;
  metricValue?: number;
}

export interface VipRankItem {
  userId: string;
  userName?: string;
  /** 时间戳（ms）或 ISO 字符串，均容错 */
  expiresAt?: number | string;
}

export const rankApi = {
  rooms: (metric: "viewers" | "gifts", period: RankPeriod) =>
    api.get<RoomRankItem[]>(`/rank/rooms?metric=${metric}&period=${period}`),
  users: (metric: "coins_spent" | "gifts_received", period: RankPeriod) =>
    api.get<UserRankItem[]>(`/rank/users?metric=${metric}&period=${period}`),
  vip: () => api.get<VipRankItem[]>("/rank/vip"),
};

/* ---------------- VIP 会员 / 观看付费 ---------------- */

export interface VipStatus {
  active?: boolean;
  expiresAt?: number | string;
  priceCoins?: number;
  durationHours?: number;
  enabled?: boolean;
  /** 免费试看时长（秒），服务端可选返回 */
  freeTrialSeconds?: number;
}

export const vipApi = {
  status: () => api.get<VipStatus>("/vip/status"),
  /** 会员档位（后台自定义；days=0 表示永久会员） */
  packages: () =>
    api.get<{
      vipEnabled: boolean;
      packages: { days: number; coins: number; permanent?: boolean; label?: string }[];
    }>("/vip/packages"),
  purchase: (packageIndex = 0) =>
    api.post<{ expiresAt?: number | string; permanent?: boolean }>("/vip/purchase", { packageIndex }),
};

export const pvApi = {
  config: () =>
    api.get<{
      pvEnabled: boolean;
      packages: { minutes: number; coins: number }[];
    }>("/pv/config"),
  list: (roomId: string) => api.get<PvCallView>(`/pv/list?roomId=${encodeURIComponent(roomId)}`),
  apply: (roomId: string, packageIndex: number, userName?: string) =>
    api.post<{ message: { callId: string; whipUrl: string; playbackUrl: string } }>("/pv/apply", {
      roomId,
      packageIndex,
      userName,
    }),
  approve: (callId: string) => api.post("/pv/approve", { callId }),
  reject: (callId: string) => api.post("/pv/reject", { callId }),
  end: (callId: string) => api.post("/pv/end", { callId }),
  publish: () =>
    api.get<{ callId: string; roomId: string; minutes: number; status: string; whipUrl: string; playbackUrl: string }>(
      "/pv/publish",
    ),
  activeStream: (roomId: string) =>
    api.get<{ callId: string; whepUrl?: string }>(`/pv/active-stream?roomId=${encodeURIComponent(roomId)}`),
};

export interface PvCallView {
  pvEnabled: boolean;
  /** 功能开启且房主有直播权限 */
  pvAvailable?: boolean;
  packages: { minutes: number; coins: number }[];
  isOwner: boolean;
  myCall: {
    callId: string;
    status: "pending" | "active" | "ended" | "rejected";
    minutes: number;
    expiresAt?: number;
    whipUrl: string;
    playbackUrl: string;
  } | null;
  ownerView: {
    pending: { id: string; userName: string }[];
    active: { id: string; userName: string; whepUrl?: string } | null;
  } | null;
  active: { callId: string; userId: string; userName: string; minutes: number; expiresAt?: number } | null;
  pendingCount: number;
}

/* ---------------- 影视点播（TVBox-lite 直连版；会员专享） ---------------- */

/** 影视卡片（后端契约：列表绝不返回 url，地址只在 /vod/:id/play 按需下发） */
export interface VodCard {
  id: string;
  name: string;
  cover?: string | null;
  category: string;
  sort?: number;
  playCount?: number;
}

export const vodApi = {
  /** 影视列表（需登录；卡片无地址字段） */
  list: () => api.get<VodCard[]>("/vod/list", true),
  /** 热门影视：播放量 top100（登录可见卡片，无地址字段） */
  hot: () => api.get<VodCard[]>("/vod/hot", true),
  /** 播放地址（需登录 + 会员；非会员 403「开通会员后可观看」由 ApiError 抛出） */
  play: (id: string) => api.get<{ playUrl: string }>(`/vod/${id}/play`, true),
};

export type WatchMode = "owner" | "vip" | "trial" | "paid";
/**
 * 观看拦停原因：
 * - trial_expired / insufficient_balance：服务端 /watch/heartbeat 402（付费房链路）
 * - site_trial_expired：全站试看 180 秒到期（前端本地计时，非服务端下发）
 */
export type WatchDenyReason = "trial_expired" | "insufficient_balance" | "site_trial_expired";

export interface WatchHeartbeatOk {
  code: 0;
  ok: true;
  mode: WatchMode;
  /** 距试看结束剩余秒数 */
  remainingSeconds?: number;
  /** 已观看秒数（服务端持久化在 watch_trials，退出重进不重置） */
  watchedSeconds?: number;
}

export interface WatchHeartbeatDenied {
  code: 402;
  ok: false;
  reason: WatchDenyReason;
}

export type WatchHeartbeatResult = WatchHeartbeatOk | WatchHeartbeatDenied;

type WatchHeartbeatBody = ApiEnvelope<{
  ok?: boolean;
  mode?: WatchMode;
  remainingSeconds?: number;
  watchedSeconds?: number;
  reason?: WatchDenyReason;
}>;

/**
 * 观看心跳（每 10 秒一次）。
 * 402（试看过期/余额不足）不抛错：返回结构化结果，由 UI 决定是否弹付费墙并暂停心跳。
 */
export async function watchHeartbeat(roomId: string): Promise<WatchHeartbeatResult> {
  const token = await loadToken();
  const headers: Record<string, string> = {
    Accept: "application/json",
    "Content-Type": "application/json",
  };
  if (token) headers.Authorization = `Bearer ${token}`;

  let res: Response;
  try {
    res = await fetch(`${API_BASE}/watch/heartbeat`, {
      method: "POST",
      headers,
      body: JSON.stringify({ roomId }),
    });
  } catch (e) {
    throw new ApiError(`网络错误：${(e as Error).message}`);
  }

  let body: WatchHeartbeatBody | null = null;
  try {
    body = (await res.json()) as WatchHeartbeatBody;
  } catch {
    /* 非 JSON 响应 */
  }

  if (res.status === 402 || body?.code === 402) {
    return { code: 402, ok: false, reason: body?.data?.reason ?? "trial_expired" };
  }
  if (!res.ok || !body || body.code !== 0) {
    throw new ApiError(body?.message || `请求失败(${res.status})`, body?.code ?? res.status);
  }
  const d = body.data ?? {};
  return {
    code: 0,
    ok: true,
    mode: d.mode ?? "trial",
    remainingSeconds: typeof d.remainingSeconds === "number" ? d.remainingSeconds : undefined,
    watchedSeconds: typeof d.watchedSeconds === "number" ? d.watchedSeconds : undefined,
  };
}
