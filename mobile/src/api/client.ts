import AsyncStorage from "@react-native-async-storage/async-storage";
import * as SecureStore from "expo-secure-store";
import { apiBase, rotateServer, serverCandidates, serverConfigured } from "../config";

const TOKEN_KEY = "starlive.token";
const USER_KEY = "starlive.user";

/**
 * 登录令牌的存储位置。
 *
 * 曾存在 AsyncStorage：在 Android 上就是 sqlite 里的明文——root 过的设备、
 * 开启了 USB 调试的设备（adb backup / run-as）、或任何有存储权限的 App 都能直接读出来，
 * 拿到就等于拿到了账号（7 天有效）。现在放系统加密存储（Android Keystore）。
 * 迁移：首次启动时把旧位置里的令牌搬过去并删除明文。
 */
const TOKEN_SECURE_KEY = "starlive.token.v1";
let tokenCache: string | null = null;

/** 把旧位置（AsyncStorage 明文）里的令牌搬进加密存储；搬不动就留在原地，由调用方回退读取 */
async function migrateLegacyToken(): Promise<string | null> {
  try {
    const legacy = await AsyncStorage.getItem(TOKEN_KEY);
    if (!legacy) return null;
    await SecureStore.setItemAsync(TOKEN_SECURE_KEY, legacy);
    await AsyncStorage.removeItem(TOKEN_KEY);
    return legacy;
  } catch {
    return null;
  }
}

async function readLegacyToken(): Promise<string | null> {
  try {
    return await AsyncStorage.getItem(TOKEN_KEY);
  } catch {
    return null;
  }
}

export async function loadToken(): Promise<string | null> {
  if (tokenCache) return tokenCache;
  let fromSecure: string | null = null;
  try {
    fromSecure = await SecureStore.getItemAsync(TOKEN_SECURE_KEY);
  } catch {
    // 极少数设备 Keystore 不可用：走下面的回退（能登录，只是没有加密保护）
  }
  if (fromSecure) {
    tokenCache = fromSecure;
    // 加密存储里已有令牌：旧位置的明文副本没有用了，清掉
    await AsyncStorage.removeItem(TOKEN_KEY).catch(() => undefined);
    return tokenCache;
  }
  tokenCache = (await migrateLegacyToken()) ?? (await readLegacyToken());
  return tokenCache;
}

export async function saveToken(token: string | null): Promise<void> {
  tokenCache = token;
  let secureOk = false;
  try {
    if (token) await SecureStore.setItemAsync(TOKEN_SECURE_KEY, token);
    else await SecureStore.deleteItemAsync(TOKEN_SECURE_KEY);
    secureOk = true;
  } catch {
    /* Keystore 不可用 */
  }
  try {
    if (!secureOk && token) {
      // 回退：只能存明文（比每次启动都要重新登录好）
      await AsyncStorage.setItem(TOKEN_KEY, token);
      return;
    }
    await AsyncStorage.removeItem(TOKEN_KEY);
  } catch {
    /* 存不进去：下次启动需要重新登录 */
  }
}

/**
 * 登录态失效（服务端返回 401）时的全局处理：由 AuthContext 注册，
 * 清掉本地令牌并回到登录页。否则会出现「界面显示已登录、每个请求都报错」的假登录状态
 * （改密 / 封禁 / 令牌过期后都会这样）。
 */
let unauthorizedHandler: (() => void) | null = null;
export function setUnauthorizedHandler(fn: (() => void) | null): void {
  unauthorizedHandler = fn;
}
async function handleUnauthorized(): Promise<void> {
  tokenCache = null;
  await saveToken(null);
  unauthorizedHandler?.();
}

/** 用户资料缓存（非敏感，仅用于冷启动先渲染） */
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

/** 请求超时：RN 的 fetch 没有默认超时，连不上的地址会让界面永远停在「加载中」 */
const REQUEST_TIMEOUT_MS = 20_000;

/** 没有服务器地址时的统一提示 */
export const NO_SERVER_MESSAGE = "还没有设置服务器地址：请到「服务器设置」里填写";

/** 发请求的公共部分：带超时；网络错误翻译成人话 */
async function fetchWithTimeout(url: string, init: RequestInit): Promise<Response> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), REQUEST_TIMEOUT_MS);
  try {
    return await fetch(url, { ...init, signal: ctrl.signal });
  } catch {
    if (ctrl.signal.aborted) throw new ApiError("网络连接超时，请检查网络后重试");
    throw new ApiError("网络连接失败，请稍后重试");
  } finally {
    clearTimeout(timer);
  }
}

export class ApiError extends Error {
  code: number;
  constructor(message: string, code = -1) {
    super(message);
    this.code = code;
  }
}

/* ---------------- 服务器时间 ---------------- */
/** 本机与服务器的时间差（服务器时间 − 本机时间）。设备时钟不准时，倒计时 / 到期判断以服务器时间为准 */
let clockOffsetMs = 0;
function syncClock(res: Response) {
  const d = res.headers.get("date");
  if (!d) return;
  const server = Date.parse(d);
  if (!Number.isFinite(server)) return;
  const offset = server - Date.now();
  // Date 头精确到秒：与现有偏差不到 2 秒就不动，免得每次请求都让倒计时跳一下
  if (Math.abs(offset - clockOffsetMs) >= 2000) clockOffsetMs = offset;
}
export function serverNow(): number {
  return Date.now() + clockOffsetMs;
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
  if (rest.body && !(rest.body instanceof FormData) && !headers["Content-Type"]) {
    headers["Content-Type"] = "application/json";
  }

  if (auth) {
    const token = await loadToken();
    // 后端同时支持 Cookie(Web) 和 Authorization: Bearer(App)
    if (token) headers.Authorization = `Bearer ${token}`;
  }

  // 不知道服务器地址就不发：没有地址时默认的兜底主机在真机上根本不通，请求只会一直挂着
  if (!serverConfigured()) throw new ApiError(NO_SERVER_MESSAGE, -2);
  let res: Response;
  // 多地址故障切换：当前域名连不上（网络层失败）就换下一个候选重试，最多试 3 个。
  // 只用 HTTP 错误码不能说明服务器不可达——那种情况不换地址（否则会把「密码错了」当成域名挂了）。
  // 只有「可安全重放」的请求才自动重试：GET 与登录（登录无副作用）。下单 / 支付 / 发红包这类 POST
  // 一旦超时可能已经在服务端生效，自动重放会重复扣款——这类请求只切换地址供下次重试，本次如实报错。
  const method = (rest.method ?? "GET").toUpperCase();
  const retryable = method === "GET" || path === "/auth/login";
  // 候选地址统一成「站点源 + /api」：apiBase() 带 /api 后缀，切换地址时需要逐个补回，
  // 否则会请求到 /auth/login 这种缺前缀的路径（真实踩过：登录直接 404 Cannot POST /auth/login）。
  const origin = (u: string) => u.replace(/\/+$/, "").replace(/\/api$/, "");
  const primary = apiBase();
  const bases = [primary, ...serverCandidates().map((u) => `${origin(u)}/api`)]
    .filter((b, i, arr) => arr.indexOf(b) === i);
  let lastErr: unknown = null;
  res = undefined as unknown as Response;
  for (const base of bases.slice(0, 3)) {
    try {
      res = await fetchWithTimeout(`${base}${path}`, { ...rest, headers });
      break;
    } catch (e) {
      // 网络层失败（超时 / DNS / 连接被拒）：换下一个候选地址。密码错误是 HTTP 401，不会走到这里，
      // 所以不会把「密码错了」误判成「域名挂了」。
      lastErr = e;
      const next = await rotateServer(origin(base));
      if (!next || !retryable) break;
    }
  }
  if (!res) throw lastErr instanceof Error ? lastErr : new ApiError(NO_SERVER_MESSAGE, -2);
  syncClock(res);

  // 登录态失效：清掉令牌并通知全局回登录页（只对需要登录的请求；登录 / 注册本身返回 401 是密码错，不触发）
  if (auth && res.status === 401 && !path.startsWith("/auth/login")) {
    await handleUnauthorized();
    throw new ApiError("登录已失效，请重新登录", 401);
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
  /** multipart 上传（付款截图 / 瓜友圈配图等）：Content-Type 由 RN 自动带 boundary */
  postForm: <T>(path: string, form: FormData, auth = true) =>
    request<T>(path, { method: "POST", auth, body: form }),
  del: <T>(path: string, auth = true) => request<T>(path, { method: "DELETE", auth }),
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
  /** 注册；inviteCode 选填（后台生成了邀请码、注册界面出了这一栏才传） */
  register: (username: string, password: string, email?: string, emailCode?: string, inviteCode?: string) =>
    api.post<LoginResult>(
      "/auth/register",
      { username, password, email, emailCode, inviteCode: inviteCode?.trim() || undefined },
      false,
    ),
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
  /** 导入频道的标签名（只有导入频道带；没打标签的不带这个字段），卡片上最多显示两个 */
  tags?: string[];
  /**
   * 播放凭据：进房时服务端签发，拉流地址带上 ?tok=<playSid> 才能看（流地址本身不鉴权，凭据才是钥匙）；
   * 观看心跳每次续期，服务端拒绝续期（试看到期 / 余额不足）后流会随即中断。
   */
  playSid?: string;
  /** 主播是否正在私密通话中（公开状态：只有剩余时间，不含通话 ID 和发起人） */
  hostBusy?: PvBusy | null;
}

/** 直播间公开的「主播忙碌」状态 */
export interface PvBusy {
  inCall: boolean;
  /** 通话到期时间戳（ms） */
  expiresAt?: number;
  minutes?: number;
  startedAt?: number;
}
export interface RoomDetail extends RoomListItem {
  streamKey?: string;
  /** 推流令牌（仅房主 / 管理员）：推流地址必须带上，知道 streamKey 不等于能推流 */
  publishToken?: string;
  /** RTMP 推流串（OBS「串流密钥」填这个）：streamKey?tok=… */
  rtmpStreamKey?: string;
  /** 带推流令牌的 WHIP 推流地址（仅房主 / 管理员） */
  whipUrl?: string;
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
  get: (roomId: string) => api.get<RoomDetail>(`/room/get?roomId=${encodeURIComponent(roomId)}`),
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

/* ---------------- 广场（细分标签，对齐 Web 端） ---------------- */

/** 广场标签行里的一项：count 是这个标签下当前广场里有几个导入直播间 */
export interface PlazaTag {
  id: string;
  name: string;
  count: number;
}

export interface PlazaRoom extends RoomListItem {}

/**
 * 直播广场接口的返回（没有「全部」，只有一行细分标签）：
 * - rooms  自己开播的（在播，按人气）在前 + 当前标签下的导入直播间（广场池一共最多 50 个，坏了自动补位）
 * - tags   标签行：只列广场池里有房间的标签，房间多的在前
 * - tag    这次实际选中的标签 id（没传 tag 参数时服务端选第一个）
 */
export interface PlazaPage {
  rooms: PlazaRoom[];
  /** 服务端恒为 false（一次返回全部；字段留着对齐接口返回） */
  hasMore: boolean;
  tags: PlazaTag[];
  tag: string;
}

/**
 * 广场聚合接口 /room/plaza?tag=<标签 id>：不传 tag 由服务端选标签行的第一个。
 * 搜索不走这里（接口没有 q 参数），用 roomApi.list({ q })。
 * 服务端未上线时由调用方降级（ListScreen 兜底走 /room/list）。
 */
export const plazaApi = {
  list: async (tag?: string): Promise<PlazaPage> => {
    const qs = tag ? `?tag=${encodeURIComponent(tag)}` : "";
    const data = await api.get<PlazaPage | PlazaRoom[]>(`/room/plaza${qs}`);
    // 兼容两种实现：{rooms, hasMore, tags, tag} 包装体 / 直接返回数组；旧版服务端没有 tags、tag
    if (Array.isArray(data)) {
      return { rooms: data, hasMore: false, tags: [], tag: "" };
    }
    return {
      rooms: data?.rooms ?? [],
      hasMore: Boolean(data?.hasMore),
      tags: Array.isArray(data?.tags) ? data.tags : [],
      tag: data?.tag ?? "",
    };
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
  /** 在麦上时才有（不带凭据；观看要带房间的播放凭据） */
  playbackUrl?: string;
  whepUrl?: string;
}

export interface MicInfo {
  enabled: boolean;
  priceCoins: number;
  maxSeats: number;
  activeSeats: MicSeat[];
  /** 排队名单：只有房主拿得到 */
  pending?: MicSeat[];
  pendingCount?: number;
  myApplication?: MicSeat;
  isOwner: boolean;
}

export const micApi = {
  list: (roomId: string) => api.get<MicInfo>(`/mic/list?roomId=${roomId}`),
  apply: (roomId: string) => api.post<{ application: MicSeat; priceCoins: number }>("/mic/apply", { roomId }),
  end: (applicationId: string) => api.post("/mic/end", { applicationId }),
  /** 房主同意上麦（开始计时计费） */
  approve: (applicationId: string) => api.post("/mic/approve", { applicationId }),
  /** 房主拒绝（全额退款） */
  reject: (applicationId: string) => api.post("/mic/reject", { applicationId }),
  /**
   * 我的在麦信息 + 推流地址（已带申请人的推流令牌；不在麦上时 404「当前没有在麦上」）。
   * 麦位路径名对全房间公开（就在麦位播放地址里），没有令牌谁都能往这个麦位推自己的画面。
   */
  publish: () =>
    api.get<{
      applicationId: string;
      roomId: string;
      seatNo: number;
      streamKey: string;
      whipUrl: string;
    }>("/mic/publish"),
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

/* ---------------- 直播收益复盘（/room/my-earnings） ---------------- */

/** 收益筛选：今天 / 昨天 / 本月 / 上月 / 自定义（某天或某月） */
export type EarningsRangeKind = "today" | "yesterday" | "month" | "lastMonth" | "custom";

/** 场次明细（服务端已算好时长；仍在播的 endedAt 为 null，时长按当前时间） */
export interface EarningsSessionItem {
  id: string;
  roomId: string;
  title: string | null;
  startedAt: number;
  endedAt: number | null;
  durationSeconds: number;
  coins: number;
  giftCount: number;
  status: "live" | "ended";
}

/** 按天汇总（只含当天有场次的日期，按日期升序） */
export interface EarningsDailyItem {
  /** 上海时区日期 YYYY-MM-DD */
  date: string;
  coins: number;
  sessionCount: number;
  giftCount: number;
}

/** 时间范围收益汇总（服务端按 Asia/Shanghai 切天 / 切月） */
export interface EarningsSummary {
  /** 起始毫秒（含） */
  from: number;
  /** 结束毫秒（不含） */
  to: number;
  /** 展示文案：YYYY-MM-DD / YYYY-MM / 区间 */
  label: string;
  totalCoins: number;
  sessionCount: number;
  giftCount: number;
  avgCoins: number;
  daily: EarningsDailyItem[];
  sessions: EarningsSessionItem[];
}

export interface EarningsQuery {
  range: EarningsRangeKind;
  /** range=custom 时二选一：具体某天 YYYY-MM-DD */
  date?: string;
  /** range=custom 时二选一：某个自然月 YYYY-MM */
  month?: string;
}

export const earningsApi = {
  /** 按时间范围汇总我的直播收益（数据以 live_sessions 表为准） */
  summary: (q: EarningsQuery) => {
    const sp = new URLSearchParams();
    sp.set("range", q.range);
    if (q.range === "custom") {
      if (q.date) sp.set("date", q.date);
      else if (q.month) sp.set("month", q.month);
    }
    return api.get<EarningsSummary>(`/room/my-earnings?${sp.toString()}`);
  },
};

export const walletApi = {
  balance: () => api.get<{ coins: number; totalRecharged: number; totalWithdrawn: number }>("/balance"),
  orders: () => api.get<unknown[]>("/payment/orders"),
};

/**
 * 功能开关（/system/features，公开）。字段全部按可选处理：旧版服务器不下发的项按 undefined 算。
 * 取不到 / 没下发的开关一律当「关」处理，不能拿默认值去开功能。
 */
export interface SystemFeatures {
  /** 维护模式：开启后除公开配置外的接口对普通用户一律 403「系统维护中」 */
  maintenanceEnabled?: boolean;
  /** 维护公告（后台填了才有） */
  maintenanceMessage?: string;
  registrationEnabled?: boolean;
  /** 注册要不要邮箱验证码：只认服务端 .env 的 EMAIL_VERIFY_REQUIRED，后台的功能开关改不了它 */
  emailVerifyRequired?: boolean;
  /** 注册界面出不出「邀请码（选填）」栏；关掉后注册接口收到邀请码直接报「邀请码无效」 */
  inviteCodeEnabled?: boolean;
  recordingEnabled?: boolean;
  transcodingEnabled?: boolean;
  lotteryEnabled?: boolean;
  publicListEnabled?: boolean;
  /** 影视库对不对用户开放（默认关）：关着时 App 底部不显示「影视」页，公开的 /vod/* 接口一律 403 */
  vodEnabled?: boolean;
  /** 瓜友圈是否对用户开放（默认开）：关掉后底部不显示入口，用户端接口 403 */
  momentsEnabled?: boolean;
}

export const systemApi = {
  /** 服务端下发的备用域名（公开接口；主域名打不开时 App 自动切换用） */
  endpoints: () => api.get<{ domains: string[] }>("/system/endpoints", false),
  config: () =>
    api.get<{
      currencyName: string;
      currencySymbol: string;
      coinRatio: number;
      /** 客服 QQ 号（可选）：App 客服悬浮球弹窗展示二维码用 */
      customerServiceQq?: string;
      // 收款码图片地址和提示不在这里：1.6.0 起用下单返回里的（见 api/payment.ts）；广场分区服务端已不再下发
      /** 以下为公开配置里的展示字段（admin 只读配置卡 / 开播页用） */
      vipEnabled?: boolean;
      /** 服务端的单档会员价格（没配档位时的兜底；配了档位以 vipApi.packages() 为准） */
      vipPriceCoins?: number;
      vipDurationHours?: number;
      paidRoomEnabled?: boolean;
    }>("/system/config", false),
  /** 功能开关（公开）：注册开关、注册要不要邮箱验证码、注册出不出邀请码栏等，admin 只读配置卡 / 注册页 / 底部「影视」入口用 */
  features: () => api.get<SystemFeatures>("/system/features", false),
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

/** 房间通话视图（/pv/list）：服务端按身份裁剪，非当事人拿不到任何流地址 */
export interface PvCallView {
  pvEnabled: boolean;
  /** 功能开启且房主有直播权限 */
  pvAvailable?: boolean;
  packages: { minutes: number; coins: number }[];
  isOwner: boolean;
  /** 发起者：pending 时只有自己的推流地址；接通后还有看主播那路流的地址（peer*，双向通话） */
  myCall: ({
    callId: string;
    status: "pending" | "active" | "ended" | "rejected";
    minutes: number;
    expiresAt?: number;
    whipUrl?: string;
    playbackUrl?: string;
    sid?: string;
    peerWhepUrl?: string;
    peerPlaybackUrl?: string;
  }) | null;
  /** 主播：接通后拿到看发起者这路流的地址 + 自己这路流的推流地址（owner*） */
  ownerView: {
    pending: { id: string; userName: string; minutes?: number }[];
    active: {
      id: string;
      userName: string;
      /** 选的档位与到期时间（服务端 baseView 给的） */
      minutes: number;
      expiresAt?: number;
      sid: string;
      whepUrl?: string;
      playbackUrl?: string;
      ownerWhipUrl?: string;
      ownerPlaybackUrl?: string;
    } | null;
  } | null;
  active: { callId: string; userId: string; userName: string; minutes: number; expiresAt?: number } | null;
  pendingCount: number;
  /** 主播忙碌状态：对所有人公开（只有剩余时间） */
  busy: PvBusy | null;
}

/** 发起者取流（/pv/publish）：pending 阶段只有自己这路的推流地址；接通后另有播放凭据 + 看主播那路流的地址 */
export interface PvPublishInfo {
  callId: string;
  roomId: string;
  minutes: number;
  status: string;
  whipUrl: string;
  playbackUrl: string;
  sid?: string;
  peerWhepUrl?: string;
  peerPlaybackUrl?: string;
}

/** 主播取流（/pv/active-stream、/pv/owner-publish）：看发起者那路流 + 自己这路流的推流地址 + 播放凭据 */
export interface PvOwnerStream {
  callId: string;
  sid: string;
  whepUrl?: string;
  playbackUrl: string;
  ownerWhipUrl: string;
  ownerPlaybackUrl: string;
}

export const pvApi = {
  config: () => api.get<{ pvEnabled: boolean; packages: { minutes: number; coins: number }[] }>("/pv/config"),
  list: (roomId: string) => api.get<PvCallView>(`/pv/list?roomId=${encodeURIComponent(roomId)}`),
  /** 发起（扣费，pending）：返回自己这路的推流地址（已带推流令牌） */
  apply: (roomId: string, packageIndex: number, userName?: string) =>
    api.post<{ message: { callId: string; status: string }; whipUrl: string; playbackUrl: string }>("/pv/apply", {
      roomId,
      packageIndex,
      userName,
    }),
  approve: (callId: string) => api.post("/pv/approve", { callId }),
  reject: (callId: string) => api.post("/pv/reject", { callId }),
  end: (callId: string) => api.post("/pv/end", { callId }),
  /** 发起者：自己进行中的通话 + 流地址（whipUrl 自己推；接通后 peer* 看主播） */
  publish: () => api.get<PvPublishInfo>("/pv/publish"),
  /** 主播：当前通话的流地址（whepUrl 看发起者；ownerWhipUrl 自己推） */
  activeStream: (roomId: string) =>
    api.get<PvOwnerStream>(`/pv/active-stream?roomId=${encodeURIComponent(roomId)}`),
  /** = activeStream（旧路径，服务端保留兼容） */
  ownerPublish: (roomId: string) =>
    api.get<PvOwnerStream>(`/pv/owner-publish?roomId=${encodeURIComponent(roomId)}`),
};

/* ---------------- 影视点播（TVBox-lite 直连版；会员专享） ---------------- */

/** 影视卡片（后端契约：列表绝不返回 url，地址只在 /vod/:id/play 按需下发） */
export interface VodCard {
  id: string;
  name: string;
  cover?: string | null;
  category: string;
  sort?: number;
  playCount?: number;
  /** 所属标签 id 列表：仅 /vod/list?tag= 查询时下发（全量列表不带，省流量）；名称用 tagsApi.list() 映射 */
  tagIds?: string[];
}

export const vodApi = {
  /**
   * 影视列表（需登录；卡片无地址字段）。
   * 传 tagId = 只取该标签下的影视（卡片附带 tagIds）；不传 = 全量。对齐 Web 端 Vod 页的标签筛选
   */
  list: (tagId?: string) =>
    api.get<VodCard[]>(tagId ? `/vod/list?tag=${encodeURIComponent(tagId)}` : "/vod/list", true),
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
  /**
   * 播放凭据（随心跳续期/轮换）。流地址现在要带 ?tok=<凭据> 才能播，
   * 凭据与心跳绑定：不心跳 → 90 秒后流被拒；服务端换了新凭据 → 要用它重新拉流。
   */
  playSid?: string;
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
  playSid?: string;
  reason?: WatchDenyReason;
}>;

/**
 * 观看心跳（每 10 秒一次）。
 * 402（试看过期/余额不足）不抛错：返回结构化结果，由 UI 决定是否弹付费墙并暂停心跳。
 * 带上当前播放凭据 sid（密码房只给「验过密码进来的那个会话」续期），返回里可能带轮换后的新凭据。
 */
export async function watchHeartbeat(roomId: string, sid?: string | null): Promise<WatchHeartbeatResult> {
  const token = await loadToken();
  const headers: Record<string, string> = {
    Accept: "application/json",
    "Content-Type": "application/json",
  };
  if (token) headers.Authorization = `Bearer ${token}`;

  if (!serverConfigured()) throw new ApiError(NO_SERVER_MESSAGE, -2);
  const res = await fetchWithTimeout(`${apiBase()}/watch/heartbeat`, {
    method: "POST",
    headers,
    body: JSON.stringify({ roomId, sid: sid || undefined }),
  });

  // 登录态失效：与 request() 一致，清令牌 + 回登录页（改密 / 封禁 / 令牌过期）
  if (res.status === 401) {
    await handleUnauthorized();
    throw new ApiError("登录已失效，请重新登录", 401);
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
    playSid: typeof d.playSid === "string" ? d.playSid : undefined,
  };
}

/* ---------------- 瓜友圈 ---------------- */

export interface MomentAuthor {
  id: string;
  name: string;
  avatarUrl?: string;
}

export interface MomentPost {
  id: string;
  title: string;
  content: string;
  images: string[];
  status: "pending" | "approved" | "rejected" | string;
  rejectReason?: string;
  createdAt: number;
  author: MomentAuthor;
  likeCount: number;
  commentCount: number;
  liked: boolean;
}

export interface MomentComment {
  id: string;
  postId: string;
  content: string;
  status: string;
  pending?: boolean;
  rejectReason?: string;
  createdAt: number;
  author: MomentAuthor;
}

export interface MomentPage {
  items: MomentPost[];
  page: number;
  hasMore: boolean;
  total?: number;
}

export const momentsApi = {
  feed: (page = 1, pageSize = 20) =>
    api.get<MomentPage>(`/moments/feed?page=${page}&pageSize=${pageSize}`),
  mine: (page = 1, pageSize = 20) =>
    api.get<MomentPage>(`/moments/mine?page=${page}&pageSize=${pageSize}`),
  uploadImage: (uri: string, name: string, type: string) => {
    const form = new FormData();
    form.append("file", { uri, name, type } as unknown as Blob);
    return api.postForm<{ url: string }>("/moments/images", form);
  },
  createPost: (input: { title: string; content: string; images: string[] }) =>
    api.post<MomentPost>("/moments/posts", input),
  deletePost: (id: string) => api.del<{ ok: true }>(`/moments/posts/${encodeURIComponent(id)}`),
  toggleLike: (id: string) =>
    api.post<{ liked: boolean; likes: number }>(`/moments/posts/${encodeURIComponent(id)}/like`, {}),
  reportPost: (id: string, reason: string) =>
    api.post<{ id: string }>(`/moments/posts/${encodeURIComponent(id)}/report`, { reason }),
  comments: (postId: string) =>
    api.get<{ items: MomentComment[] }>(`/moments/posts/${encodeURIComponent(postId)}/comments`),
  addComment: (postId: string, content: string) =>
    api.post<MomentComment>(`/moments/posts/${encodeURIComponent(postId)}/comments`, { content }),
  deleteComment: (id: string) => api.del<{ ok: true }>(`/moments/comments/${encodeURIComponent(id)}`),
  reportComment: (id: string, reason: string) =>
    api.post<{ id: string }>(`/moments/comments/${encodeURIComponent(id)}/report`, { reason }),
};
