import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  BackHandler,
  Image,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  useWindowDimensions,
  View,
  type TextStyle,
  type ViewStyle,
} from "react-native";
import { io, type Socket } from "socket.io-client";
import {
  danmakuApi,
  giftApi,
  loadToken,
  lotteryApi,
  micApi,
  redpacketApi,
  roomApi,
  vipApi,
  walletApi,
  watchHeartbeat,
  type DanmakuItem,
  type EntryEffectTier,
  type GiftDef,
  type LotteryInfo,
  type PvBusy,
  type LotteryStatus,
  type RedpacketItem,
  type RoomDetail,
  type RoomEntryMessage,
  type VipStatus,
  type WatchDenyReason,
} from "../api/client";
import {
  normalizeMediaUrl,
  normalizeStreamUrl,
  normalizeWhep,
  platformStreamUrl,
  socketBase,
  withPlayToken,
} from "../config";
import {
  moderationApi,
  MUTE_CHOICES,
  KICK_DURATION_SEC,
  type ModerationTarget,
  type RoomModerationInfo,
} from "../api/moderation";
import { useAuth } from "../auth/AuthContext";
import { Animated, Easing } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import WhepPlayer from "../components/WhepPlayer";
import GiftFxOverlay, { giftFxShake, giftIconUri, type GiftFxHandle } from "../components/GiftFxOverlay";
import PaywallOverlay from "../components/PaywallOverlay";
import BottomSheet from "../components/BottomSheet";
import ToolButton from "../components/ToolButton";
import CallScreen from "./CallScreen";
import { giftEmoji } from "../lib/gift-emoji";
import { useWhipPublish } from "../hooks/useWhipPublish";
import { mmss, secondsUntil, useMic, usePvCall, useTicker } from "../hooks/useRoomInteractions";

interface Props {
  roomId: string;
  onBack: () => void;
  /** 去充值：跳到「我的」页（现有充值入口），由外层切换 */
  onNeedMe?: () => void;
}

/** 底部弹层：礼物 / 连麦 / 私密通话 / 红包抽奖 / 房管操作 */
type Sheet = "gift" | "mic" | "call" | "interact" | "moderate" | null;

/** 弹幕列表里的一条：DanmakuItem 没声明 guestId（游客弹幕只带它），房管要管游客时按这个类型读 */
type ChatMessage = DanmakuItem & ModerationTarget;

/** 进场消息档位样式（tier0 灰字不进 map，走默认） */
const TIER_BADGE: Record<Exclude<EntryEffectTier, 0>, string> = {
  1: "🥈",
  2: "✨",
  3: "👑",
};

/** 按 effectTier 取进场字幕条的容器/文本样式；tier0 返回 null（灰字） */
function entryStyles(tier: EntryEffectTier | undefined): {
  box: ViewStyle;
  text: TextStyle;
  badge?: string;
} | null {
  switch (tier) {
    case 1:
      return { box: styles.entrySilver, text: styles.entrySilverText, badge: TIER_BADGE[1] };
    case 2:
      return { box: styles.entryGold, text: styles.entryGoldText, badge: TIER_BADGE[2] };
    case 3:
      return { box: styles.entryGold, text: styles.entryGoldText, badge: TIER_BADGE[3] };
    default:
      return null;
  }
}

/**
 * 直播间（观看端）。
 * 页面自上而下只有四块：播放器（含连麦小窗、试看倒计时、付费墙）、状态条、弹幕区、
 * 底部的输入栏 + 一排功能入口。礼物 / 连麦 / 私密通话 / 红包抽奖都收在底部弹层里，
 * 想用什么再拉开——不再把所有功能平铺在页面上。
 * 私密通话接通后进入独立的全屏通话页（CallScreen），缩小后这里留一条可以点回来的状态条。
 */
export default function RoomScreen({ roomId, onBack, onNeedMe }: Props) {
  const { user } = useAuth();
  const insets = useSafeAreaInsets();
  const isSuperAdmin = !!user?.isSuperAdmin;
  const [room, setRoom] = useState<(RoomDetail & RoomModerationInfo) | null>(null);
  /**
   * 礼物特效层：socket 回调里经 ref 调 push（不用把处理函数绑进重连 effect 的依赖）。
   * 排队、合并连击都在特效层里，这里只管把礼物递进去。
   */
  const giftFxRef = useRef<GiftFxHandle>(null);
  const { width: winW } = useWindowDimensions();
  /**
   * 弹幕区顶部的位置：礼物的大横幅固定在那儿，盖不到上面信息条那一行的返回键。
   * 布局量出来之前先按播放器 16:9 + 信息条估一个，反正这会儿也没有特效在播。
   */
  const [chatTop, setChatTop] = useState(() => (winW * 9) / 16 + 70);
  /**
   * 播放凭据：进房时服务端签发（room.playSid），观看心跳每次续期；
   * 心跳返回了不同的凭据（旧会话失效后新签的）时以心跳的为准。拉流地址不带它会被流服务器拒绝。
   */
  const [heartSid, setHeartSid] = useState<string | undefined>(undefined);
  const playSid = heartSid ?? room?.playSid;
  const playSidRef = useRef<string | undefined>(undefined);
  playSidRef.current = playSid;
  const [messages, setMessages] = useState<DanmakuItem[]>([]);
  const [gifts, setGifts] = useState<GiftDef[]>([]);
  const [coins, setCoins] = useState<number | null>(null);
  const [text, setText] = useState("");
  const [error, setError] = useState("");
  const [transport, setTransport] = useState<"webrtc" | "hls" | "">("");
  const [vip, setVip] = useState<VipStatus | null>(null);
  const [paywall, setPaywall] = useState<WatchDenyReason | null>(null);
  const [trialLeft, setTrialLeft] = useState<number | null>(null);
  const [payBusy, setPayBusy] = useState(false);
  const [payMsg, setPayMsg] = useState("");
  const [banner, setBanner] = useState<RoomEntryMessage | null>(null);
  const [sheet, setSheet] = useState<Sheet>(null);
  const [interactTab, setInteractTab] = useState<"redpacket" | "lottery">("redpacket");
  const [redpackets, setRedpackets] = useState<RedpacketItem[]>([]);
  const [lottery, setLottery] = useState<LotteryInfo | null>(null);
  const [lotteryStatus, setLotteryStatus] = useState<LotteryStatus | null>(null);
  /** 操作结果 toast（抢红包金额 / 错误文案，3s 自动消失） */
  const [toast, setToast] = useState<{ text: string; ok: boolean } | null>(null);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // 房管操作：点了一条弹幕后要处理的人；房管名单用来拦「对别的房管操作」
  const [modTarget, setModTarget] = useState<ChatMessage | null>(null);
  const [modBusy, setModBusy] = useState(false);
  const [moderatorIds, setModeratorIds] = useState<string[]>([]);
  // 红包 / 抽奖表单
  const [rpTotal, setRpTotal] = useState("100");
  const [rpCount, setRpCount] = useState("10");
  const [rpMode, setRpMode] = useState<"random" | "equal">("random");
  const [rpBusy, setRpBusy] = useState(false);
  const [ltTitle, setLtTitle] = useState("幸运抽奖");
  const [ltWinners, setLtWinners] = useState("1");
  const [ltDuration, setLtDuration] = useState("60");
  const [ltBusy, setLtBusy] = useState(false);
  /** 选中的通话档位（发起前选） */
  const [callPkg, setCallPkg] = useState(0);
  const bannerAnim = useRef(new Animated.Value(0)).current;
  const bannerTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const socketRef = useRef<Socket | null>(null);
  const chatRef = useRef<React.ComponentRef<typeof ScrollView>>(null);
  /** 用户往上翻聊天记录时不再自动滚到底（回到离底部 80px 以内恢复） */
  const nearBottomRef = useRef(true);
  const paywallRef = useRef<WatchDenyReason | null>(null);
  /** 会员档位（后台配置的）：付费墙上写「X 币起」，一键开通买的是最便宜的那一档 */
  const [vipTiers, setVipTiers] = useState<{ days: number; coins: number; permanent?: boolean; label?: string }[]>([]);
  /**
   * 被踢出 / 拉黑：不再留在房间里，整页换成提示。服务端已经断流、吊销了播放凭据，留着只是一直黑屏重试。
   * kickedRef 给心跳和连接的回调读（它们的闭包是建立时的）
   */
  const [kickedOut, setKickedOut] = useState<string | null>(null);
  const kickedRef = useRef(false);
  const userRef = useRef(user);
  userRef.current = user;

  const closeSheet = useCallback(() => {
    setSheet(null);
    setToast(null);
  }, []);
  const sheetRef = useRef<Sheet>(null);
  sheetRef.current = sheet;

  // tier3 顶部横幅：slide-down 进入，3s 后 state 移除（用 ref 持有最新 banner，避免重挂监听）
  const bannerRef = useRef<((m: RoomEntryMessage) => void) | null>(null);
  bannerRef.current = (m: RoomEntryMessage) => {
    setBanner(m);
    bannerAnim.setValue(0);
    Animated.timing(bannerAnim, {
      toValue: 1,
      duration: 350,
      easing: Easing.out(Easing.cubic),
      useNativeDriver: true,
    }).start();
    if (bannerTimer.current) clearTimeout(bannerTimer.current);
    bannerTimer.current = setTimeout(() => setBanner(null), 3000);
  };
  const showBanner = (m: RoomEntryMessage) => bannerRef.current?.(m);

  const load = useCallback(async () => {
    try {
      const [r, history, g, w, v, pk] = await Promise.all([
        roomApi.get(roomId),
        danmakuApi.recent(roomId).catch(() => []),
        giftApi.list().catch(() => []),
        walletApi.balance().catch(() => null),
        vipApi.status().catch(() => null), // VIP 接口未就绪时容错不崩
        vipApi.packages().catch(() => null),
      ]);
      setRoom(r);
      setHeartSid(undefined);
      setMessages(history);
      setGifts(g);
      if (w) setCoins(w.coins);
      if (v) setVip(v);
      setVipTiers(pk?.packages ?? []);
    } catch (e) {
      setError((e as Error).message);
    }
  }, [roomId]);

  useEffect(() => {
    void load();
  }, [load]);

  // ── 连麦 / 1v1 私密通话：只在平台开播房里有（推拉流导入的观看房仅可观看） ──
  const isNormalRoom = room?.roomType !== "redirect";
  const mic = useMic(roomId, isNormalRoom);
  const pv = usePvCall(roomId, isNormalRoom, room?.hostBusy);

  /**
   * 连麦申请被同意后，把自己的摄像头推到麦位。推流地址带申请人的推流令牌（mic/publish 下发）——
   * 麦位路径名对全房间公开，没有令牌谁都能往这个麦位推自己的画面。
   */
  const micActiveId = mic.info?.myApplication?.status === "active" ? mic.info.myApplication.id : undefined;
  const [micWhip, setMicWhip] = useState<string | undefined>(undefined);
  useEffect(() => {
    setMicWhip(undefined);
    if (!micActiveId) return;
    let cancelled = false;
    micApi
      .publish()
      .then((p) => {
        if (!cancelled) setMicWhip(normalizeStreamUrl(p.whipUrl));
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [micActiveId]);
  const micPub = useWhipPublish(micWhip);

  /**
   * 私密通话里我这一路的推流：发起者推 pv_<id>，主播推 pvo_<id>（双向通话，对方看这一路）。
   * 地址在接通后才下发，已带推流令牌；挂断 / 离开页面即停。
   * 建连时的麦克风 / 摄像头开关取发起者在下单时选的（主播默认都开）。
   */
  const pvMyWhip = pv.view?.isOwner
    ? pv.ownerActive
      ? normalizeStreamUrl(pv.ownerActive.ownerWhipUrl)
      : undefined
    : pv.myActive
      ? normalizeStreamUrl(pv.myActive.whipUrl)
      : undefined;
  const pvPub = useWhipPublish(pvMyWhip, undefined, pv.devices);

  /** 通话页：接通后自动打开（并收起底部弹层）；「缩小」回到直播间，这里留一条可以点回来的状态条 */
  const [callMinimized, setCallMinimized] = useState(false);
  useEffect(() => {
    setCallMinimized(false);
    if (pv.inCall) setSheet(null);
  }, [pv.inCall]);
  const callPeer = pv.myActive
    ? {
        name: room?.title ?? "主播",
        minutes: pv.myActive.minutes,
        expiresAt: pv.myActive.expiresAt,
        peerWhepUrl: pv.myActive.peerWhepUrl,
        peerPlaybackUrl: pv.myActive.peerPlaybackUrl,
        hangup: () => pv.end(pv.myActive!.callId),
      }
    : pv.ownerActive
      ? {
          name: pv.ownerActive.userName,
          minutes: pv.ownerActive.minutes,
          expiresAt: pv.ownerActive.expiresAt,
          peerWhepUrl: pv.ownerActive.whepUrl,
          peerPlaybackUrl: pv.ownerActive.playbackUrl,
          hangup: () => pv.end(pv.ownerActive!.id),
        }
      : null;

  // 主播「还要等多久」与通话剩余时间按到期时间实时算：有需要时每秒走一次
  // 抽奖倒计时也走它（面板打开且有活动抽奖时才计时）
  const tick = useTicker(
    !!pv.hostBusy || pv.inCall || !!pv.myPending || (sheet === "interact" && !!lottery && !lottery.drawn),
  );
  // 按套餐时长封顶：本地时钟与服务器有几秒偏差时，别显示成「还要等 20:15」
  const hostBusyLeft =
    pv.hostBusy && !pv.inCall
      ? Math.min(secondsUntil(pv.hostBusy.expiresAt, tick), (pv.hostBusy.minutes ?? Infinity) * 60)
      : null;
  const callLeft = callPeer ? secondsUntil(callPeer.expiresAt, tick) : 0;

  // ── 按需转推（redirect 房的 flv/直链源）：App 播放器只支持 HLS，
  // 打开房间时调 play-redirect 触发服务端 ffmpeg 转推，改播平台 HLS 输出。
  const isFlvRoom = /\.flv(\?|$)/i.test(room?.playbackUrl ?? "");
  const [odUrl, setOdUrl] = useState<string | null>(null);
  const [odError, setOdError] = useState("");
  useEffect(() => {
    if (!room || room.roomType !== "redirect" || !isFlvRoom) return;
    let cancelled = false;
    setOdError("");
    roomApi
      .playRedirect(roomId)
      .then((r) => {
        if (!cancelled) setOdUrl(r.playUrl);
      })
      .catch((e: unknown) => {
        if (!cancelled) setOdError((e as Error).message || "频道加载失败，请稍后重试");
      });
    return () => {
      cancelled = true;
    };
  }, [room?.id, room?.roomType, isFlvRoom, roomId]);

  // socket 事件回调里要调「最新的」刷新函数：放 ref，避免把处理函数绑进重连 effect 的依赖
  const micRefreshRef = useRef(mic.refresh);
  micRefreshRef.current = mic.refresh;
  const pvRefreshRef = useRef(pv.refresh);
  pvRefreshRef.current = pv.refresh;
  const pvBusyRef = useRef(pv.onBusyEvent);
  pvBusyRef.current = pv.onBusyEvent;

  // 安卓返回键：先收起弹层 / 通话页之外的东西，再退出直播间（否则按返回键直接退出整个 App）
  const onBackRef = useRef(onBack);
  onBackRef.current = onBack;
  useEffect(() => {
    const sub = BackHandler.addEventListener("hardwareBackPress", () => {
      if (sheetRef.current) {
        closeSheet();
        return true;
      }
      onBackRef.current();
      return true;
    });
    return () => sub.remove();
  }, [closeSheet]);

  /** 红包列表刷新（web 同款：初始拉一次 + redpacket.created/claimed ws 事件驱动） */
  const loadRedpackets = useCallback(() => {
    redpacketApi
      .list(roomId)
      .then(setRedpackets)
      .catch(() => undefined);
  }, [roomId]);

  /** 当前抽奖刷新（lottery.started/joined/drawn ws 事件驱动） */
  const loadLottery = useCallback(() => {
    lotteryApi
      .get(roomId)
      .then(setLottery)
      .catch(() => undefined);
  }, [roomId]);

  /** 房主抽奖配额（非房主返回 null；admin 不拉） */
  const loadLotteryStatus = useCallback(() => {
    if (!user?.isSuperAdmin)
      lotteryApi
        .status(roomId)
        .then(setLotteryStatus)
        .catch(() => undefined);
  }, [roomId, user?.isSuperAdmin]);

  useEffect(() => {
    loadRedpackets();
    loadLottery();
    loadLotteryStatus();
  }, [loadRedpackets, loadLottery, loadLotteryStatus]);

  /** 操作结果 toast：3s 自动消失 */
  const showToast = useCallback((text: string, ok: boolean) => {
    if (toastTimer.current) clearTimeout(toastTimer.current);
    setToast({ text, ok });
    toastTimer.current = setTimeout(() => setToast(null), 3000);
  }, []);

  /**
   * 能不能管这个房间里的观众：以 /room/get 的 canModerate 为准（服务端判定：房主 / 房管 /
   * 有内容治理权限的管理员 / 持有「房管」权限点的账号），房主再兜一手——和网页 Room.tsx 同口径。
   */
  const canModerate = !!room && (room.canModerate === true || user?.id === room.ownerId);

  // 房管名单：房管不能对别的房管操作（房主和管理员可以）。有管理权的人才拉；拉不到就只拦自己和房主，剩下的交给服务端判
  useEffect(() => {
    if (!canModerate) return;
    moderationApi
      .listModerators(roomId)
      .then((list) => setModeratorIds(list.map((m) => m.id)))
      .catch(() => undefined);
  }, [roomId, canModerate]);

  // 礼物图标是图片的先预热：特效里的图标要跟着动画跑，等现加载就错过那两秒
  useEffect(() => {
    gifts.forEach((g) => {
      const uri = giftIconUri(g.icon);
      if (uri) Image.prefetch(uri).catch(() => undefined);
    });
  }, [gifts]);

  // 卸载清理定时器
  useEffect(() => {
    return () => {
      if (toastTimer.current) clearTimeout(toastTimer.current);
      if (bannerTimer.current) clearTimeout(bannerTimer.current);
    };
  }, []);

  // 新消息到达时弹幕区滚到底（用户正在往上翻时不打扰）
  useEffect(() => {
    const el = chatRef.current;
    if (el && nearBottomRef.current) requestAnimationFrame(() => el.scrollToEnd({ animated: false }));
  }, [messages]);

  /** 被踢出 / 拉黑：离开聊天房间、停掉心跳，整页换成提示（心跳和连接两个 effect 都会调它） */
  const leaveAsKicked = useCallback(
    (msg: string) => {
      if (kickedRef.current) return;
      kickedRef.current = true;
      setKickedOut(msg);
      setSheet(null);
      setPaywall(null);
      const s = socketRef.current;
      if (s) {
        s.emit("leave_room", { roomId });
        s.disconnect();
        socketRef.current = null;
      }
    },
    [roomId],
  );

  // 观看心跳：每 10 秒；谁都要发（房主免票但凭据同样靠它续期）；
  // 402 → 弹付费墙并停发心跳（购买成功后由 resumeRef 恢复）
  const resumeHeartbeatRef = useRef<(() => void) | null>(null);
  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setInterval> | null = null;
    let inFlight = false;

    const beat = async () => {
      if (stopped || inFlight || paywallRef.current || kickedRef.current) return;
      inFlight = true;
      try {
        // 带上当前凭据：服务端据此续期（同一 sid 原样返回）；密码房只给验过密码的那个会话续期
        const hb = await watchHeartbeat(roomId, playSidRef.current);
        if (stopped) return;
        if (hb.code === 402) {
          paywallRef.current = hb.reason;
          setPaywall(hb.reason);
          setTrialLeft(null);
          if (timer) {
            clearInterval(timer);
            timer = null;
          }
          return;
        }
        paywallRef.current = null;
        setPaywall(null);
        // 服务端给了新的播放凭据（旧会话已失效）：换上，播放地址随之更新
        if (hb.playSid && hb.playSid !== playSidRef.current) setHeartSid(hb.playSid);
        if (hb.mode === "owner" || hb.mode === "vip") {
          setTrialLeft(null);
          return;
        }
        // 剩余试看时间以服务端为准（试看额度全站累计，所有直播间共用）
        if (typeof hb.remainingSeconds === "number") setTrialLeft(hb.remainingSeconds);
      } catch (e) {
        // 被踢出（时限内）/ 被拉黑：服务端心跳回 403（错误码 1005 / 1006），手里的播放凭据已经作废 → 提示并离开
        // （以前一律吞掉：被踢的人只看到画面停住、播放器一遍遍重试）
        const code = (e as { code?: number }).code;
        if (!stopped && (code === 1005 || code === 1006)) {
          leaveAsKicked((e as Error).message);
          return;
        }
        /* 其余心跳失败静默，下个周期重试 */
      } finally {
        inFlight = false;
      }
    };

    timer = setInterval(() => void beat(), 10000);
    resumeHeartbeatRef.current = () => {
      if (stopped || timer) return;
      timer = setInterval(() => void beat(), 10000);
      void beat();
    };
    void beat();

    return () => {
      stopped = true;
      if (timer) clearInterval(timer);
      resumeHeartbeatRef.current = null;
    };
  }, [roomId, leaveAsKicked]);

  // 进出房间 + 弹幕/礼物/在线人数/麦位/通话状态
  useEffect(() => {
    let socket: Socket | null = null;
    let cancelled = false;

    (async () => {
      const token = await loadToken();
      if (cancelled) return;
      socket = io(socketBase(), {
        auth: token ? { token } : {},
        transports: ["websocket"],
        reconnection: true,
      });
      socketRef.current = socket;

      socket.on("connect", () => socket?.emit("join_room", { roomId }));
      socket.on("danmaku", (m: DanmakuItem) => {
        setMessages((prev) => [...prev.slice(-199), m]);
      });
      // 进场事件：合入弹幕流按 effectTier 渲染（无 effectTier 字段降级 tier0）
      socket.on("room.entry", (m: RoomEntryMessage) => {
        if (m.roomId && m.roomId !== roomId) return;
        setMessages((prev) => [
          ...prev.slice(-199),
          {
            id: `entry_${m.userId ?? m.guestId ?? m.name}_${m.ts}`,
            name: m.name,
            avatar: m.avatar,
            content: "",
            ts: m.ts,
            entry: true,
            effectTier: (m.effectTier ?? 0) as DanmakuItem["effectTier"],
            level: m.level,
            levelBadge: m.levelBadge,
          },
        ]);
        if ((m.effectTier ?? 0) >= 3) showBanner(m);
      });
      socket.on(
        "gift",
        (m: {
          id?: string;
          fromUserId?: string;
          fromName: string;
          giftName: string;
          giftId?: string;
          giftIcon?: string;
          count: number;
          price?: number;
        }) => {
          setMessages((prev) => [
            ...prev.slice(-199),
            {
              id: m.id ? `gift_${m.id}` : `gift_${Date.now()}`,
              name: "礼物",
              content: `${m.fromName} 送出 ${m.giftName} ×${m.count}`,
              ts: Date.now(),
            },
          ]);
          // 礼物特效：交给特效层按档位排队播放（小档并行、大档排队、2 秒内连送合并成一条）
          giftFxRef.current?.push({
            fromKey: m.fromUserId ?? m.fromName,
            fromName: m.fromName,
            giftId: m.giftId ?? "",
            giftName: m.giftName,
            icon: m.giftIcon,
            count: m.count,
            price: m.price ?? 0,
          });
        },
      );
      // 麦位 / 通话有变化：立即重拉（经 ref 调「最新的」刷新函数，不把处理函数绑进重连 effect 的依赖）
      socket.on("mic.updated", (m: { roomId?: string }) => {
        if (!m?.roomId || m.roomId === roomId) micRefreshRef.current();
      });
      socket.on("pv.updated", (m: { roomId?: string }) => {
        if (!m?.roomId || m.roomId === roomId) pvRefreshRef.current();
      });
      // 主播进入 / 结束私密通话：全房间公开的忙碌状态（只有剩余时间）
      socket.on("pv.busy", (m: PvBusy & { roomId?: string }) => pvBusyRef.current(m));
      // 红包/抽奖事件驱动刷新（与 Web Room.tsx 同一套事件）
      socket.on("redpacket.created", (p: { roomId?: string }) => {
        if (p?.roomId && p.roomId !== roomId) return;
        loadRedpackets();
      });
      socket.on("redpacket.claimed", (p: { roomId?: string }) => {
        if (p?.roomId && p.roomId !== roomId) return;
        loadRedpackets();
      });
      socket.on("lottery.started", (p: { roomId?: string }) => {
        if (p?.roomId && p.roomId !== roomId) return;
        loadLottery();
        loadLotteryStatus();
      });
      socket.on("lottery.joined", (p: { roomId?: string }) => {
        if (p?.roomId && p.roomId !== roomId) return;
        loadLottery();
      });
      // 开奖后服务端清掉「当前抽奖」：用事件快照直接展示中奖结果（重拉会变 null）
      socket.on(
        "lottery.drawn",
        (p: { id: string; roomId?: string; winnerNames?: string[]; winners?: string[]; participants?: number }) => {
          if (p?.roomId && p.roomId !== roomId) return;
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
        },
      );
      socket.on("presence", (p: { registeredCount: number }) => {
        setRoom((prev) => (prev ? { ...prev, viewerCount: p.registeredCount } : prev));
      });
      // 被禁言（房管操作，或者刷屏 / 反复命中违禁词被自动禁言）：提示原因。和网页端同一个 mute 事件
      socket.on(
        "mute",
        (p: { roomId?: string; userId?: string; guestId?: string; durationSec?: number; reason?: string }) => {
          if (p?.roomId && p.roomId !== roomId) return;
          if (!p.userId || p.userId !== userRef.current?.id) return;
          setError(`🔇 ${p.reason ? `${p.reason}，` : ""}已被禁言`);
          setTimeout(() => setError(""), 6000);
        },
      );
      // 被踢出 / 拉黑：服务端已经断流、不再让进。和网页端一样直接换成提示页
      //（以前 App 不处理：被踢的人只看到画面停住、播放器一遍遍重试）
      socket.on("room.kick", (p: { userId?: string; guestId?: string; permanent?: boolean }) => {
        if (!p.userId || p.userId !== userRef.current?.id) return;
        leaveAsKicked(
          p.permanent ? "你已被房主拉黑，无法再进入这个直播间" : `你已被踢出直播间，${Math.round(KICK_DURATION_SEC / 60)} 分钟后才能再进`,
        );
      });
      // 重连后被拒绝加入房间（还在被踢的时限里 / 已被拉黑）
      socket.on("join_denied", (d: { roomId?: string; reason?: string }) => {
        if (d?.roomId !== roomId) return;
        if (d.reason === "kicked") {
          leaveAsKicked(`你已被踢出直播间，${Math.round(KICK_DURATION_SEC / 60)} 分钟后才能再进`);
        } else if (d.reason === "blacklisted") {
          leaveAsKicked("你已被房主拉黑，无法再进入这个直播间");
        }
      });
      socket.on("connect_error", () => setError("聊天连接失败，正在重连…"));
    })();

    return () => {
      cancelled = true;
      socket?.emit("leave_room", { roomId });
      socket?.disconnect();
      socketRef.current = null;
    };
  }, [roomId, loadRedpackets, loadLottery, loadLotteryStatus, leaveAsKicked]);

  const sendDanmaku = async () => {
    const content = text.trim();
    if (!content) return;
    setText("");
    try {
      const sent = await danmakuApi.send(roomId, content);
      // socket 广播可能先到，按 id 去重后本地补一条
      setMessages((prev) =>
        prev.some((m) => m.id === sent.id) ? prev : [...prev.slice(-199), sent],
      );
    } catch (e) {
      setError((e as Error).message);
      setText(content);
    }
  };

  const refreshCoins = async () => {
    const w = await walletApi.balance().catch(() => null);
    if (w) setCoins(w.coins);
  };

  const sendGift = async (gift: GiftDef) => {
    try {
      await giftApi.send(roomId, gift.id, 1);
      await refreshCoins();
      showToast(`已送出 ${giftEmoji(gift.id, gift.icon)} ${gift.name}`, true);
    } catch (e) {
      showToast((e as Error).message, false);
    }
  };

  /* ---------------- 红包：抢 / 发（成功后刷新列表 + 余额） ---------------- */

  const claimRedpacket = async (id: string) => {
    try {
      const r = await redpacketApi.claim(id);
      showToast(`🎉 抢到 ${r.amount} 币`, true);
    } catch (e) {
      showToast((e as Error).message, false);
    } finally {
      loadRedpackets();
      await refreshCoins();
    }
  };

  const createRedpacket = async () => {
    if (rpBusy) return;
    const total = Math.floor(Number(rpTotal));
    const count = Math.floor(Number(rpCount));
    if (!Number.isFinite(total) || total <= 0 || !Number.isFinite(count) || count < 1) {
      showToast("请填写有效的金额与个数", false);
      return;
    }
    setRpBusy(true);
    try {
      await redpacketApi.create(roomId, total, count, rpMode);
      showToast("🧧 红包已发出", true);
      loadRedpackets();
      await refreshCoins();
    } catch (e) {
      showToast((e as Error).message, false);
    } finally {
      setRpBusy(false);
    }
  };

  /* ---------------- 抽奖：参与 / 开奖 / 发起 ---------------- */

  const joinLottery = async (id: string) => {
    try {
      await lotteryApi.join(id);
      showToast("✅ 已参与抽奖", true);
    } catch (e) {
      showToast((e as Error).message, false);
    } finally {
      loadLottery();
    }
  };

  const drawLottery = async (id: string) => {
    if (ltBusy) return;
    setLtBusy(true);
    try {
      const r = await lotteryApi.draw(id);
      // 开奖后服务端已清除当前抽奖：直接用返回值展示中奖名单
      setLottery((prev) =>
        prev && prev.id === id ? { ...prev, drawn: true, winners: r.winnerNames ?? r.winners } : prev,
      );
      showToast(`🎊 开奖完成：${(r.winnerNames ?? r.winners).join("、") || "无人参与"}`, true);
    } catch (e) {
      showToast((e as Error).message, false);
    } finally {
      setLtBusy(false);
    }
  };

  const createLottery = async () => {
    if (ltBusy) return;
    const winnerCount = Math.floor(Number(ltWinners));
    const durationSec = Math.floor(Number(ltDuration));
    if (!Number.isFinite(winnerCount) || winnerCount < 1) {
      showToast("中奖人数至少 1 人", false);
      return;
    }
    if (!Number.isFinite(durationSec) || durationSec < 10) {
      showToast("倒计时至少 10 秒", false);
      return;
    }
    setLtBusy(true);
    try {
      const r = await lotteryApi.create(roomId, ltTitle.trim() || "幸运抽奖", winnerCount, durationSec);
      showToast(r.free ? "🎰 抽奖已发起（今日免费额度内）" : `🎰 已发起（扣 ${r.charged} 币）`, true);
      loadLottery();
      loadLotteryStatus();
    } catch (e) {
      showToast((e as Error).message, false);
    } finally {
      setLtBusy(false);
    }
  };

  // 付费墙内购买 VIP：成功 → 解除付费墙并恢复心跳（恢复后立即跳一拍拿新权限）
  const buyVip = async () => {
    setPayBusy(true);
    setPayMsg("");
    try {
      // 付费墙上写的是「X 币起」：一键开通买的就是最便宜的那一档；没拿到档位时按服务端默认的第一档
      const coins = vipTiers.map((t) => t.coins).filter((c) => c > 0);
      const r = await vipApi.purchase(coins.length > 0 ? vipTiers.findIndex((t) => t.coins === Math.min(...coins)) : undefined);
      setVip((prev) => ({
        ...(prev ?? {}),
        active: true,
        expiresAt: r?.expiresAt ?? prev?.expiresAt,
      }));
      paywallRef.current = null;
      setPaywall(null);
      setPayMsg("");
      setTrialLeft(null);
      resumeHeartbeatRef.current?.();
      void load();
    } catch (e) {
      setPayMsg((e as Error).message);
    } finally {
      setPayBusy(false);
    }
  };

  const goRecharge = () => {
    // App 内不放收款码：跳到现有充值入口（「我的」页）
    onBack();
    onNeedMe?.();
  };

  /** 弹层内的操作反馈（送礼 / 抢红包 / 抽奖结果）：画在弹层里，画在页面上会被遮住 */
  const sheetToast = toast ? (
    <View style={[styles.sheetToast, !toast.ok && styles.toastErr]}>
      <Text style={styles.toastText}>{toast.text}</Text>
    </View>
  ) : null;

  /** 私密通话：独立的全屏通话页（缩小后回到直播间，通话继续） */
  const callScreen =
    callPeer && !callMinimized ? (
      <CallScreen
        peerName={callPeer.name}
        minutes={callPeer.minutes}
        expiresAt={callPeer.expiresAt}
        peerWhepUrl={callPeer.peerWhepUrl}
        peerPlaybackUrl={callPeer.peerPlaybackUrl}
        publish={pvPub}
        previewUrl={pvPub.previewUrl}
        onHangup={callPeer.hangup}
        onMinimize={() => setCallMinimized(true)}
      />
    ) : null;

  if (!room) {
    return (
      <View style={[styles.wrap, styles.center]}>
        {error ? <Text style={styles.errorText}>{error}</Text> : <ActivityIndicator color="#60a5fa" />}
        <Pressable onPress={onBack} style={styles.backBtn}>
          <Text style={styles.backText}>返回</Text>
        </Pressable>
      </View>
    );
  }

  // 被踢出 / 拉黑：不留在这个房间里（播放器、聊天、心跳都已经停了），只给一个提示和返回
  if (kickedOut) {
    return (
      <View style={[styles.wrap, styles.center]}>
        <Text style={styles.kickedIcon}>🚫</Text>
        <Text style={styles.kickedText}>{kickedOut}</Text>
        <Pressable onPress={onBack} style={styles.backBtn}>
          <Text style={styles.backText}>返回广场</Text>
        </Pressable>
      </View>
    );
  }

  /** 内容源观看房：仅观看，隐藏弹幕输入与连麦 / 私密通话入口（礼物、红包、抽奖照常） */
  const viewOnly = room.roomType === "redirect";
  const isOwner = !!user && user.id === room.ownerId;

  /**
   * 这条弹幕的人能不能管：没有身份的（礼物提示）管不了；自己和房主不行；
   * 别的房管只有房主 / 管理员能动。服务端对每一项都会再判一遍，这里只是不给点开的机会
   * （和网页 Room.tsx 的 onMute 同口径；导入的直播间不能发弹幕，不会走到这里）。
   */
  const canActOn = (m: ChatMessage): boolean => {
    if (!m.userId && !m.guestId) return false;
    if (m.userId === user?.id || m.userId === room.ownerId) return false;
    if (m.userId && moderatorIds.includes(m.userId)) return isOwner || isSuperAdmin;
    return true;
  };

  /** 点（或长按）一条弹幕：弹出管理面板（禁言 / 踢出 / 拉黑） */
  const openModeration = (m: ChatMessage) => {
    if (modBusy) return;
    setModTarget(m);
    setSheet("moderate");
  };

  /**
   * 房管操作。成功后收起面板、提示画在页面上（closeSheet 会把提示一起清掉，所以这里只收面板）；
   * 失败留在面板里提示，可以换一档重试。禁言只影响这个房间的弹幕。
   */
  const moderate = async (action: "mute" | "kick" | "blacklist", muteSec = 0) => {
    const t = modTarget;
    if (!t || modBusy) return;
    setModBusy(true);
    try {
      const who: ModerationTarget = { userId: t.userId, guestId: t.guestId };
      if (action === "mute") {
        await moderationApi.mute(roomId, who, muteSec);
        const label = MUTE_CHOICES.find((c) => c.sec === muteSec)?.label;
        showToast(`✅ 已禁言 ${t.name}${label ? `（${label}）` : ""}`, true);
      } else if (action === "kick") {
        await moderationApi.kick(roomId, who);
        showToast(`✅ 已把 ${t.name} 踢出直播间（${Math.round(KICK_DURATION_SEC / 60)} 分钟内不能再进）`, true);
      } else {
        await moderationApi.blacklist(roomId, who);
        showToast(`✅ 已拉黑 ${t.name}`, true);
      }
      setSheet(null);
    } catch (e) {
      showToast((e as Error).message, false);
    } finally {
      setModBusy(false);
    }
  };

  /** 拉黑是永久的，先确认一下（对应网页端的确认框） */
  const confirmBlacklist = () => {
    if (!modTarget || modBusy) return;
    Alert.alert(`拉黑 ${modTarget.name}？`, "对方将永远不能进入这个直播间。", [
      { text: "取消", style: "cancel" },
      { text: "确认拉黑", style: "destructive", onPress: () => void moderate("blacklist") },
    ]);
  };

  const showMic = !viewOnly && !isSuperAdmin && !!mic?.info?.enabled;
  const showCall =
    !viewOnly && !!user && !isSuperAdmin && !!(pv.view?.pvAvailable || pv.myPending || pv.inCall);
  const micPendingCount = showMic && mic.info?.isOwner ? (mic.info.pending?.length ?? 0) : 0;
  const claimableRedpackets = redpackets.filter((r) => !r.expired && !r.empty).length;
  const interactBadge = claimableRedpackets + (lottery && !lottery.drawn ? 1 : 0);

  /** 抽奖剩余秒数（面板打开且活动抽奖未开奖时显示） */
  const lotteryLeftSec =
    sheet === "interact" && lottery && !lottery.drawn ? Math.max(0, Math.ceil((lottery.endsAt - tick) / 1000)) : 0;

  /** 红包面板列表项（可抢状态 = 未过期且未抢完） */
  const renderRedpacketRow = (r: RedpacketItem) => {
    const done = r.expired || r.empty;
    return (
      <View key={r.id} style={[styles.rpRow, done && styles.rpRowDone]}>
        <Text style={styles.rpIcon}>🧧</Text>
        <View style={{ flex: 1 }}>
          <Text style={styles.rpTitle}>
            {r.total} 币
            <Text style={styles.rpMeta}>{"  "}{r.mode === "random" ? "拼手气" : "均分"} · {r.claimed}/{r.count} 已抢</Text>
          </Text>
          <View style={styles.rpProgressBg}>
            <View style={[styles.rpProgressBar, { width: `${Math.min(100, (r.claimed / Math.max(1, r.count)) * 100)}%` as `${number}%` }]} />
          </View>
        </View>
        <Pressable
          style={[styles.rpClaimBtn, done && styles.rpClaimBtnDone]}
          disabled={done || !user}
          onPress={() => void claimRedpacket(r.id)}
        >
          <Text style={[styles.rpClaimText, done && styles.rpClaimTextDone]}>
            {r.expired ? "已过期" : r.empty ? "已抢光" : "抢"}
          </Text>
        </Pressable>
      </View>
    );
  };

  /** 状态条：只在该出现的时候出现（主播通话中 / 自己的通话 / 有人在麦上等） */
  const strips = (
    <>
      {hostBusyLeft != null && (
        <View style={[styles.strip, styles.stripBusy]}>
          <Text style={styles.stripIcon}>📵</Text>
          <View style={styles.stripBody}>
            <Text style={styles.stripTitle}>主播正在私密通话中</Text>
            <Text style={styles.stripSub}>还要等 {mmss(hostBusyLeft)}，结束后可以发起</Text>
          </View>
        </View>
      )}
      {callPeer && (
        <View style={styles.strip}>
          <Text style={styles.stripIcon}>📞</Text>
          <View style={styles.stripBody}>
            <Text style={styles.stripTitle} numberOfLines={1}>与 {callPeer.name} 私密通话中</Text>
            <Text style={styles.stripSub}>剩余 {mmss(callLeft)} · 仅你们两人可见</Text>
          </View>
          <Pressable style={styles.stripBtn} onPress={() => setCallMinimized(false)}>
            <Text style={styles.stripBtnText}>返回通话</Text>
          </Pressable>
          <Pressable style={[styles.stripBtn, styles.stripBtnDanger]} disabled={pv.acting} onPress={callPeer.hangup}>
            <Text style={styles.stripBtnTextDanger}>挂断</Text>
          </Pressable>
        </View>
      )}
      {pv.myPending && (
        <View style={styles.strip}>
          <Text style={styles.stripIcon}>📞</Text>
          <View style={styles.stripBody}>
            <Text style={styles.stripTitle}>等待主播接通…</Text>
            <Text style={styles.stripSub}>接通后自动进入通话页；取消全额退款</Text>
          </View>
          <Pressable style={styles.stripBtn} disabled={pv.acting} onPress={() => pv.end(pv.myPending!.callId)}>
            <Text style={styles.stripBtnText}>取消</Text>
          </Pressable>
        </View>
      )}
      {/* 主播不在通话里时，有人请求通话：直接出一条提示，不用去面板里找 */}
      {pv.inCall
        ? null
        : pv.pending.map((p) => (
            <View key={p.id} style={[styles.strip, styles.stripRequest]}>
              <Text style={styles.stripIcon}>📞</Text>
              <View style={styles.stripBody}>
                <Text style={styles.stripTitle} numberOfLines={1}>{p.userName} 请求与你私密通话</Text>
                <Text style={styles.stripSub}>{p.minutes ? `${p.minutes} 分钟档 · ` : ""}接通后进入通话页</Text>
              </View>
              <Pressable
                style={[styles.stripBtn, styles.stripBtnPrimary]}
                disabled={pv.acting}
                onPress={() => pv.approve(p.id, true)}
              >
                <Text style={styles.stripBtnText}>接通</Text>
              </Pressable>
              <Pressable style={styles.stripBtn} disabled={pv.acting} onPress={() => pv.approve(p.id, false)}>
                <Text style={styles.stripBtnText}>拒绝</Text>
              </Pressable>
            </View>
          ))}
      {mic.info?.myApplication?.status === "active" && (
        <View style={styles.strip}>
          <Text style={styles.stripIcon}>🎙️</Text>
          <View style={styles.stripBody}>
            <Text style={styles.stripTitle}>你正在 {mic.info.myApplication.seatNo} 号麦位</Text>
          </View>
          <Pressable style={styles.stripBtn} disabled={mic.busy} onPress={() => mic.end(mic.info!.myApplication!.id)}>
            <Text style={styles.stripBtnText}>下麦</Text>
          </Pressable>
        </View>
      )}
      {micPendingCount > 0 && (
        <Pressable style={[styles.strip, styles.stripBusy]} onPress={() => setSheet("mic")}>
          <Text style={styles.stripIcon}>🎙️</Text>
          <View style={styles.stripBody}>
            <Text style={styles.stripTitle}>{micPendingCount} 人申请连麦</Text>
            <Text style={styles.stripSub}>点这里处理</Text>
          </View>
        </Pressable>
      )}
    </>
  );

  /** 连麦画面小窗：播放器右下角（在麦的人自己不用看自己这一路） */
  const micSeats = (mic.info?.activeSeats ?? []).filter((s) => s.id !== mic.info?.myApplication?.id).slice(0, 2);

  const micSheet = (
    <View>
      {mic.error || micPub.error ? <Text style={styles.sheetError}>{mic.error || micPub.error}</Text> : null}
      <View style={styles.seatRow}>
        {Array.from({ length: mic.info?.maxSeats ?? 0 }, (_, i) => i + 1).map((n) => {
          const seat = mic.info?.activeSeats.find((x) => x.seatNo === n);
          const mine = !!seat && seat.id === mic.info?.myApplication?.id;
          return (
            <View key={n} style={[styles.seat, seat ? (mine ? styles.seatMine : styles.seatTaken) : null]}>
              <Text style={styles.seatIcon}>{seat ? "🎤" : "＋"}</Text>
              <Text style={styles.seatName} numberOfLines={1}>{seat ? seat.userName : `麦位 ${n}`}</Text>
            </View>
          );
        })}
      </View>
      <Text style={styles.sheetHint}>🎙️ 连麦 {mic.info?.priceCoins ?? 0} 币 / 次 · 上麦后你的摄像头会推到麦位，全房间可见</Text>
      {!mic.info?.isOwner ? (
        !mic.info?.myApplication ? (
          <Pressable
            style={[styles.btn, styles.btnPrimary, (mic.busy || !user) && styles.disabled]}
            disabled={mic.busy || !user}
            onPress={() => mic.apply()}
          >
            <Text style={styles.btnText}>{mic.busy ? "处理中…" : `申请连麦（${mic.info?.priceCoins ?? 0} 币）`}</Text>
          </Pressable>
        ) : mic.info.myApplication.status === "pending" ? (
          <View style={styles.rowBetween}>
            <Text style={[styles.sheetHint, { flex: 1 }]}>
              已付 {mic.info.myApplication.priceCoins} 币，等待房主同意…
            </Text>
            <Pressable style={styles.stripBtn} disabled={mic.busy} onPress={() => mic.end(mic.info!.myApplication!.id)}>
              <Text style={styles.stripBtnText}>取消退款</Text>
            </Pressable>
          </View>
        ) : (
          <View style={styles.rowBetween}>
            <Text style={[styles.sheetHint, { flex: 1 }]}>你正在 {mic.info.myApplication.seatNo} 号麦位</Text>
            <Pressable style={styles.stripBtn} disabled={mic.busy} onPress={() => mic.end(mic.info!.myApplication!.id)}>
              <Text style={styles.stripBtnText}>下麦</Text>
            </Pressable>
          </View>
        )
      ) : (
        <>
          {micPendingCount === 0 && (mic.info?.activeSeats.length ?? 0) === 0 ? (
            <Text style={styles.sheetHint}>暂无连麦申请</Text>
          ) : null}
          {(mic.info?.pending ?? []).map((p) => (
            <View key={p.id} style={styles.reqRow}>
              <Text style={styles.reqText} numberOfLines={1}>{p.userName} 申请 {p.seatNo} 号麦 · {p.priceCoins} 币</Text>
              <Pressable style={[styles.stripBtn, styles.stripBtnPrimary]} disabled={mic.busy} onPress={() => mic.approve(p.id, true)}>
                <Text style={styles.stripBtnText}>同意</Text>
              </Pressable>
              <Pressable style={styles.stripBtn} disabled={mic.busy} onPress={() => mic.approve(p.id, false)}>
                <Text style={styles.stripBtnText}>拒绝退款</Text>
              </Pressable>
            </View>
          ))}
          {(mic.info?.activeSeats ?? []).map((s) => (
            <View key={s.id} style={styles.reqRow}>
              <Text style={styles.reqText} numberOfLines={1}>{s.seatNo} 号麦：{s.userName}</Text>
              <Pressable style={styles.stripBtn} disabled={mic.busy} onPress={() => mic.end(s.id)}>
                <Text style={styles.stripBtnText}>结束连麦</Text>
              </Pressable>
            </View>
          ))}
        </>
      )}
    </View>
  );

  const callResumeRow = callPeer ? (
    <View style={styles.reqRow}>
      <Text style={styles.reqText} numberOfLines={1}>正在与 {callPeer.name} 私密通话</Text>
      <Pressable style={[styles.stripBtn, styles.stripBtnPrimary]} onPress={() => setCallMinimized(false)}>
        <Text style={styles.stripBtnText}>返回通话</Text>
      </Pressable>
      <Pressable style={styles.stripBtn} disabled={pv.acting} onPress={callPeer.hangup}>
        <Text style={styles.stripBtnTextDanger}>挂断</Text>
      </Pressable>
    </View>
  ) : null;

  const callSheet = (
    <View>
      {pv.error ? <Text style={styles.sheetError}>{pv.error}</Text> : null}
      {callResumeRow}
      {pv.view?.isOwner ? (
        <>
          {pv.inCall ? null : pv.pending.map((p) => (
            <View key={p.id} style={styles.reqRow}>
              <Text style={styles.reqText} numberOfLines={1}>{p.userName} 请求与你私密通话</Text>
              <Pressable style={[styles.stripBtn, styles.stripBtnPrimary]} disabled={pv.acting} onPress={() => pv.approve(p.id, true)}>
                <Text style={styles.stripBtnText}>接通</Text>
              </Pressable>
              <Pressable style={styles.stripBtn} disabled={pv.acting} onPress={() => pv.approve(p.id, false)}>
                <Text style={styles.stripBtnText}>拒绝</Text>
              </Pressable>
            </View>
          ))}
          {pv.pending.length === 0 && !pv.inCall ? <Text style={styles.sheetHint}>暂无私密通话申请</Text> : null}
        </>
      ) : (
        <>
          {pv.myPending && (
            <View style={styles.reqRow}>
              <Text style={styles.reqText} numberOfLines={1}>等待主播接通…（取消全额退款）</Text>
              <Pressable style={styles.stripBtn} disabled={pv.acting} onPress={() => pv.end(pv.myPending!.callId)}>
                <Text style={styles.stripBtnText}>取消申请</Text>
              </Pressable>
            </View>
          )}
          {pv.inCall || pv.myPending ? null : hostBusyLeft != null ? (
            <View style={styles.empty}>
              <Text style={styles.emptyIcon}>📵</Text>
              <Text style={styles.emptyText}>主播正在私密通话中</Text>
              <Text style={styles.sheetHint}>还要等约 {mmss(hostBusyLeft)}，结束后可以发起</Text>
            </View>
          ) : (
            <>
              <View style={styles.pkgGrid}>
                {(pv.view?.packages ?? []).map((p, i) => (
                  <Pressable
                    key={i}
                    style={[styles.pkg, callPkg === i && styles.pkgActive]}
                    onPress={() => setCallPkg(i)}
                  >
                    <Text style={styles.pkgMin}>{p.minutes} 分钟</Text>
                    <Text style={styles.pkgCoins}>{p.coins} 币</Text>
                  </Pressable>
                ))}
              </View>
              <View style={styles.rowWrap}>
                <Pressable
                  style={[styles.switch, pv.devices.mic && styles.switchOn]}
                  onPress={() => pv.setDevices({ mic: !pv.devices.mic })}
                  accessibilityRole="switch"
                  accessibilityState={{ checked: pv.devices.mic }}
                >
                  <Text style={styles.switchText}>{pv.devices.mic ? "🎤 开麦" : "🔇 不开麦"}</Text>
                </Pressable>
                <Pressable
                  style={[styles.switch, pv.devices.camera && styles.switchOn]}
                  onPress={() => pv.setDevices({ camera: !pv.devices.camera })}
                  accessibilityRole="switch"
                  accessibilityState={{ checked: pv.devices.camera }}
                >
                  <Text style={styles.switchText}>{pv.devices.camera ? "📷 开摄像头" : "🚫 不开摄像头"}</Text>
                </Pressable>
              </View>
              <Pressable
                style={[styles.btn, styles.btnPrimary, pv.acting && styles.disabled]}
                disabled={pv.acting}
                onPress={() => pv.apply(callPkg)}
              >
                <Text style={styles.btnText}>{pv.acting ? "发起中…" : "发起私密通话"}</Text>
              </Pressable>
              <Text style={styles.sheetHint}>
                接通后进入全屏通话页，只有你和主播能看到彼此的画面；通话中随时可以关掉麦克风或摄像头。
              </Text>
            </>
          )}
        </>
      )}
    </View>
  );

  const interactSheet = (
    <View>
      <View style={styles.tabs}>
        <Pressable style={[styles.tab, interactTab === "redpacket" && styles.tabActive]} onPress={() => setInteractTab("redpacket")}>
          <Text style={[styles.tabText, interactTab === "redpacket" && styles.tabTextActive]}>🧧 红包</Text>
          {claimableRedpackets > 0 ? <Text style={styles.tabBadge}>{claimableRedpackets}</Text> : null}
        </Pressable>
        <Pressable style={[styles.tab, interactTab === "lottery" && styles.tabActive]} onPress={() => setInteractTab("lottery")}>
          <Text style={[styles.tabText, interactTab === "lottery" && styles.tabTextActive]}>🎁 抽奖</Text>
        </Pressable>
      </View>

      {interactTab === "redpacket" ? (
        <>
          {redpackets.length === 0 ? (
            <Text style={styles.sheetHint}>暂无红包，发一个活跃气氛吧</Text>
          ) : (
            redpackets.map(renderRedpacketRow)
          )}
          {user ? (
            <>
              <View style={styles.formRow}>
                <TextInput style={styles.input} keyboardType="number-pad" value={rpTotal} onChangeText={setRpTotal} placeholder="总金额" placeholderTextColor="#64748b" />
                <TextInput style={styles.input} keyboardType="number-pad" value={rpCount} onChangeText={setRpCount} placeholder="个数" placeholderTextColor="#64748b" />
                <Pressable style={styles.switch} onPress={() => setRpMode((m) => (m === "random" ? "equal" : "random"))}>
                  <Text style={styles.switchText}>{rpMode === "random" ? "拼手气" : "均分"}</Text>
                </Pressable>
                <Pressable style={[styles.btn, styles.btnAccent, rpBusy && styles.disabled]} disabled={rpBusy} onPress={() => void createRedpacket()}>
                  <Text style={styles.btnText}>{rpBusy ? "发送中…" : "发红包"}</Text>
                </Pressable>
              </View>
              <Text style={styles.sheetHint}>金额 1-99999 币 · 个数 1-100 · 24 小时有效</Text>
            </>
          ) : null}
        </>
      ) : (
        <>
          {lottery ? (
            <>
              <Text style={styles.ltTitle}>{lottery.title}</Text>
              <Text style={styles.sheetHint}>
                {lottery.drawn ? `已开奖 · 中奖 ${lottery.winnerCount} 人` : `⏳ 剩余 ${lotteryLeftSec}s · 中奖 ${lottery.winnerCount} 人 · 👥 ${lottery.participants} 人参与`}
              </Text>
              {lottery.winners && lottery.winners.length > 0 ? <Text style={styles.ltWinners}>🎉 中奖：{lottery.winners.join("、")}</Text> : null}
              <View style={styles.rowWrap}>
                {!lottery.drawn && user ? (
                  <Pressable style={[styles.btn, styles.btnPrimary, styles.btnSm]} onPress={() => void joinLottery(lottery.id)}>
                    <Text style={styles.btnText}>参与</Text>
                  </Pressable>
                ) : null}
                {!lottery.drawn && isOwner ? (
                  <Pressable style={[styles.btn, styles.btnAccent, styles.btnSm, ltBusy && styles.disabled]} disabled={ltBusy} onPress={() => void drawLottery(lottery.id)}>
                    <Text style={styles.btnText}>{ltBusy ? "开奖中…" : "开奖"}</Text>
                  </Pressable>
                ) : null}
              </View>
            </>
          ) : (
            <Text style={styles.sheetHint}>暂无进行中的抽奖</Text>
          )}
          {isOwner ? (
            <>
              <View style={styles.formRow}>
                <TextInput style={[styles.input, { flex: 2 }]} value={ltTitle} onChangeText={setLtTitle} placeholder="抽奖标题" placeholderTextColor="#64748b" />
                <TextInput style={styles.input} keyboardType="number-pad" value={ltWinners} onChangeText={setLtWinners} placeholder="人数" placeholderTextColor="#64748b" />
                <TextInput style={styles.input} keyboardType="number-pad" value={ltDuration} onChangeText={setLtDuration} placeholder="秒" placeholderTextColor="#64748b" />
              </View>
              <Pressable style={[styles.btn, styles.btnAccent, ltBusy && styles.disabled]} disabled={ltBusy} onPress={() => void createLottery()}>
                <Text style={styles.btnText}>{ltBusy ? "发起中…" : "发起抽奖（奖品：免费连麦 ×1）"}</Text>
              </Pressable>
              {lotteryStatus ? (
                <Text style={styles.sheetHint}>
                  {lotteryStatus.freeLeft > 0
                    ? `今日免费 ${lotteryStatus.freeLeft}/${lotteryStatus.dailyFree} 次，用完后每次 ${lotteryStatus.price} 币`
                    : `今日免费次数已用完，下次发起需 ${lotteryStatus.price} 币`}
                </Text>
              ) : null}
            </>
          ) : null}
        </>
      )}
    </View>
  );

  // 根节点是 Animated.View：大档礼物的「屏幕震动」位移绑在它上面，整页跟着抖
  return (
    <Animated.View
      style={[
        styles.wrap,
        { paddingBottom: insets.bottom, transform: [{ translateX: giftFxShake.x }, { translateY: giftFxShake.y }] },
      ]}
    >
      {callScreen}

      {/* 播放器 */}
      <View style={styles.playerArea}>
        {isFlvRoom && !odUrl ? (
          // FLV 频道：按需转推启动中 / 失败提示（转推就绪前不黑屏）
          <View style={[styles.playerArea, styles.center, styles.playerBlack]}>
            <Text style={{ color: "#ddd", fontSize: 14, textAlign: "center", lineHeight: 22 }}>
              {odError || "频道启动中，请稍候（首次进入约需数秒）…"}
            </Text>
          </View>
        ) : (
          <WhepPlayer
            // redirect 内容源房（外部拉流/B站/TVBox）跳过 WHEP 直接 HLS
            // 平台自己的流地址带播放凭据（流地址本身不鉴权，凭据才是钥匙）；第三方直链原样
            whepUrl={room.roomType === "redirect" ? undefined : withPlayToken(normalizeWhep(room.whepUrl), playSid)}
            hlsUrl={
              // 自己开播的房间、按需转推的输出：确定是平台的流，服务端拼的主机名和 App 里填的对不上也照样能看；
              // 导入频道的地址走通用判断（旧版服务端下发的可能是第三方直链，凭据不能带给别人）
              room.roomType === "redirect" && !(isFlvRoom && odUrl)
                ? withPlayToken(normalizeMediaUrl(room.playbackUrl), playSid)
                : platformStreamUrl(normalizeMediaUrl(isFlvRoom && odUrl ? odUrl : room.playbackUrl), playSid)
            }
            live={room.status === "active"}
            // 被拦停（试看到期 / 余额不足）：播放器主动断流，而不是只盖一层付费墙
            blocked={paywall !== null}
            onTransport={setTransport}
          />
        )}
        {/* 链路角标 */}
        {transport ? (
          <View style={[styles.transportBadge, transport === "webrtc" ? styles.transportWebrtc : styles.transportHls]}>
            <Text style={styles.transportText}>{transport === "webrtc" ? "⚡ 低延迟" : "流畅"}</Text>
          </View>
        ) : null}
        {/* 全站试看倒计时（服务端按账号在所有直播间累计） */}
        {trialLeft !== null && !paywall ? (
          <View style={styles.trialBadge}>
            <Text style={styles.trialText}>全站试看 {mmss(trialLeft)}</Text>
          </View>
        ) : null}
        {/* 连麦画面小窗 */}
        {micSeats.length > 0 && !paywall ? (
          <View style={styles.pipRow}>
            {micSeats.map((s) => (
              <View key={s.id} style={styles.pip}>
                <WhepPlayer
                  whepUrl={withPlayToken(normalizeStreamUrl(s.whepUrl), playSid)}
                  hlsUrl={platformStreamUrl(normalizeStreamUrl(s.playbackUrl), playSid)}
                  live
                  controls={false}
                  style={styles.pipVideo}
                />
                <Text style={styles.pipName} numberOfLines={1}>{s.userName}</Text>
              </View>
            ))}
          </View>
        ) : null}
        {/* 付费墙：覆盖播放器 */}
        {paywall ? (
          <PaywallOverlay
            kind={paywall}
            vipPriceCoins={vip?.priceCoins}
            vipDurationHours={vip?.durationHours}
            vipTiers={vipTiers}
            pricePerMinCoins={room.pricePerMinCoins}
            busy={payBusy}
            message={payMsg}
            onPurchase={() => void buyVip()}
            onRecharge={goRecharge}
            onExit={onBack}
          />
        ) : null}
      </View>

      {/* 信息条：标题 · 状态 · 人数 · 返回 */}
      <View style={styles.head}>
        <View style={{ flex: 1 }}>
          <Text style={styles.title} numberOfLines={1}>
            {room.title}
            <Text style={styles.titleStatus}> {room.status === "active" ? "🔴 直播中" : "未开播"}</Text>
          </Text>
          <Text style={styles.meta} numberOfLines={1}>
            {room.viewerCount ?? 0} 人在看
            {room.isPaid && room.pricePerMinCoins !== undefined ? ` · 💰${room.pricePerMinCoins}币/分钟` : ""}
            {coins !== null ? ` · 余额 ${coins} 币` : ""}
          </Text>
        </View>
        <Pressable onPress={onBack} hitSlop={8}>
          <Text style={styles.backText}>返回</Text>
        </Pressable>
      </View>
      {room.announcement ? (
        <Text style={styles.announce} numberOfLines={1}>📢 {room.announcement}</Text>
      ) : null}
      {error ? (
        <Pressable style={styles.errorBar} onPress={() => setError("")}>
          <Text style={styles.errorText} numberOfLines={2}>{error}</Text>
          <Text style={styles.errorClose}>✕</Text>
        </Pressable>
      ) : null}

      {/* 状态条 */}
      {strips}

      {/* 弹幕区 */}
      <ScrollView
        ref={chatRef}
        style={styles.chat}
        contentContainerStyle={styles.chatContent}
        keyboardShouldPersistTaps="handled"
        // 记下弹幕区的顶：礼物的大横幅固定在那儿，盖不到上面的返回键
        onLayout={(e) => setChatTop(e.nativeEvent.layout.y)}
        onScroll={(e) => {
          const { layoutMeasurement, contentOffset, contentSize } = e.nativeEvent;
          nearBottomRef.current =
            layoutMeasurement.height + contentOffset.y >= contentSize.height - 80;
        }}
        scrollEventThrottle={200}
      >
        {messages.length === 0 ? (
          <Text style={styles.chatEmpty}>还没有弹幕，发一条吧</Text>
        ) : (
          messages.map((m) => {
            // 进场消息按 effectTier 渲染：0=灰字 1=银条 2=金条 3=金条+顶部横幅
            const tier = m.entry ? (m.effectTier ?? 0) : undefined;
            const es = m.entry ? entryStyles(tier) : null;
            if (es) {
              return (
                <View key={m.id} style={[styles.entryBar, es.box]}>
                  <Text style={[styles.entryText, es.text]} numberOfLines={1}>
                    {es.badge ? `${es.badge} ` : ""}
                    {m.levelBadge ? `${m.levelBadge} ` : ""}
                    {m.name} 进入直播间
                  </Text>
                </View>
              );
            }
            if (m.entry) {
              return (
                <Text key={m.id} style={styles.msgEntry} numberOfLines={1}>
                  {m.levelBadge ? `${m.levelBadge} ` : ""}
                  {m.name} 进入直播间
                </Text>
              );
            }
            // 房主 / 房管 / 管理员点（或长按）弹幕：弹管理面板。其余照旧是纯文本，不可点
            const target = m as ChatMessage;
            if (canModerate && canActOn(target)) {
              return (
                <Pressable
                  key={m.id}
                  onPress={() => openModeration(target)}
                  onLongPress={() => openModeration(target)}
                  style={({ pressed }) => (pressed ? styles.msgPressed : null)}
                  accessibilityRole="button"
                  accessibilityLabel={`管理 ${m.name}`}
                >
                  <Text style={styles.msg}>
                    <Text style={styles.msgName}>{m.name}：</Text>
                    {m.content}
                  </Text>
                </Pressable>
              );
            }
            const isGift = m.id.startsWith("gift_");
            return (
              <Text key={m.id} style={isGift ? styles.msgGift : styles.msg}>
                <Text style={isGift ? styles.msgGiftName : styles.msgName}>{m.name}：</Text>
                {m.content}
              </Text>
            );
          })
        )}
      </ScrollView>

      {/* 弹幕输入（观看房没有） */}
      {!viewOnly ? (
        <View style={styles.bar}>
          <TextInput
            style={styles.input}
            placeholder="发条弹幕…"
            placeholderTextColor="#64748b"
            value={text}
            onChangeText={setText}
            onSubmitEditing={() => void sendDanmaku()}
            returnKeyType="send"
          />
          <Pressable style={styles.sendBtn} onPress={() => void sendDanmaku()}>
            <Text style={styles.sendText}>发送</Text>
          </Pressable>
        </View>
      ) : null}

      {/* 功能入口：礼物 / 连麦 / 私密通话 / 互动 */}
      <View style={styles.tools}>
        {!isSuperAdmin && gifts.length > 0 ? (
          <ToolButton icon="🎁" label="礼物" active={sheet === "gift"} onPress={() => setSheet("gift")} />
        ) : null}
        {showMic ? (
          <ToolButton icon="🎙️" label="连麦" badge={micPendingCount} active={sheet === "mic"} onPress={() => setSheet("mic")} />
        ) : null}
        {showCall ? (
          <ToolButton icon="📞" label="私密通话" badge={pv.inCall ? 0 : pv.pending.length} dot={pv.inCall || !!pv.myPending} active={sheet === "call"} onPress={() => setSheet("call")} />
        ) : null}
        {!isSuperAdmin ? (
          <ToolButton icon="🧧" label="互动" badge={interactBadge} active={sheet === "interact"} onPress={() => setSheet("interact")} />
        ) : null}
      </View>

      {/* 底部弹层：同一时间只开一个 */}
      <BottomSheet visible={sheet === "gift"} title="🎁 礼物" onClose={closeSheet}>
        {sheetToast}
        <Text style={styles.sheetHint}>点一下直接送出 1 个{coins !== null ? ` · 余额 ${coins} 币` : ""}</Text>
        <View style={styles.giftGrid}>
          {gifts.map((g) => (
            <Pressable key={g.id} style={styles.gift} onPress={() => void sendGift(g)}>
              {giftIconUri(g.icon) ? (
                <Image source={{ uri: giftIconUri(g.icon)! }} style={styles.giftIcon} />
              ) : (
                <Text style={styles.giftEmoji}>{giftEmoji(g.id, g.icon)}</Text>
              )}
              <Text style={styles.giftName} numberOfLines={1}>{g.name}</Text>
              <Text style={styles.giftPrice}>{g.price} 币</Text>
            </Pressable>
          ))}
        </View>
      </BottomSheet>
      <BottomSheet visible={sheet === "mic"} title="🎙️ 连麦" onClose={closeSheet}>
        {sheetToast}
        {micSheet}
      </BottomSheet>
      <BottomSheet visible={sheet === "call"} title="📞 私密通话" onClose={closeSheet}>
        {sheetToast}
        {callSheet}
      </BottomSheet>
      <BottomSheet visible={sheet === "interact"} title="红包与抽奖" onClose={closeSheet}>
        {sheetToast}
        {interactSheet}
      </BottomSheet>

      {/* 房管操作：点弹幕弹出（禁言 / 踢出 / 拉黑） */}
      <BottomSheet
        visible={sheet === "moderate"}
        title={`🛡️ 管理 ${modTarget?.name ?? ""}`}
        onClose={closeSheet}
      >
        {sheetToast}
        <Text style={styles.sheetHint}>禁言后对方不能在本房间发弹幕（只影响这个直播间）</Text>
        <View style={styles.rowWrap}>
          {MUTE_CHOICES.map((c) => (
            <Pressable
              key={c.label}
              style={[styles.modChip, modBusy && styles.disabled]}
              disabled={modBusy}
              onPress={() => void moderate("mute", c.sec)}
            >
              <Text style={styles.modChipText}>🔇 禁言 {c.label}</Text>
            </Pressable>
          ))}
        </View>
        <Pressable
          style={[styles.btn, styles.btnModKick, modBusy && styles.disabled]}
          disabled={modBusy}
          onPress={() => void moderate("kick")}
        >
          <Text style={styles.btnText}>{modBusy ? "处理中…" : "🚪 踢出直播间"}</Text>
        </Pressable>
        <Text style={[styles.sheetHint, { marginTop: 6 }]}>踢出后 {Math.round(KICK_DURATION_SEC / 60)} 分钟内不能再进</Text>
        <Pressable
          style={[styles.btn, styles.btnModBlock, modBusy && styles.disabled]}
          disabled={modBusy}
          onPress={confirmBlacklist}
        >
          <Text style={styles.btnText}>⛔ 拉黑（永久禁止进入本直播间）</Text>
        </Pressable>
      </BottomSheet>

      {/* 提示画在页面上：面板已经收起时（房管操作成功后）弹层里那一份看不见，这里补一份 */}
      {sheet === null ? <View pointerEvents="none" style={styles.pageToast}>{sheetToast}</View> : null}

      {/* 礼物特效覆盖层：zIndex / elevation 压过其它兄弟节点（含进场横幅），盖在整个直播间上面；不接触摸，挡不到任何按钮 */}
      <GiftFxOverlay ref={giftFxRef} bannerTop={chatTop + 10} />

      {/* tier3 进场横幅：顶部 slide-down，3s 后移除 */}
      {banner ? (
        <Animated.View
          pointerEvents="none"
          style={[
            styles.entryBannerWrap,
            {
              transform: [{ translateY: bannerAnim.interpolate({ inputRange: [0, 1], outputRange: [-80, 0] }) }],
              opacity: bannerAnim,
            },
          ]}
        >
          <View style={styles.entryBanner}>
            <Text style={styles.entryBannerText}>
              👑 {banner.levelBadge ? `${banner.levelBadge} ` : ""}
              {banner.name} 进入直播间
            </Text>
          </View>
        </Animated.View>
      ) : null}
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  wrap: { flex: 1, backgroundColor: "#0b0f17" },
  center: { alignItems: "center", justifyContent: "center", padding: 20 },
  /* 播放器 */
  playerArea: { width: "100%", aspectRatio: 16 / 9, backgroundColor: "#000" },
  playerBlack: { backgroundColor: "#111" },
  transportBadge: { position: "absolute", top: 8, right: 10, paddingHorizontal: 8, paddingVertical: 3, borderRadius: 999, zIndex: 5 },
  transportWebrtc: { backgroundColor: "rgba(34,197,94,.85)" },
  transportHls: { backgroundColor: "rgba(0,0,0,.55)" },
  transportText: { color: "#fff", fontSize: 11, fontWeight: "600" },
  trialBadge: { position: "absolute", top: 8, left: 10, backgroundColor: "rgba(217,119,6,.85)", paddingHorizontal: 8, paddingVertical: 3, borderRadius: 999, zIndex: 5 },
  trialText: { color: "#fff", fontSize: 11, fontWeight: "600" },
  pipRow: { position: "absolute", right: 8, bottom: 8, flexDirection: "row", gap: 6, zIndex: 6 },
  pip: { width: 104, borderRadius: 10, overflow: "hidden", backgroundColor: "#000", borderWidth: 1, borderColor: "rgba(148,163,184,.35)" },
  pipVideo: { width: "100%" },
  pipName: { color: "#e5e7eb", fontSize: 10, paddingHorizontal: 5, paddingVertical: 2, backgroundColor: "rgba(0,0,0,.55)" },
  /* 信息条 */
  head: { flexDirection: "row", alignItems: "center", paddingHorizontal: 12, paddingTop: 10, paddingBottom: 2 },
  title: { color: "#f1f5f9", fontSize: 15, fontWeight: "700" },
  titleStatus: { color: "#f87171", fontSize: 12, fontWeight: "600" },
  meta: { color: "#8b97a8", fontSize: 12, marginTop: 2 },
  backText: { color: "#60a5fa", fontSize: 14 },
  announce: { color: "#94a3b8", fontSize: 12, paddingHorizontal: 12, paddingTop: 2 },
  errorBar: { flexDirection: "row", alignItems: "center", marginHorizontal: 12, marginTop: 6, paddingHorizontal: 10, paddingVertical: 6, borderRadius: 8, backgroundColor: "rgba(248,113,113,.12)", borderWidth: 1, borderColor: "rgba(248,113,113,.35)" },
  errorText: { color: "#fca5a5", fontSize: 12, flex: 1 },
  errorClose: { color: "#fca5a5", fontSize: 12, paddingHorizontal: 6 },
  /* 状态条 */
  strip: {
    flexDirection: "row",
    alignItems: "center",
    marginHorizontal: 10,
    marginTop: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    borderRadius: 12,
    backgroundColor: "#141a24",
    borderWidth: 1,
    borderColor: "#26314a",
    gap: 8,
  },
  stripBusy: { borderColor: "rgba(94,92,230,.55)" },
  stripRequest: { borderColor: "rgba(10,132,255,.55)" },
  stripIcon: { fontSize: 18 },
  stripBody: { flex: 1 },
  stripTitle: { color: "#f1f5f9", fontSize: 13, fontWeight: "700" },
  stripSub: { color: "#94a3b8", fontSize: 11, marginTop: 1 },
  stripBtn: { paddingHorizontal: 10, paddingVertical: 6, borderRadius: 999, borderWidth: 1, borderColor: "#475569" },
  stripBtnText: { color: "#e2e8f0", fontSize: 12, fontWeight: "600" },
  stripBtnDanger: { borderColor: "rgba(255,69,58,.6)" },
  stripBtnPrimary: { backgroundColor: "#2563eb", borderColor: "#2563eb" },
  stripBtnTextDanger: { color: "#ff6b6b", fontSize: 12, fontWeight: "600" },
  /* 弹幕 */
  chat: { flex: 1 },
  chatContent: { paddingHorizontal: 12, paddingTop: 6, paddingBottom: 8 },
  chatEmpty: { color: "#475569", fontSize: 12 },
  msg: { color: "#cbd5e1", fontSize: 13, marginBottom: 5 },
  msgName: { color: "#60a5fa" },
  /** 房管按下一条弹幕时的高亮（面板从这条上弹出来） */
  msgPressed: { backgroundColor: "rgba(10,132,255,.16)", borderRadius: 6 },
  msgGift: { color: "#fbbf24", fontSize: 12, marginBottom: 5 },
  msgGiftName: { color: "#f59e0b" },
  msgEntry: { color: "#64748b", fontSize: 12, marginBottom: 4 },
  entryBar: { alignSelf: "flex-start", maxWidth: "100%", borderRadius: 8, paddingHorizontal: 10, paddingVertical: 5, marginBottom: 4, borderWidth: 1 },
  entryText: { fontSize: 13, fontWeight: "600" },
  entrySilver: { backgroundColor: "#c0c0c022", borderColor: "#c0c0c0aa" },
  entrySilverText: { color: "#e2e8f0" },
  entryGold: { backgroundColor: "#f59e0b33", borderColor: "#f59e0b" },
  entryGoldText: { color: "#fbbf24" },
  entryBannerWrap: { position: "absolute", top: 0, left: 0, right: 0, alignItems: "center", zIndex: 50, elevation: 50 },
  entryBanner: { marginTop: 8, marginHorizontal: 16, paddingHorizontal: 16, paddingVertical: 10, borderRadius: 12, backgroundColor: "#f59e0b33", borderWidth: 1, borderColor: "#f59e0b" },
  entryBannerText: { color: "#fbbf24", fontSize: 16, fontWeight: "700" },
  /* 输入栏 */
  bar: { flexDirection: "row", alignItems: "center", paddingHorizontal: 10, paddingTop: 6, gap: 8 },
  input: { flex: 1, backgroundColor: "#141a24", borderRadius: 20, paddingHorizontal: 14, paddingVertical: 9, color: "#fff" },
  sendBtn: { backgroundColor: "#2563eb", borderRadius: 18, paddingHorizontal: 16, paddingVertical: 9 },
  sendText: { color: "#fff", fontWeight: "600" },
  /* 功能入口 */
  tools: { flexDirection: "row", paddingHorizontal: 8, paddingTop: 6 },
  /* 弹层内容 */
  sheetError: { color: "#ff6b6b", fontSize: 12, marginBottom: 8 },
  sheetHint: { color: "#8b97a8", fontSize: 12, lineHeight: 17, marginBottom: 10 },
  empty: { alignItems: "center", paddingVertical: 14 },
  emptyIcon: { fontSize: 30 },
  emptyText: { color: "#e2e8f0", fontSize: 14, fontWeight: "600", marginTop: 6, marginBottom: 4 },
  rowBetween: { flexDirection: "row", alignItems: "center", gap: 10 },
  rowWrap: { flexDirection: "row", flexWrap: "wrap", gap: 10, marginBottom: 12 },
  btn: { backgroundColor: "#2563eb", borderRadius: 12, paddingVertical: 12, alignItems: "center", marginTop: 4 },
  btnPrimary: { backgroundColor: "#2563eb" },
  btnAccent: { backgroundColor: "#f59e0b" },
  btnSm: { flex: 1, paddingVertical: 10 },
  btnText: { color: "#fff", fontWeight: "700", fontSize: 14 },
  disabled: { opacity: 0.5 },
  /* 礼物 */
  giftGrid: { flexDirection: "row", flexWrap: "wrap", gap: 10 },
  gift: { width: "22%", alignItems: "center", paddingVertical: 10, borderRadius: 12, backgroundColor: "rgba(148,163,184,.07)" },
  giftIcon: { width: 28, height: 28 },
  giftEmoji: { fontSize: 26 },
  giftName: { color: "#e2e8f0", fontSize: 11, marginTop: 4 },
  giftPrice: { color: "#f59e0b", fontSize: 11 },
  /* 连麦 */
  seatRow: { flexDirection: "row", flexWrap: "wrap", gap: 8, marginBottom: 8 },
  seat: { width: "30%", paddingVertical: 10, borderRadius: 10, backgroundColor: "rgba(148,163,184,.10)", borderWidth: 1, borderColor: "#334155", alignItems: "center" },
  seatTaken: { backgroundColor: "rgba(34,197,94,.14)", borderColor: "#22c55e" },
  seatMine: { backgroundColor: "rgba(37,99,235,.25)", borderColor: "#2563eb" },
  seatIcon: { fontSize: 18 },
  seatName: { color: "#cbd5e1", fontSize: 11, marginTop: 4 },
  reqRow: { flexDirection: "row", alignItems: "center", gap: 8, padding: 10, borderRadius: 12, backgroundColor: "rgba(148,163,184,.07)", marginBottom: 8 },
  reqText: { flex: 1, color: "#e2e8f0", fontSize: 13 },
  /* 私密通话 */
  pkgGrid: { flexDirection: "row", flexWrap: "wrap", gap: 8, marginBottom: 12 },
  pkg: { width: "47%", paddingVertical: 10, paddingHorizontal: 12, borderRadius: 12, backgroundColor: "rgba(148,163,184,.07)", borderWidth: 1, borderColor: "#334155" },
  pkgActive: { borderColor: "#0a84ff", backgroundColor: "rgba(10,132,255,.14)" },
  pkgMin: { color: "#f1f5f9", fontSize: 15, fontWeight: "700" },
  pkgCoins: { color: "#ffd60a", fontSize: 12, fontWeight: "700", marginTop: 2 },
  switch: { flexDirection: "row", alignItems: "center", paddingHorizontal: 14, paddingVertical: 8, borderRadius: 999, borderWidth: 1, borderColor: "#334155", backgroundColor: "rgba(148,163,184,.06)" },
  switchOn: { borderColor: "rgba(48,209,88,.5)" },
  switchText: { color: "#cbd5e1", fontSize: 13 },
  /* 互动 */
  tabs: { flexDirection: "row", gap: 8, marginBottom: 12 },
  tab: { flexDirection: "row", alignItems: "center", paddingHorizontal: 14, paddingVertical: 7, borderRadius: 999, borderWidth: 1, borderColor: "#334155" },
  tabActive: { borderColor: "#f59e0b", backgroundColor: "rgba(245,158,11,.12)" },
  tabText: { color: "#94a3b8", fontSize: 13, fontWeight: "600" },
  tabTextActive: { color: "#fbbf24" },
  tabBadge: { marginLeft: 6, minWidth: 17, height: 17, paddingHorizontal: 4, borderRadius: 9, backgroundColor: "#ff453a", color: "#fff", fontSize: 10, fontWeight: "700", lineHeight: 17, textAlign: "center", overflow: "hidden" },
  rpRow: { flexDirection: "row", alignItems: "center", paddingVertical: 8, gap: 10 },
  rpRowDone: { opacity: 0.45 },
  rpIcon: { fontSize: 22 },
  rpTitle: { color: "#f1f5f9", fontSize: 14, fontWeight: "600" },
  rpMeta: { color: "#8b97a8", fontSize: 11, fontWeight: "400" },
  rpProgressBg: { height: 4, borderRadius: 2, backgroundColor: "rgba(148,163,184,.18)", marginTop: 6, overflow: "hidden" },
  rpProgressBar: { height: 4, borderRadius: 2, backgroundColor: "#f59e0b" },
  rpClaimBtn: { backgroundColor: "#f59e0b", borderRadius: 8, paddingHorizontal: 14, paddingVertical: 6 },
  rpClaimBtnDone: { backgroundColor: "#334155" },
  rpClaimText: { color: "#1c1206", fontSize: 13, fontWeight: "700" },
  rpClaimTextDone: { color: "#94a3b8" },
  formRow: { flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 8, marginTop: 8 },
  ltTitle: { color: "#f1f5f9", fontSize: 15, fontWeight: "700" },
  ltWinners: { color: "#34d399", fontSize: 13, marginBottom: 8 },
  /* toast */
  sheetToast: { alignSelf: "stretch", alignItems: "center", marginBottom: 8 },
  toastText: { color: "#fff", fontSize: 13, fontWeight: "600", backgroundColor: "rgba(15,23,42,.94)", borderWidth: 1, borderColor: "#22c55e", borderRadius: 999, paddingHorizontal: 18, paddingVertical: 9, overflow: "hidden" },
  toastErr: { borderColor: "rgba(248,113,113,.5)" },
  /** 画在页面上的提示（面板收起后）：贴在弹幕区底部，压在礼物特效上面 */
  pageToast: { position: "absolute", left: 12, right: 12, bottom: 96, zIndex: 70, elevation: 70 },
  /* 房管操作 */
  modChip: { paddingHorizontal: 14, paddingVertical: 9, borderRadius: 999, borderWidth: 1, borderColor: "#334155", backgroundColor: "rgba(148,163,184,.07)" },
  modChipText: { color: "#e2e8f0", fontSize: 13, fontWeight: "600" },
  btnModKick: { backgroundColor: "#2563eb", marginTop: 0 },
  btnModBlock: { backgroundColor: "#dc2626", marginTop: 2 },
  backBtn: { marginTop: 16, padding: 10 },
  kickedIcon: { fontSize: 44, marginBottom: 12 },
  kickedText: { color: "#e5e7eb", fontSize: 15, textAlign: "center", lineHeight: 22, maxWidth: 280 },
});
