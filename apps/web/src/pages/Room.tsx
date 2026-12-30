import { useCallback, useEffect, useRef, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import type { DanmakuMessage, GiftDefinition, GiftMessage, RoomEntryMessage } from "@starlive/shared";
import type { EntryDanmaku } from "../components/EntryMessage";
import CallOverlay from "../components/CallOverlay";
import ChatPanel from "../components/ChatPanel";
import DanmakuLayer from "../components/DanmakuLayer";
import GiftEffectLayer, { giftFxDuration, giftTier, type GiftFx } from "../components/GiftEffectLayer";
import GiftPanel from "../components/GiftPanel";
import LiveEvents from "../components/LiveEvents";
import LotteryPanel, { type LotteryInfo, type LotteryStatus } from "../components/LotteryPanel";
import MicPanel, { type MicInfo } from "../components/MicPanel";
import MicTile from "../components/MicTile";
import Modal from "../components/Modal";
import Paywall, { type PaywallReason } from "../components/Paywall";
import Player from "../components/Player";
import Publisher from "../components/Publisher";
import RankPanel, { type RewardRecord } from "../components/RankPanel";
import RedpacketPanel, { type RedpacketItem } from "../components/RedpacketPanel";
import RoomDock, { type DockItem, type DockPanel } from "../components/RoomDock";
import RoomModPanel from "../components/RoomModPanel";
import VipDialog, { type VipStatus } from "../components/VipDialog";
import { useAuth } from "../context/AuthContext";
import { API_BASE, ApiError, get, post, serverNow } from "../lib/api";
import { giftEmoji } from "../lib/gift-emoji";
import type { VipPackageView } from "../lib/vip-packages";
import { getGuestId } from "../lib/guest";
import { getSocket } from "../lib/socket";
import { platformStreamUrl, normalizeStreamHost, whepUrlFor, withPlayToken } from "../lib/play-token";
import { mmss, secondsUntil, type PvBusy } from "../lib/pv-types";
import { usePrivateCall, type CallDeviceOptions } from "../lib/use-private-call";

const REPORT_REASONS = ["违法违规", "色情低俗", "辱骂骚扰", "垃圾广告", "血腥暴力", "其他"];

interface RoomData {
  id: string;
  title: string;
  announcement?: string;
  ownerId: string;
  isPublic: boolean;
  status: string;
  playbackUrl?: string;
  whepUrl?: string;
  /** 房主 / 管理员可见：带推流令牌的 WHIP 推流地址 */
  whipUrl?: string;
  streamKey?: string;
  /** 房主 / 管理员可见：RTMP 推流串（OBS「串流密钥」填这个，形如 <streamKey>?tok=<令牌>） */
  rtmpStreamKey?: string;
  /** 播放凭据：拉流地址带 ?tok=<playSid> 才能看；观看心跳每次续期 */
  playSid?: string;
  /** 进房时就被拒（游客试看已用完 / 游客进付费房 / 拿不到游客身份）：没有播放凭据，前端直接弹付费墙 */
  watchDenied?: PaywallReason;
  /** 主播是否正在私密通话中（公开状态：只有剩余时间） */
  hostBusy?: PvBusy | null;
  provider?: string;
  viewerCount: number;
  registeredCount: number;
  guestCount: number;
  /** 付费房（可选字段，后端契约渐进上线，不存在时不渲染角标） */
  isPaid?: boolean;
  pricePerMinCoins?: number;
  /** 内容源观看房：仅观看（隐藏弹幕输入/礼物/连麦入口） */
  roomType?: "normal" | "redirect";
  /** 服务端判定：我在这个房间里能不能管观众（房主 / 房管 / 有内容治理权限的管理员 / 持有「房管」权限点的账号） */
  canModerate?: boolean;
}

/** /system/config 的 VIP 相关可选字段（camelCase） */
interface VipConfig {
  vipEnabled?: boolean;
  vipPriceCoins?: number;
  vipDurationHours?: number;
  /** 会员档位（后台配置的价格），价格展示以它为准 */
  vipPackages?: VipPackageView[];
  freeTrialSeconds?: number;
  /** 后台自定义的货币名称 */
  currencyName?: string;
}

export default function Room() {
  const { roomId = "" } = useParams();
  const { user } = useAuth();
  const [room, setRoom] = useState<RoomData | null>(null);
  const [password, setPassword] = useState("");
  const [needPassword, setNeedPassword] = useState(false);
  const [error, setError] = useState("");
  const [copied, setCopied] = useState(false);
  const [messages, setMessages] = useState<DanmakuMessage[]>([]);
  const [gifts, setGifts] = useState<GiftDefinition[]>([]);
  const [mic, setMic] = useState<MicInfo | null>(null);
  const [micBusy, setMicBusy] = useState(false);
  const [freeMicLeft, setFreeMicLeft] = useState(0);

  /* 付费连麦：麦位信息（申请/审批后都会重拉） */
  const loadMic = useCallback(() => {
    get<MicInfo>(`/mic/list?roomId=${roomId}`)
      .then(setMic)
      .catch(() => undefined);
  }, [roomId]);
  const [redpackets, setRedpackets] = useState<RedpacketItem[]>([]);
  const [lottery, setLottery] = useState<LotteryInfo | null>(null);
  const [lotteryStatus, setLotteryStatus] = useState<LotteryStatus | null>(null);
  const [viewers, setViewers] = useState(0);
  const [giftFx, setGiftFx] = useState<GiftFx[]>([]);
  const [rewards, setRewards] = useState<RewardRecord[]>([]);
  const [shared, setShared] = useState(false);
  const [follow, setFollow] = useState<{ followers: number; following: boolean } | null>(null);
  const [socialEnabled, setSocialEnabled] = useState(false);
  const [onlineUsers, setOnlineUsers] = useState<
    { id: string; name: string; avatarUrl?: string }[]
  >([]);
  const [reportOpen, setReportOpen] = useState(false);
  const [reportReason, setReportReason] = useState(REPORT_REASONS[0]);
  const [reportDetail, setReportDetail] = useState("");
  const [reportState, setReportState] = useState<"idle" | "sending" | "done">("idle");
  const [modPanelOpen, setModPanelOpen] = useState(false);
  const [moderatorIds, setModeratorIds] = useState<string[]>([]);
  const [muteTarget, setMuteTarget] = useState<DanmakuMessage | null>(null);
  const [mutedUntil, setMutedUntil] = useState(0);
  const [modBusy, setModBusy] = useState(false);
  /** 我被踢出 / 拉黑：服务端已经断流，这里换成提示页并送回广场 */
  const [kickedOut, setKickedOut] = useState<string | null>(null);
  const [resetting, setResetting] = useState(false);
  const [resetMsg, setResetMsg] = useState("");
  const [danmakuOn, setDanmakuOn] = useState(true);
  const [showKey, setShowKey] = useState(false);
  /* 播放凭据：进房时服务端签发（room.playSid），观看心跳每次续期；
     心跳返回了不同的凭据（旧会话失效后新签的）时以心跳的为准 */
  const [heartSid, setHeartSid] = useState<string | undefined>();
  const playSid = heartSid ?? room?.playSid;
  const playSidRef = useRef<string | undefined>();
  playSidRef.current = playSid;
  useEffect(() => {
    // 换房间：丢弃上一间房的凭据
    setHeartSid(undefined);
  }, [roomId]);
  const messagesRef = useRef<DanmakuMessage[]>([]);
  /* tier3 进场横幅：顶部滑入 3s 后自动消失（timer ref 防连发横幅互相覆盖残留） */
  const [banner, setBanner] = useState<RoomEntryMessage | null>(null);
  const bannerTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const showBanner = useCallback((m: RoomEntryMessage) => {
    setBanner(m);
    if (bannerTimerRef.current) clearTimeout(bannerTimerRef.current);
    bannerTimerRef.current = setTimeout(() => setBanner(null), 3000);
  }, []);
  useEffect(() => () => {
    if (bannerTimerRef.current) clearTimeout(bannerTimerRef.current);
  }, []);

  /* —— 观看付费：试看倒计时 / 付费墙 / VIP 弹层 —— */
  const [vipCfg, setVipCfg] = useState<VipConfig | null>(null);
  const [vipStatus, setVipStatus] = useState<VipStatus | null>(null);
  const [paywall, setPaywall] = useState<PaywallReason | null>(null);
  const [trialLeft, setTrialLeft] = useState<number | null>(null);
  const [vipOpen, setVipOpen] = useState(false);
  // 402 trial_expired 后必须停止心跳，直到购买 VIP 成功（试看额度由服务端全站累计，重进 / 换房间都不重置）
  const heartbeatPausedRef = useRef(false);
  const loadVipStatus = useCallback(() => {
    get<VipStatus>("/vip/status")
      .then((s) => {
        setVipStatus(s ?? null);
        if (s?.active) heartbeatPausedRef.current = false;
      })
      .catch(() => undefined);
  }, []);

  const isOwner = user?.id === room?.ownerId;
  /**
   * 付费墙（盖在播放器上）：三种原因的文案在 Paywall 里；
   * 未登录时主按钮是「登录 / 注册」（游客没有钱包、也开不了会员），登录后回到本房间。
   */
  const navigate = useNavigate();
  const paywallEl = (reason: PaywallReason) => (
    <Paywall
      reason={reason}
      guest={!user}
      onLogin={() => navigate(`/login?redirect=${encodeURIComponent(`/room/${roomId}`)}`)}
      vipPriceCoins={vipStatus?.priceCoins ?? vipCfg?.vipPriceCoins}
      vipDurationHours={vipStatus?.durationHours ?? vipCfg?.vipDurationHours ?? 24}
      vipPackages={vipStatus?.packages ?? vipCfg?.vipPackages}
      pricePerMinCoins={room?.pricePerMinCoins}
      onBuyVip={() => setVipOpen(true)}
    />
  );
  const canModerate =
    room?.canModerate === true || isOwner || (!!user && moderatorIds.includes(user.id));
  /** 内容源观看房：仅观看，隐藏连麦 / 私密通话入口（礼物、红包、抽奖照常） */
  const viewOnly = room?.roomType === "redirect";

  /* —— 私密通话：独立的全屏通话层 ——
     通话进行中时全屏显示；「缩小」后回到直播间，播放器上留一条可点回来的小条 */
  const call = usePrivateCall(roomId, user, room?.hostBusy);
  const [callUi, setCallUi] = useState<"full" | "mini">("full");
  const [callDevices, setCallDevices] = useState<CallDeviceOptions>({ mic: true, camera: true });
  const [callPkg, setCallPkg] = useState(0);
  useEffect(() => {
    // 新接通的通话：自动进入全屏；通话结束：状态复位
    setCallUi("full");
  }, [call.inCall]);
  /** 发起方看到的「对方」就是主播；主播看到的是发起者 */
  const callPeer = call.myActive
    ? {
        name: room?.title ?? "主播",
        minutes: call.myActive.minutes,
        expiresAt: call.myActive.expiresAt,
        myWhipUrl: normalizeStreamHost(call.myActive.whipUrl) ?? "",
        peerWhepUrl: call.myActive.peerWhepUrl,
        peerPlaybackUrl: call.myActive.peerPlaybackUrl,
        devices: callDevices,
        hangup: () => void call.act("end", { callId: call.myActive!.callId }),
      }
    : call.ownerActive
      ? {
          name: call.ownerActive.userName,
          minutes: call.ownerActive.minutes,
          expiresAt: call.ownerActive.expiresAt,
          myWhipUrl: normalizeStreamHost(call.ownerActive.ownerWhipUrl) ?? "",
          peerWhepUrl: call.ownerActive.whepUrl,
          peerPlaybackUrl: call.ownerActive.playbackUrl,
          devices: { mic: true, camera: true },
          hangup: () => void call.act("end", { callId: call.ownerActive!.id }),
        }
      : null;
  // 每秒走一次：主播「还要等多久」与通话剩余时间都按到期时间实时算
  const [tick, setTick] = useState(serverNow);
  useEffect(() => {
    if (!call.busy && !call.inCall) return;
    const t = setInterval(() => setTick(serverNow()), 1000);
    return () => clearInterval(t);
  }, [!!call.busy, call.inCall]);
  // 按套餐时长封顶：本地时钟与服务器有几秒偏差时，别显示成「还要等 20:15」
  const hostBusyLeft =
    call.busy && !call.inCall
      ? Math.min(secondsUntil(call.busy.expiresAt, tick), (call.busy.minutes ?? Infinity) * 60)
      : null;
  const myCallLeft = callPeer ? secondsUntil(callPeer.expiresAt, tick) : 0;
  // 推流地址：Mux 房间用官方 RTMPS 入口；自建按当前访问域名（MediaMTX :1935）
  const rtmpUrl =
    room?.provider === "mux"
      ? "rtmps://global-live.mux.com:443/app"
      : `rtmp://${window.location.hostname}:1935`;

  const appendMessage = useCallback((m: DanmakuMessage) => {
    messagesRef.current = [...messagesRef.current.slice(-200), m];
    setMessages(messagesRef.current);
  }, []);

  // 导入频道：服务端在 /room/get 里就把转推拉起来、直接给服务器自己的播放地址，
  // 前端不用再调 play-redirect（那个接口只留给旧版客户端）。

  const loadRoom = useCallback(
    async (pwd?: string) => {
      try {
        const q = pwd ? `?roomId=${roomId}&password=${encodeURIComponent(pwd)}` : `?roomId=${roomId}`;
        const r = await get<RoomData>(`/room/get${q}`);
        setRoom(r);
        setViewers(r.viewerCount ?? 0);
        setNeedPassword(false);
        // 进房时服务端就拒绝了（游客试看已用完 / 游客进付费房）：直接弹付费墙，
        // 而不是让播放器对着 403 黑屏、还要等本地 180 秒计时走完
        if (r.watchDenied) {
          heartbeatPausedRef.current = true;
          setPaywall(r.watchDenied);
        }
        if (pwd) {
          sessionStorage.setItem(`room_pwd_${roomId}`, pwd);
          // 私密房间：REST 校验通过后携带密码重新加入 WS 房间
          getSocket().emit("join_room", { roomId, password: pwd });
        }
      } catch (e) {
        const err = e as ApiError;
        if (err.code === 3001) {
          setNeedPassword(true);
        } else if (err.code === 1005 || err.code === 1006) {
          // 被踢出（时限内）/ 被拉黑：进不来，换成提示页
          setKickedOut(err.message || "你已被请出这个直播间");
        } else {
          setError((e as Error).message);
        }
      }
    },
    [roomId],
  );

  const loadGifts = useCallback(() => {
    get<GiftDefinition[]>("/gift/list").then(setGifts).catch(() => undefined);
    get<MicInfo>(`/mic/list?roomId=${roomId}`).then(setMic).catch(() => undefined);
  }, []);

  // 充值等级免费连麦余额（未登录/未达标时静默 0，不影响申请流程）
  useEffect(() => {
    if (!user) {
      setFreeMicLeft(0);
      return;
    }
    get<{ freeMicLeft: number; active: boolean }>("/level/me")
      .then((r) => setFreeMicLeft(r.active ? r.freeMicLeft : 0))
      .catch(() => setFreeMicLeft(0));
  }, [user, mic?.myApplication?.id]);

  const loadRedpackets = useCallback(() => {
    get<RedpacketItem[]>(`/redpacket/list?roomId=${roomId}`).then(setRedpackets).catch(() => undefined);
  }, [roomId]);

  const loadLottery = useCallback(() => {
    get<LotteryInfo | null>(`/lottery/get?roomId=${roomId}`).then(setLottery).catch(() => undefined);
  }, [roomId]);

  const loadLotteryStatus = useCallback(() => {
    if (!user?.isSuperAdmin)
      get<LotteryStatus | null>(`/lottery/status?roomId=${roomId}`).then(setLotteryStatus).catch(() => undefined);
  }, [roomId, user?.isSuperAdmin]);

  const loadRewards = useCallback(() => {
    get<RewardRecord[]>(`/gift/room-rewards?roomId=${roomId}`).then(setRewards).catch(() => undefined);
  }, [roomId]);

  // VIP 配置/状态（契约未就绪时静默降级，不影响正常观看）
  useEffect(() => {
    get<VipConfig>("/system/config")
      .then((c) => setVipCfg(c ?? null))
      .catch(() => undefined);
    loadVipStatus();
  }, [loadVipStatus]);

  /**
   * /watch/heartbeat（每10秒）：402 trial_expired / insufficient_balance → 付费墙 + 停心跳。
   * 鉴权走 cookie（credentials:include），402 时 api() 会丢弃 data.reason，用原生 fetch。
   * 谁都要发——游客、房主也不例外：播放凭据（进房时签发）只活 90 秒，靠心跳续期。
   * 房主此前被跳过，结果在自己的直播间停留超过 90 秒后画面就黑了；
   * 服务端对房主免票，心跳只是替他续期，不会计费也不会记试看。
   */
  const sendWatchHeartbeat = useCallback(
    async () => {
      if (heartbeatPausedRef.current) return;
      try {
        // 带上当前凭据：服务端据此续期（同一 sid 原样返回），而不是每次新签
        const res = await fetch(`${API_BASE}/api/watch/heartbeat`, {
          method: "POST",
          credentials: "include",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ roomId, sid: playSidRef.current }),
        });
        if (res.status === 402) {
          // 试看计时持久化在 watch_trials 表：trial_expired 粘性，购买 VIP 是唯一恢复方式
          let reason: PaywallReason = "trial_expired";
          try {
            const b = (await res.json()) as { data?: { reason?: PaywallReason } };
            if (b?.data?.reason === "insufficient_balance") reason = "insufficient_balance";
          } catch {
            /* body 非 JSON 时按默认 reason 处理 */
          }
          heartbeatPausedRef.current = true;
          setPaywall(reason);
          return;
        }
        if (res.status === 403) {
          // 被踢出 / 拉黑：服务端拒绝续期（WS 事件没收到时的兜底，播放凭据随之失效）
          try {
            const b = (await res.json()) as { code?: number; message?: string };
            if (b?.code === 1005 || b?.code === 1006) setKickedOut(b.message || "你已被请出这个直播间");
          } catch {
            /* body 非 JSON 时忽略 */
          }
          return;
        }
        if (!res.ok) return;
        const body = (await res.json()) as {
          code?: number;
          data?: { mode?: string; remainingSeconds?: number; watchedSeconds?: number; playSid?: string };
        };
        const d = body?.data;
        if (!d || body.code !== 0) return;
        // 服务端给了新的播放凭据（旧会话已失效）：换上，播放地址随之更新
        if (typeof d.playSid === "string" && d.playSid !== playSidRef.current) {
          setHeartSid(d.playSid);
        }
        if (d.mode === "owner" || d.mode === "vip") {
          setTrialLeft(null);
          heartbeatPausedRef.current = false;
          return;
        }
        // mode=trial：倒计时以服务端为准（试看额度全站累计，服务端算的才是真实剩余）；
        // 没给 remainingSeconds 时再按「总额度 − 已看秒数」推算
        const total = vipCfg?.freeTrialSeconds;
        if (typeof d.remainingSeconds === "number") {
          setTrialLeft(d.remainingSeconds);
        } else if (typeof d.watchedSeconds === "number" && typeof total === "number") {
          setTrialLeft(Math.max(0, total - d.watchedSeconds));
        }
        heartbeatPausedRef.current = false;
      } catch {
        /* 网络抖动：下次心跳自愈，不打断观看 */
      }
    },
    [roomId, user?.id, room?.ownerId, vipCfg?.freeTrialSeconds],
  );

  const loadModerators = useCallback(() => {
    get<{ id: string }[]>(`/room-moderators-list?roomId=${roomId}`)
      .then((mods) => setModeratorIds(mods.map((m) => m.id)))
      .catch(() => undefined);
  }, [roomId]);

  // 用户社交开关（默认关）：关了不显示关注、主播主页入口、在线观众头像
  useEffect(() => {
    get<{ userSocialEnabled?: boolean }>("/system/features")
      .then((f) => setSocialEnabled(!!f.userSocialEnabled))
      .catch(() => undefined);
  }, []);

  // 关注状态（依赖房主 ID 和社交开关，房间加载后触发）
  useEffect(() => {
    if (!room?.ownerId || !socialEnabled) {
      setFollow(null);
      return;
    }
    get<{ followers: number; following: boolean }>(
      `/room/follow-status?targetUserId=${room.ownerId}`,
    )
      .then(setFollow)
      .catch(() => undefined);
  }, [room?.ownerId, socialEnabled]);

  const toggleFollow = async () => {
    if (!room) return;
    if (!user) {
      window.location.href = "/login";
      return;
    }
    try {
      const r = await post<{ followers: number; following: boolean }>(
        follow?.following ? "/room/unfollow" : "/room/follow",
        { targetUserId: room.ownerId },
      );
      setFollow(r);
    } catch (e) {
      setError((e as Error).message);
    }
  };

  useEffect(() => {
    const saved = sessionStorage.getItem(`room_pwd_${roomId}`) ?? undefined;
    void loadRoom(saved);
    void loadGifts();
    void loadRedpackets();
    void loadLottery();
    void loadLotteryStatus();
    void loadRewards();
    void loadModerators();

    get<DanmakuMessage[]>(`/danmaku/recent?roomId=${roomId}`)
      .then((msgs) => {
        messagesRef.current = msgs;
        setMessages(msgs);
      })
      .catch(() => undefined);

    const socket = getSocket();
    socket.emit("join_room", { roomId, password: saved });
    // 断线重连后服务端房间成员关系已丢失，必须重新加入
    const onReconnect = () => socket.emit("join_room", { roomId, password: saved });
    socket.on("connect", onReconnect);

    // 所有房间事件按 roomId 过滤：单 socket 因任何原因残留多房间成员时不串台
    const onDanmaku = (m: DanmakuMessage) => {
      if (m.roomId !== roomId) return;
      appendMessage(m);
    };
    const onGift = (g: GiftMessage) => {
      if (g.roomId !== roomId) return;
      const emoji = giftEmoji(g.giftId, g.giftIcon);
      // 写入聊天区
      appendMessage({
        id: g.id,
        roomId: g.roomId,
        name: g.fromName,
        content: `送出 ${emoji} ${g.giftName} ×${g.count}`,
        color: "#ffd60a",
        ts: g.ts,
      } as DanmakuMessage);
      // 播放特效：按总价值分级（漂浮 / 跑车横穿 / 火箭升空 / 全屏庆典）
      const tier = giftTier(g.price * g.count);
      const fx: GiftFx = {
        id: `${g.id}_${g.ts}`,
        emoji,
        fromName: g.fromName,
        giftName: g.giftName,
        count: g.count,
        tier,
      };
      setGiftFx((list) => [...list.slice(-4), fx]);
      setTimeout(() => {
        setGiftFx((list) => list.filter((x) => x.id !== fx.id));
      }, giftFxDuration(tier));
      // 刷新贡献榜
      loadRewards();
    };
    const loadViewers = () =>
      get<{ users: { id: string; name: string; avatarUrl?: string }[] }>(
        `/room/viewers?roomId=${roomId}`,
      )
        .then((r) => setOnlineUsers(r.users))
        .catch(() => undefined);
    loadViewers();
    // presence 事件随每个观众心跳触发（N 人 = N 次/10s），在线列表拉取节流到 5s 一次；
    // 人数本身直接用事件携带的值，无额外请求
    let lastViewersLoad = Date.now();
    const onPresence = (p: { roomId?: string; viewerCount: number }) => {
      if (p.roomId && p.roomId !== roomId) return;
      setViewers(p.viewerCount);
      if (Date.now() - lastViewersLoad > 5000) {
        lastViewersLoad = Date.now();
        loadViewers();
      }
    };
    const onRoomStatus = (p: { roomId?: string; status: string }) => {
      if (p.roomId && p.roomId !== roomId) return;
      setRoom((r) => (r ? { ...r, status: p.status } : r));
    };
    const onRedpacketCreated = (p: { roomId?: string }) => {
      if (p?.roomId && p.roomId !== roomId) return;
      loadRedpackets();
    };
    const onRedpacketClaimed = (p: { roomId?: string }) => {
      if (p?.roomId && p.roomId !== roomId) return;
      loadRedpackets();
    };
    const onLotteryEvent = (p: { roomId?: string }) => {
      if (p?.roomId && p.roomId !== roomId) return;
      loadLottery();
      loadLotteryStatus();
    };
    // 开奖后服务端会清掉“当前抽奖”，重新拉取会变 null——直接用事件快照展示中奖结果
    const onLotteryDrawn = (p: {
      id: string;
      roomId?: string;
      winnerNames?: string[];
      winners?: string[];
      participants?: number;
    }) => {
      if (p.roomId && p.roomId !== roomId) return;
      setLottery((prev) =>
        prev && prev.id === p.id
          ? {
              ...prev,
              drawn: true,
              winners: p.winnerNames ?? p.winners ?? [],
              participants: p.participants ?? prev.participants,
            }
          : prev,
      );
    };
    // 被禁言反馈：命中当前身份时禁用聊天输入并倒计时（刷屏自动禁言会带原因）
    const onMute = (p: { userId?: string; guestId?: string; durationSec?: number; reason?: string }) => {
      const me = user?.id;
      const guest = getGuestId();
      if ((p.userId && p.userId === me) || (p.guestId && p.guestId === guest)) {
        setMutedUntil(p.durationSec && p.durationSec > 0 ? Date.now() + p.durationSec * 1000 : Infinity);
        if (p.reason) {
          setError(`🔇 ${p.reason}，已被禁言`);
          setTimeout(() => setError(""), 6000);
        }
      }
    };
    // 被踢出 / 拉黑：服务端已经断流、不再让进，这里直接退出房间
    const onKick = (p: { userId?: string; guestId?: string; permanent?: boolean }) => {
      const me = user?.id;
      const guest = getGuestId();
      if ((p.userId && p.userId === me) || (p.guestId && p.guestId === guest)) {
        socket.emit("leave_room", { roomId });
        setKickedOut(p.permanent ? "你已被房主拉黑，无法再进入这个直播间" : "你已被踢出直播间，10 分钟后才能再进");
      }
    };
    // 重新加入房间被拒（还在被踢的时限内 / 已被拉黑）：换成提示页
    const onJoinDenied = (d: { roomId?: string; reason?: string }) => {
      if (d?.roomId !== roomId) return;
      if (d.reason === "kicked") setKickedOut("你已被踢出直播间，10 分钟后才能再进");
      else if (d.reason === "blacklisted") setKickedOut("你已被房主拉黑，无法再进入这个直播间");
    };

    socket.on("danmaku", onDanmaku);
    socket.on("gift", onGift);
    // 进场事件：合入弹幕流按 effectTier 渲染（无 effectTier 字段降级 tier0 灰字）
    const onEntry = (m: RoomEntryMessage) => {
      if (m.roomId !== roomId) return;
      const item: EntryDanmaku = {
        id: `entry_${m.userId ?? m.guestId ?? m.name}_${m.ts}`,
        roomId: m.roomId,
        userId: m.userId,
        guestId: m.guestId,
        name: m.name,
        avatar: m.avatar,
        content: "",
        ts: m.ts,
        entry: true,
        effectTier: m.effectTier ?? 0,
        level: m.level,
        levelBadge: m.levelBadge,
      };
      appendMessage(item);
      if ((m.effectTier ?? 0) >= 3) showBanner(m);
    };
    socket.on("room.entry", onEntry);
    const onMicUpdated = (m: { roomId?: string }) => {
      if (m?.roomId === roomId) loadMic();
    };
    socket.on("mic.updated", onMicUpdated);
    socket.on("presence", onPresence);
    socket.on("room.status", onRoomStatus);
    socket.on("redpacket.created", onRedpacketCreated);
    socket.on("redpacket.claimed", onRedpacketClaimed);
    socket.on("lottery.started", onLotteryEvent);
    socket.on("lottery.joined", onLotteryEvent);
    socket.on("lottery.drawn", onLotteryDrawn);
    socket.on("mute", onMute);
    socket.on("room.kick", onKick);
    socket.on("join_denied", onJoinDenied);

    // presence 心跳：观众计数/在线列表依赖，保留原逻辑
    const heartbeat = setInterval(() => {
      post(`/room/${roomId}/heartbeat`, { guestId: getGuestId() }).catch(() => undefined);
    }, 10000);
    void post(`/room/${roomId}/heartbeat`, { guestId: getGuestId() }).catch(() => undefined);

    /* —— 观看心跳（每10秒）：/watch/heartbeat，402 后暂停直到购买 VIP 成功 —— */
    void sendWatchHeartbeat();
    const watchTimer = setInterval(() => void sendWatchHeartbeat(), 10000);

    return () => {
      socket.emit("leave_room", { roomId });
      socket.off("connect", onReconnect);
      socket.off("danmaku", onDanmaku);
      socket.off("gift", onGift);
      socket.off("room.entry", onEntry);
      socket.off("mic.updated", onMicUpdated);
    socket.off("presence", onPresence);
      socket.off("room.status", onRoomStatus);
      socket.off("redpacket.created", onRedpacketCreated);
      socket.off("redpacket.claimed", onRedpacketClaimed);
      socket.off("lottery.started", onLotteryEvent);
      socket.off("lottery.joined", onLotteryEvent);
      socket.off("lottery.drawn", onLotteryDrawn);
      socket.off("mute", onMute);
      socket.off("room.kick", onKick);
      socket.off("join_denied", onJoinDenied);
      clearInterval(heartbeat);
      clearInterval(watchTimer);
    };
  }, [roomId, appendMessage, showBanner, loadRoom, loadGifts, loadRedpackets, loadLottery, loadLotteryStatus, loadModerators, sendWatchHeartbeat, user?.id]);

  const onSendDanmaku = async (content: string) => {
    try {
      await post("/danmaku/send", {
        roomId,
        content,
        guestId: user ? undefined : getGuestId(),
        name: user?.name ?? `游客_${getGuestId().slice(-4)}`,
      });
    } catch (e) {
      setError((e as Error).message);
      setTimeout(() => setError(""), 3000);
    }
  };

  // 以下回调 useCallback 稳定引用：互动面板已 memo 化，
  // 弹幕高频到达触发的 Room 重渲染不再连带重渲染各面板
  const onSendGift = useCallback(
    async (giftId: string, count: number) => {
      try {
        await post("/gift/send", { roomId, giftId, count });
      } catch (e) {
        setError((e as Error).message);
      }
    },
    [roomId],
  );

  const micAction = useCallback(
    async (path: string, body: Record<string, unknown>) => {
      setMicBusy(true);
      try {
        await post(path, body);
        loadMic();
      } catch (e) {
        setError((e as Error).message);
      } finally {
        setMicBusy(false);
      }
    },
    [loadMic],
  );

  /** 抢红包（弹窗用）：成功返回金额，失败抛错由弹窗展示 */
  const claimRedpacket = useCallback(
    async (id: string): Promise<number> => {
      try {
        const r = await post<{ amount: number }>("/redpacket/claim", { redpacketId: id });
        return r.amount;
      } finally {
        loadRedpackets();
      }
    },
    [loadRedpackets],
  );

  const onClaimRedpacket = useCallback(
    async (id: string) => {
      try {
        await claimRedpacket(id);
      } catch (e) {
        setError((e as Error).message);
      }
    },
    [claimRedpacket],
  );

  const onCreateRedpacket = useCallback(
    async (total: number, count: number, mode: string) => {
      try {
        await post("/redpacket/create", { roomId, total, count, mode });
        loadRedpackets();
      } catch (e) {
        setError((e as Error).message);
      }
    },
    [roomId, loadRedpackets],
  );

  /** 参与抽奖（弹窗用）：失败抛错由弹窗处理（如已参与） */
  const joinLottery = useCallback(
    async (id: string): Promise<void> => {
      try {
        await post("/lottery/join", { lotteryId: id });
      } finally {
        loadLottery();
      }
    },
    [loadLottery],
  );

  const onJoinLottery = useCallback(
    async (id: string) => {
      try {
        await joinLottery(id);
      } catch (e) {
        setError((e as Error).message);
      }
    },
    [joinLottery],
  );

  const onDrawLottery = useCallback(async (id: string) => {
    try {
      const r = await post<{ winners: string[]; winnerNames?: string[] }>("/lottery/draw", {
        lotteryId: id,
      });
      // 开奖后“当前抽奖”已被清除，直接用返回值展示结果（观众端走 ws 事件）
      setLottery((prev) =>
        prev && prev.id === id
          ? { ...prev, drawn: true, winners: r.winnerNames ?? r.winners }
          : prev,
      );
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);

  const openReport = () => {
    if (!user) {
      window.location.href = "/login";
      return;
    }
    setReportOpen(true);
  };

  const onSubmitReport = async () => {
    if (!room || reportState === "sending") return;
    setReportState("sending");
    try {
      await post("/report-create", {
        roomId,
        targetUserId: room.ownerId,
        reason: reportDetail.trim() ? `${reportReason}：${reportDetail.trim()}` : reportReason,
      });
      setReportState("done");
      setTimeout(() => {
        setReportOpen(false);
        setReportState("idle");
        setReportDetail("");
        setReportReason(REPORT_REASONS[0]);
      }, 1500);
    } catch (e) {
      setReportState("idle");
      setError((e as Error).message);
      setTimeout(() => setError(""), 3000);
    }
  };

  // 重置推流：迁移到后台当前配置的直播流服务（重新生成推流密钥）
  const onResetStream = async () => {
    if (!room || resetting) return;
    if (
      !confirm(
        "重置后将生成新的推流密钥和播放地址，OBS 需要重新配置。\n确认重置推流？",
      )
    ) {
      return;
    }
    setResetting(true);
    setResetMsg("");
    try {
      await post<{ provider: string; streamKey: string; playbackUrl: string }>(
        "/room/stream-reset",
        { roomId },
      );
      // 重新拉房间详情：推流地址（whipUrl / rtmpStreamKey）要跟着新的 streamKey 走，
      // 只在本地替换 streamKey 会让推流地址仍指向旧路径
      await loadRoom(password);
      setRoom((r) => (r ? { ...r, provider: r.provider, status: "idle" } : r));
      setResetMsg("✅ 已重置推流，请用下方新密钥重新配置 OBS");
    } catch (e) {
      setResetMsg((e as Error).message);
    } finally {
      setResetting(false);
    }
  };

  // 房管操作：从聊天消息发起——禁言（10 分钟 / 1 小时 / 本场 / 永久）、踢出、拉黑
  const moderate = async (
    path: "room-user-mute" | "room-user-kick" | "room-user-blacklist",
    body: Record<string, unknown>,
    doneMsg: string,
  ) => {
    if (!muteTarget || modBusy) return;
    setModBusy(true);
    try {
      await post(`/${path}`, { roomId, userId: muteTarget.userId, guestId: muteTarget.guestId, ...body });
      setMuteTarget(null);
      setError(`✅ ${doneMsg}`);
      setTimeout(() => setError(""), 3000);
    } catch (e) {
      setError((e as Error).message);
      setTimeout(() => setError(""), 4000);
    } finally {
      setModBusy(false);
    }
  };
  /** 禁言时长（秒）：10 分钟 / 1 小时 / 本场（-1，下播自动解除）/ 永久（0） */
  const MUTE_CHOICES: Array<[label: string, sec: number]> = [
    ["10 分钟", 600],
    ["1 小时", 3600],
    ["本场", -1],
    ["永久", 0],
  ];

  const onCreateLottery = useCallback(
    async (title: string, winnerCount: number, durationSec: number) => {
      try {
        await post("/lottery/create", { roomId, title, winnerCount, durationSec, prize: "mic" });
        loadLottery();
        loadLotteryStatus();
      } catch (e) {
        setError((e as Error).message);
      }
    },
    [roomId, loadLottery, loadLotteryStatus],
  );

  /* —— 功能栏：播放器下方一排入口，同一时间只开一个面板 —— */
  const [dockPanel, setDockPanel] = useState<DockPanel | null>(null);
  const [streamInfoOpen, setStreamInfoOpen] = useState(false);
  const closeDock = useCallback(() => setDockPanel(null), []);
  const toggleDock = useCallback((key: DockPanel) => {
    // 推流信息内容较长，走独立弹窗
    if (key === "stream") {
      setDockPanel(null);
      setStreamInfoOpen(true);
      return;
    }
    setDockPanel((cur) => (cur === key ? null : key));
  }, []);

  // 被踢出 / 拉黑：播放凭据已被服务端吊销，留在这一页也看不了，换成提示页
  if (kickedOut) {
    return (
      <div className="container">
        <div className="auth-wrap" style={{ maxWidth: 380 }}>
          <div className="auth-head">
            <span className="auth-mark">🚪</span>
            <h2>无法观看</h2>
            <p>{kickedOut}</p>
          </div>
          <button className="btn btn-primary" style={{ width: "100%" }} onClick={() => navigate("/live-list", { replace: true })}>
            返回直播广场
          </button>
        </div>
      </div>
    );
  }

  if (needPassword) {
    return (
      <div className="container">
        <div className="auth-wrap" style={{ maxWidth: 380 }}>
          <div className="auth-head">
            <span className="auth-mark">🔒</span>
            <h2>私密直播间</h2>
            <p>主播设置了房间密码，输入后即可进入</p>
          </div>
          <div className="card">
            {error && <div className="alert alert-error">{error}</div>}
            <div className="field">
              <label>房间密码</label>
              <input
                className="input"
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && loadRoom(password)}
                placeholder="请输入房间密码…"
                autoFocus
              />
            </div>
            <button
              className="btn btn-primary"
              style={{ width: "100%" }}
              onClick={() => loadRoom(password)}
            >
              进入直播间
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (!room) {
    if (error) {
      return (
        <div className="empty container" style={{ padding: "100px 0" }}>
          <div style={{ fontSize: 44, marginBottom: 12 }}>📡</div>
          <p style={{ margin: "0 0 18px" }}>{error}</p>
          <Link className="btn" to="/live-list">
            返回直播广场
          </Link>
        </div>
      );
    }
    return (
      <div className="container container-wide" aria-hidden>
        <span className="skeleton skeleton-line" style={{ width: 240, height: 24, marginBottom: 16 }} />
        <div className="room-grid">
          <span className="skeleton" style={{ aspectRatio: "16 / 9", width: "100%", borderRadius: "var(--radius)" }} />
          <span className="skeleton" style={{ height: 420, borderRadius: "var(--radius)" }} />
        </div>
      </div>
    );
  }

  /* —— 功能栏：播放器下方一排入口，同一时间只开一个面板 —— */
  const claimableRedpackets = redpackets.filter((r) => !r.expired && !r.empty).length;
  const dockItems: DockItem[] = [];
  if (!user?.isSuperAdmin && gifts.length > 0) {
    dockItems.push({ key: "gift", icon: "🎁", label: "礼物", title: "礼物" });
  }
  if (!viewOnly && !user?.isSuperAdmin && mic?.enabled) {
    dockItems.push({
      key: "mic",
      icon: "🎙️",
      label: "连麦",
      title: `连麦 · ${mic.priceCoins} SC / 次`,
      badge: mic.isOwner ? (mic.pending?.length ?? 0) : 0,
    });
  }
  if (!viewOnly && user && !user.isSuperAdmin && (call.view?.pvAvailable || call.myPending || call.inCall)) {
    dockItems.push({ key: "call", icon: "📞", label: "私密通话", title: "私密通话", badge: call.inCall ? 0 : call.pending.length });
  }
  if (!user?.isSuperAdmin) {
    dockItems.push({
      key: "interact",
      icon: "🧧",
      label: "互动",
      title: "红包与抽奖",
      badge: claimableRedpackets + (lottery && !lottery.drawn ? 1 : 0),
    });
  }
  dockItems.push({ key: "rank", icon: "💎", label: "贡献榜", title: "贡献榜" });
  if (isOwner && room.streamKey) {
    dockItems.push({ key: "stream", icon: "📡", label: "推流信息", title: "推流信息" });
  }

  /** 通话面板里的「返回通话 / 挂断」 */
  const callResumeRow = callPeer && (
    <div className="call-request">
      <span className="call-request-icon">📞</span>
      <div className="call-request-text">
        <b>正在与 {callPeer.name} 私密通话</b>
        <span className="muted small">剩余 {mmss(myCallLeft)} · 仅你们两人可见</span>
      </div>
      <button type="button" className="btn btn-sm btn-primary" onClick={() => setCallUi("full")}>
        返回通话
      </button>
      <button type="button" className="btn btn-sm btn-danger" disabled={call.acting} onClick={callPeer.hangup}>
        挂断
      </button>
    </div>
  );

  const callPopover = call.view?.isOwner ? (
    <>
      {call.err && <div className="alert alert-error">{call.err}</div>}
      {callResumeRow}
      {call.pending.map((p) => (
        <div key={p.id} className="call-request call-request-in">
          <span className="call-request-icon">📞</span>
          <div className="call-request-text">
            <b>{p.userName} 请求与你私密通话</b>
            <span className="muted small">{p.minutes ? `${p.minutes} 分钟档 · ` : ""}接通后进入全屏通话页</span>
          </div>
          <button
            type="button"
            className="btn btn-sm btn-primary"
            disabled={call.acting}
            onClick={() => void call.act("approve", { callId: p.id })}
          >
            接通
          </button>
          <button
            type="button"
            className="btn btn-sm btn-ghost"
            disabled={call.acting}
            onClick={() => void call.act("reject", { callId: p.id })}
          >
            拒绝
          </button>
        </div>
      ))}
      {call.pending.length === 0 && !call.inCall && <div className="dock-empty">暂无私密通话申请</div>}
    </>
  ) : (
    <>
      {call.err && <div className="alert alert-error">{call.err}</div>}
      {callResumeRow}
      {call.myPending && (
        <div className="call-request">
          <span className="call-request-icon">📞</span>
          <div className="call-request-text">
            <b>等待主播接通…</b>
            <span className="muted small">接通后自动进入通话页；取消全额退款</span>
          </div>
          <button
            type="button"
            className="btn btn-sm btn-ghost"
            disabled={call.acting}
            onClick={() => void call.act("end", { callId: call.myPending!.callId })}
          >
            取消申请
          </button>
        </div>
      )}
      {!call.inCall && !call.myPending && (
        hostBusyLeft != null ? (
          <div className="dock-empty">
            <div className="dock-empty-icon">📵</div>
            <div>主播正在私密通话中</div>
            <div className="muted small">还要等约 {mmss(hostBusyLeft)}，结束后可以发起</div>
          </div>
        ) : (
          <>
            <div className="call-pkgs">
              {(call.view?.packages ?? []).map((p, i) => (
                <button
                  key={i}
                  type="button"
                  className={`call-pkg${callPkg === i ? " active" : ""}`}
                  aria-pressed={callPkg === i}
                  onClick={() => setCallPkg(i)}
                >
                  <b>{p.minutes} 分钟</b>
                  <span>{p.coins} SC</span>
                </button>
              ))}
            </div>
            <div className="call-device-row">
              <label className={`call-switch${callDevices.mic ? " on" : ""}`}>
                <input
                  type="checkbox"
                  checked={callDevices.mic}
                  onChange={(e) => setCallDevices((d) => ({ ...d, mic: e.target.checked }))}
                />
                {callDevices.mic ? "🎤 开麦" : "🔇 不开麦"}
              </label>
              <label className={`call-switch${callDevices.camera ? " on" : ""}`}>
                <input
                  type="checkbox"
                  checked={callDevices.camera}
                  onChange={(e) => setCallDevices((d) => ({ ...d, camera: e.target.checked }))}
                />
                {callDevices.camera ? "📷 开摄像头" : "🚫 不开摄像头"}
              </label>
            </div>
            <button
              type="button"
              className="btn btn-primary"
              style={{ width: "100%" }}
              disabled={call.acting}
              onClick={() => void call.act("apply", { roomId, packageIndex: callPkg })}
            >
              {call.acting ? "发起中…" : "发起私密通话"}
            </button>
            <p className="muted small" style={{ margin: "10px 0 0" }}>
              接通后进入全屏通话页，只有你和主播能看到彼此的画面；通话中随时可以关掉麦克风或摄像头。
            </p>
          </>
        )
      )}
    </>
  );

  /** 播放器上的状态提示：主播通话中 / 有人在麦上等。只在该出现的时候出现 */
  const playerToasts = (
    <>
      {hostBusyLeft != null && (
        <div className="room-toast room-toast-busy">
          <span className="room-toast-icon">📵</span>
          <div className="room-toast-text">
            <b>主播正在私密通话中</b>
            <span>还要等 {mmss(hostBusyLeft)}，结束后可以发起</span>
          </div>
        </div>
      )}
      {callPeer && callUi === "mini" && (
        <div className="room-toast">
          <span className="room-toast-icon">📞</span>
          <div className="room-toast-text">
            <b>私密通话中</b>
            <span>剩余 {mmss(myCallLeft)}</span>
          </div>
          <button type="button" className="btn btn-sm btn-primary" onClick={() => setCallUi("full")}>
            返回通话
          </button>
          <button type="button" className="btn btn-sm btn-danger" disabled={call.acting} onClick={callPeer.hangup}>
            挂断
          </button>
        </div>
      )}
      {call.inCall && callUi === "full" ? null : call.pending.length > 0 && !call.inCall ? (
        // 主播不在通话里时，有人请求通话：直接在播放器上提示，不用去面板里找
        call.pending.map((p) => (
          <div key={p.id} className="room-toast room-toast-in">
            <span className="room-toast-icon">📞</span>
            <div className="room-toast-text">
              <b>{p.userName} 请求与你私密通话</b>
              <span>{p.minutes ? `${p.minutes} 分钟档 · ` : ""}仅你们两人可见</span>
            </div>
            <button
              type="button"
              className="btn btn-sm btn-primary"
              disabled={call.acting}
              onClick={() => void call.act("approve", { callId: p.id })}
            >
              接通
            </button>
            <button
              type="button"
              className="btn btn-sm btn-ghost"
              disabled={call.acting}
              onClick={() => void call.act("reject", { callId: p.id })}
            >
              拒绝
            </button>
          </div>
        ))
      ) : null}
      {mic?.myApplication?.status === "active" && (
        <div className="room-toast">
          <span className="room-toast-icon">🎙️</span>
          <div className="room-toast-text">
            <b>你正在 {mic.myApplication.seatNo} 号麦位</b>
          </div>
          <button
            type="button"
            className="btn btn-sm"
            disabled={micBusy}
            onClick={() => void micAction("/mic/end", { applicationId: mic.myApplication!.id })}
          >
            下麦
          </button>
        </div>
      )}
    </>
  );

  const trialTotal = vipCfg?.freeTrialSeconds && vipCfg.freeTrialSeconds > 0 ? vipCfg.freeTrialSeconds : 0;
  /** 播放器上的覆盖层：弹幕 / 特效 / 付费墙 / 试看倒计时 / 红包抽奖挂件 / 状态提示 / 连麦画中画 */
  const overlays = (withMic: boolean) => (
    <>
      <DanmakuLayer messages={messages} visible={danmakuOn && !paywall} />
      <GiftEffectLayer effects={giftFx} />
      {paywall && paywallEl(paywall)}
      {trialLeft != null && !paywall && (
        <div className="room-pill">
          <span>全站试看 {mmss(trialLeft)}</span>
          <span className="room-pill-bar">
            <span style={{ width: trialTotal ? `${Math.min(100, (trialLeft / trialTotal) * 100)}%` : "100%" }} />
          </span>
        </div>
      )}
      <LiveEvents
        redpackets={redpackets}
        lottery={lottery}
        isLoggedIn={!!user}
        isOwner={isOwner}
        onClaim={claimRedpacket}
        onJoin={joinLottery}
        onDraw={onDrawLottery}
      />
      <div className="room-toasts">{playerToasts}</div>
      {withMic && mic?.enabled && mic.activeSeats.length > 0 && !paywall && (
        <div className="mic-pip">
          {mic.activeSeats.map((s) => (
            <MicTile
              key={s.id}
              // 麦位的流属于这个房间：房间的播放凭据就能看
              whepUrl={whepUrlFor(s.whepUrl, playSid)}
              playbackUrl={platformStreamUrl(s.playbackUrl, playSid)}
              streamKey={s.streamKey}
              userName={s.userName}
            />
          ))}
        </div>
      )}
    </>
  );

  return (
    <div className="container container-wide room-page">
      <div className="flex between room-head" style={{ marginBottom: 12 }}>
        <div className="room-head-main">
          <h2 style={{ margin: 0 }}>
            {room.title}
            {room.status === "active" && <span className="badge badge-live" style={{ marginLeft: 8 }}>直播中</span>}
            {room.isPaid === true && (
              <span className="badge badge-warn" style={{ marginLeft: 8 }}>💰 {room.pricePerMinCoins ?? "?"}币/分钟</span>
            )}
          </h2>
          <span className="flex" style={{ gap: 8 }}>
            <span className="muted small">{viewers} 人在看</span>
            {!room.isPaid && vipCfg?.freeTrialSeconds != null && (
              <span className="muted small">· 全站免费试看 {vipCfg.freeTrialSeconds} 秒</span>
            )}
            {socialEnabled && onlineUsers.length > 0 && (
              <span className="avatar-stack">
                {onlineUsers.slice(0, 6).map((u) => (
                  <span className="avatar" key={u.id} title={u.name}>
                    {u.avatarUrl ? <img src={u.avatarUrl} alt="" /> : u.name?.[0] ?? "U"}
                  </span>
                ))}
                {onlineUsers.length > 6 && (
                  <span className="avatar" title={`共 ${onlineUsers.length} 位用户在线`}>
                    +{onlineUsers.length - 6}
                  </span>
                )}
              </span>
            )}
          </span>
        </div>
        <div className="flex room-head-actions">
          {socialEnabled && (
            <Link className="btn btn-sm btn-ghost" to={`/user/${room.ownerId}`} title="主播主页">
              👤 主播
            </Link>
          )}
          {socialEnabled && !isOwner && follow && (
            <button
              className={`btn btn-sm ${follow.following ? "" : "btn-primary"}`}
              onClick={toggleFollow}
            >
              {follow.following ? "✓ 已关注" : "+ 关注"}
              {follow.followers > 0 && (
                <span style={{ opacity: 0.75, marginLeft: 4 }}>{follow.followers}</span>
              )}
            </button>
          )}
          <button
            className="btn btn-sm"
            onClick={() => {
              void navigator.clipboard?.writeText(window.location.href);
              setShared(true);
              setTimeout(() => setShared(false), 1500);
            }}
          >
            {shared ? "✓ 已复制链接" : "分享"}
          </button>
          <Link className="btn btn-sm" to={`/room/${roomId}/danmaku-popout`} target="_blank">
            弹幕窗口
          </Link>
          {canModerate && (
            <button className="btn btn-sm" onClick={() => setModPanelOpen(true)}>
              🛡️ 管理
            </button>
          )}
          {isOwner && <Link className="btn btn-sm" to={`/room/${roomId}/recordings`}>录播</Link>}
          {!isOwner && (
            <button className="btn btn-sm btn-ghost" onClick={openReport} title="举报该直播间">
              🚩 举报
            </button>
          )}
        </div>
      </div>

      {error && <div className="alert alert-error">{error}</div>}
      {room.announcement && (
        <div className="alert" style={{ borderColor: "var(--border)" }}>
          📢 {room.announcement}
        </div>
      )}

      <div className="room-grid">
        <div className="room-main">
          {isOwner && room.whipUrl && (
            <Publisher
              whipUrl={room.whipUrl}
              onLive={() => setRoom((r) => (r ? { ...r, status: "active", playbackUrl: `/hls/${r.streamKey}/index.m3u8` } : r))}
              onEnd={() => setRoom((r) => (r ? { ...r, status: "idle", playbackUrl: undefined } : r))}
            />
          )}
          {room.playbackUrl ? (
            <Player
              // 平台自己的流地址带播放凭据（流地址本身不鉴权，凭据才是钥匙），并按当前页面的同源路径请求
              // （服务端按后台「站点地址」拼出的主机名未必是用户实际访问用的那个）。
              // 导入频道的 playbackUrl 是服务器转推出来的地址（源站地址不再下发），语义上确定是平台的。
              src={
                room.roomType === "redirect"
                  ? platformStreamUrl(room.playbackUrl, playSid) ?? room.playbackUrl
                  : withPlayToken(room.playbackUrl, playSid) ?? room.playbackUrl
              }
              whepUrl={whepUrlFor(room.whepUrl, playSid)}
              // 被拦停（试看到期 / 余额不足）：播放器主动断流，而不是只盖一层付费墙
              blocked={paywall !== null}
              danmakuOn={danmakuOn}
              onToggleDanmaku={() => setDanmakuOn((v) => !v)}
            >
              {overlays(true)}
            </Player>
          ) : (
            <div className="player-wrap room-idle" style={{ display: "flex", alignItems: "center", justifyContent: "center" }}>
              {overlays(false)}
              <div style={{ textAlign: "center" }}>
                <div style={{ fontSize: 48 }}>📺</div>
                <p className="muted" style={{ margin: 0 }}>主播暂未开播</p>
              </div>
            </div>
          )}

          {/* 功能栏：礼物 / 连麦 / 私密通话 / 互动 / 贡献榜 / 推流信息 */}
          <RoomDock items={dockItems} active={dockPanel} onToggle={toggleDock} onClose={closeDock}>
            {dockPanel === "gift" && (
              <GiftPanel
                gifts={gifts}
                currencyName={vipCfg?.currencyName || "西瓜币"}
                onSend={onSendGift}
              />
            )}
            {dockPanel === "mic" && (
              <MicPanel
                mic={mic}
                isLoggedIn={!!user}
                busy={micBusy}
                freeMicLeft={freeMicLeft}
                onApply={() => micAction("/mic/apply", { roomId })}
                onApprove={(id) => micAction("/mic/approve", { applicationId: id })}
                onReject={(id) => micAction("/mic/reject", { applicationId: id })}
                onEnd={(id) => micAction("/mic/end", { applicationId: id })}
              />
            )}
            {dockPanel === "call" && callPopover}
            {dockPanel === "interact" && (
              <div className="dock-stack">
                <RedpacketPanel
                  redpackets={redpackets}
                  isLoggedIn={!!user}
                  onClaim={onClaimRedpacket}
                  onCreate={onCreateRedpacket}
                />
                <LotteryPanel
                  lottery={lottery}
                  status={lotteryStatus}
                  isOwner={isOwner}
                  isLoggedIn={!!user}
                  onJoin={onJoinLottery}
                  onDraw={onDrawLottery}
                  onCreate={onCreateLottery}
                />
              </div>
            )}
            {dockPanel === "rank" && <RankPanel rewards={rewards} />}
          </RoomDock>
        </div>

        {/* 聊天：sticky 定高，列表内部滚动（观看房隐藏输入，仅看弹幕流） */}
        <div className="room-side">
          <ChatPanel
            messages={messages}
            onSend={onSendDanmaku}
            readOnly={viewOnly}
            canModerate={canModerate}
            onMute={(m) => {
              // 不能管自己与房主（服务端同样会拒）
              if (m.userId === user?.id || m.userId === room.ownerId) return;
              setMuteTarget(m);
            }}
            mutedUntil={mutedUntil}
            profileLinks={socialEnabled}
          />
        </div>
      </div>

      {/* 房主的 OBS 推流信息：内容较长，放在弹窗里，不再占页面 */}
      {streamInfoOpen && isOwner && room.streamKey && (
        <Modal title="📡 推流信息（OBS）" onClose={() => setStreamInfoOpen(false)} width={560}>
          <p className="muted small" style={{ marginTop: 0 }}>
            OBS「串流密钥」要填下面这整串（带 ?tok=）——只知道流密钥是推不了流的。
          </p>
          <div className="field">
            <label>服务器</label>
            <code>{rtmpUrl}</code>
          </div>
          <div className="field">
            <label>
              串流密钥
              <button
                type="button"
                className="btn btn-sm btn-ghost"
                style={{ marginLeft: 8, padding: "2px 8px" }}
                title={showKey ? "隐藏密钥" : "显示密钥"}
                onClick={() => setShowKey((v) => !v)}
              >
                {showKey ? "🙈 隐藏" : "👁 显示"}
              </button>
              <button
                type="button"
                className="btn btn-sm btn-ghost"
                style={{ marginLeft: 6, padding: "2px 8px" }}
                onClick={() => {
                  void navigator.clipboard?.writeText(room.rtmpStreamKey ?? room.streamKey ?? "");
                  setCopied(true);
                  setTimeout(() => setCopied(false), 1500);
                }}
              >
                {copied ? "✓ 已复制" : "复制密钥"}
              </button>
            </label>
            <code>
              {showKey
                ? room.rtmpStreamKey ?? room.streamKey
                : "•".repeat(Math.min((room.rtmpStreamKey ?? room.streamKey).length, 24))}
            </code>
          </div>
          <button
            type="button"
            className="btn btn-ghost"
            disabled={resetting}
            title="重置推流，会更换新的推流密钥"
            onClick={onResetStream}
          >
            {resetting ? "重置中…" : "重置推流（会更换新的推流密钥）"}
          </button>
          {resetMsg && (
            <p className="small" style={{ margin: "8px 0 0" }}>
              {resetMsg}
            </p>
          )}
        </Modal>
      )}

      {/* 私密通话：全屏通话层（缩小后回到直播间，播放器上留一条可点回来的小条） */}
      {callPeer && callUi === "full" && (
        <CallOverlay
          peerName={callPeer.name}
          minutes={callPeer.minutes}
          expiresAt={callPeer.expiresAt}
          myWhipUrl={callPeer.myWhipUrl}
          peerWhepUrl={callPeer.peerWhepUrl}
          peerPlaybackUrl={callPeer.peerPlaybackUrl}
          initial={callPeer.devices}
          onHangup={callPeer.hangup}
          onMinimize={() => setCallUi("mini")}
          // 防录屏水印：谁在看这通电话一眼可查（浏览器拦不住系统级录屏，水印用于溯源）
          watermark={
            user?.id
              ? `${user.name ?? "用户"} · ${user.id.slice(-6)}`
              : `游客 · ${getGuestId().slice(-6)}`
          }
        />
      )}

      {vipOpen && (
        <VipDialog
          onClose={() => setVipOpen(false)}
          onPurchased={(exp) => {
            if (exp) setVipStatus((s) => ({ ...(s ?? {}), active: true, expiresAt: exp }));
            else loadVipStatus();
            setPaywall(null);
            setTrialLeft(null);
            heartbeatPausedRef.current = false;
            // 购买成功：立即恢复心跳，随后的 interval 循环会因 pausedRef 复位自动续上
            void sendWatchHeartbeat();
          }}
        />
      )}

      {modPanelOpen && (
        <RoomModPanel
          roomId={roomId}
          isOwner={isOwner}
          canManage={canModerate}
          ownerId={room.ownerId}
          onlineUsers={onlineUsers}
          onClose={() => {
            setModPanelOpen(false);
            loadModerators();
          }}
        />
      )}

      {muteTarget && (
        <Modal title={`管理 ${muteTarget.name}`} onClose={() => setMuteTarget(null)}>
          <p className="muted small" style={{ margin: "0 0 8px" }}>
            禁言后对方不能在本房间发弹幕（只影响这个房间）
          </p>
          <div className="chips">
            {MUTE_CHOICES.map(([label, sec]) => (
              <button
                key={label}
                type="button"
                className="chip"
                disabled={modBusy}
                onClick={() => void moderate("room-user-mute", { durationSec: sec }, `已禁言 ${muteTarget.name}（${label}）`)}
              >
                禁言 {label}
              </button>
            ))}
          </div>
          <div className="flex" style={{ gap: 8, marginTop: 14 }}>
            <button
              className="btn"
              disabled={modBusy}
              onClick={() =>
                void moderate("room-user-kick", {}, `已把 ${muteTarget.name} 踢出直播间（10 分钟内不能再进）`)
              }
            >
              踢出直播间
            </button>
            <button
              className="btn btn-danger"
              disabled={modBusy}
              onClick={() => {
                if (window.confirm(`拉黑 ${muteTarget.name}？对方将永远不能进入这个直播间。`)) {
                  void moderate("room-user-blacklist", {}, `已拉黑 ${muteTarget.name}`);
                }
              }}
            >
              拉黑
            </button>
          </div>
        </Modal>
      )}

      {/* tier3 进场横幅：全屏顶部滑入，3s 自动消失 */}
      {banner && (
        <div className="entry-banner" role="status" key={`${banner.userId ?? banner.guestId ?? banner.name}_${banner.ts}`}>
          <span className="entry-banner-text">
            👑 {banner.levelBadge ? `${banner.levelBadge} ` : ""}
            {banner.name} 驾到
          </span>
        </div>
      )}

      {reportOpen && (
        <Modal title="举报直播间" onClose={() => setReportOpen(false)}>
          {reportState === "done" ? (
            <div className="empty" style={{ padding: "28px 0" }}>
              <div style={{ fontSize: 36 }}>✅</div>
              <p style={{ margin: "8px 0 0" }}>举报已提交，管理员会尽快处理</p>
            </div>
          ) : (
            <>
              <div className="field">
                <label>举报原因</label>
                <div className="chips">
                  {REPORT_REASONS.map((r) => (
                    <button
                      key={r}
                      type="button"
                      className={`chip ${reportReason === r ? "active" : ""}`}
                      onClick={() => setReportReason(r)}
                    >
                      {r}
                    </button>
                  ))}
                </div>
              </div>
              <div className="field">
                <label>补充说明（选填）</label>
                <textarea
                  className="input"
                  rows={3}
                  maxLength={200}
                  value={reportDetail}
                  onChange={(e) => setReportDetail(e.target.value)}
                  placeholder="补充违规行为的具体描述，便于管理员核实…"
                />
              </div>
              <p className="muted small" style={{ margin: "0 0 12px" }}>
                恶意举报可能导致账号处罚，请如实填写。
              </p>
              <button
                className="btn btn-primary"
                style={{ width: "100%" }}
                disabled={reportState === "sending"}
                onClick={onSubmitReport}
              >
                {reportState === "sending" ? "提交中…" : "提交举报"}
              </button>
            </>
          )}
        </Modal>
      )}
    </div>
  );
}
