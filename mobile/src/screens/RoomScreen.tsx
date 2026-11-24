import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
  FlatList,
  Image,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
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
  type LotteryStatus,
  type MicInfo,
  type RedpacketItem,
  type RoomEntryMessage,
  type RoomListItem,
  type VipStatus,
  type WatchDenyReason,
} from "../api/client";
import { absoluteUrl, normalizeMediaUrl, normalizeWhep, SOCKET_BASE } from "../config";
import { useAuth } from "../auth/AuthContext";
import {
  Animated,
  Easing,
  type StyleProp,
  TextStyle,
  ViewStyle,
} from "react-native";
import WhepPlayer from "../components/WhepPlayer";
import { startWhipPublish, type WhipPublisherHandle } from "../webrtc/whip-publish";
import GiftFxOverlay, { type GiftFxItem } from "../components/GiftFxOverlay";
import { giftEmoji, giftTier } from "../lib/gift-emoji";
import PaywallOverlay from "../components/PaywallOverlay";
import { SITE_TRIAL_SECONDS, needsSiteTrial } from "../utils/watch-access";
import { pvApi, type PvCallView } from "../api/client";

interface Props {
  roomId: string;
  onBack: () => void;
  /** 去充值：跳到「我的」页（现有充值入口），由外层切换 */
  onNeedMe?: () => void;
}

function fmtMMSS(total: number): string {
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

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

export default function RoomScreen({ roomId, onBack, onNeedMe }: Props) {
  const { user } = useAuth();
  const isSuperAdmin = !!user?.isSuperAdmin;
  const [room, setRoom] = useState<RoomListItem | null>(null);
  const [giftFx, setGiftFx] = useState<GiftFxItem | null>(null);
  // ── 1v1 私密视频通话状态 ──
  const [pvView, setPvView] = useState<PvCallView | null>(null);
  const [pvPickerOpen, setPvPickerOpen] = useState(false);
  const [pvBusy, setPvBusy] = useState(false);
  const [pvErr, setPvErr] = useState("");
  const pvPubRef = useRef<WhipPublisherHandle | null>(null);
  const [messages, setMessages] = useState<DanmakuItem[]>([]);
  const [gifts, setGifts] = useState<GiftDef[]>([]);
  const [coins, setCoins] = useState<number | null>(null);
  const [mic, setMic] = useState<MicInfo | null>(null);
  const [micBusy, setMicBusy] = useState(false);
  const [text, setText] = useState("");
  const [error, setError] = useState("");
  const [transport, setTransport] = useState<"webrtc" | "hls" | "">("");
  const [vip, setVip] = useState<VipStatus | null>(null);
  /** vipState 就绪标记：/vip/status 首次返回（或失败）后才启动全站试看计时，避免会员被误拦 */
  const [vipChecked, setVipChecked] = useState(false);
  /** 全站试看倒计时（本房间一次，刷新页面重新计）；null = 不适用（会员/房主/admin/付费房） */
  const [siteTrialLeft, setSiteTrialLeft] = useState<number | null>(null);
  const [paywall, setPaywall] = useState<WatchDenyReason | null>(null);
  const [trialLeft, setTrialLeft] = useState<number | null>(null);
  const [payBusy, setPayBusy] = useState(false);
  const [payMsg, setPayMsg] = useState("");
  const [banner, setBanner] = useState<RoomEntryMessage | null>(null);
  /** 红包/抽奖面板开关（与礼物行同级的图标按钮切换） */
  const [panel, setPanel] = useState<"none" | "redpacket" | "lottery">("none");
  const [redpackets, setRedpackets] = useState<RedpacketItem[]>([]);
  const [lottery, setLottery] = useState<LotteryInfo | null>(null);
  const [lotteryStatus, setLotteryStatus] = useState<LotteryStatus | null>(null);
  /** 抢红包结果 toast（金额 / 错误文案，3s 自动消失） */
  const [rpToast, setRpToast] = useState<{ text: string; ok: boolean } | null>(null);
  const rpToastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** 抽奖倒计时（每秒跳一次，仅面板打开且有活动抽奖时计算） */
  const [lotteryTick, setLotteryTick] = useState(Date.now());
  /** 面板发送表单 */
  const [rpTotal, setRpTotal] = useState("100");
  const [rpCount, setRpCount] = useState("10");
  const [rpMode, setRpMode] = useState<"random" | "equal">("random");
  const [rpBusy, setRpBusy] = useState(false);
  const [ltTitle, setLtTitle] = useState("幸运抽奖");
  const [ltWinners, setLtWinners] = useState("1");
  const [ltDuration, setLtDuration] = useState("60");
  const [ltBusy, setLtBusy] = useState(false);
  const bannerAnim = useRef(new Animated.Value(0)).current;
  const bannerTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const socketRef = useRef<Socket | null>(null);
  const listRef = useRef<FlatList<DanmakuItem>>(null);
  const paywallRef = useRef<WatchDenyReason | null>(null);
  const vipRef = useRef<VipStatus | null>(null);
  vipRef.current = vip;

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
      const [r, history, g, w, m, v] = await Promise.all([
        roomApi.get(roomId),
        danmakuApi.recent(roomId).catch(() => []),
        giftApi.list().catch(() => []),
        walletApi.balance().catch(() => null),
        micApi.list(roomId).catch(() => null),
        vipApi.status().catch(() => null), // VIP 接口未就绪时容错不崩
      ]);
      setRoom(r);
      setMessages(history);
      setGifts(g);
      if (w) setCoins(w.coins);
      setMic(m);
      if (v) setVip(v);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      // vipState 就绪（无论成功/失败）：全站试看计时以此为启动前提
      setVipChecked(true);
    }
  }, [roomId]);

  useEffect(() => {
    void load();

  }, [load]);
  // ── 1v1 私密通话：视图轮询（进房/变化时刷新；normal 房才拉） ──
  const isNormalRoom = room?.roomType !== "redirect";
  useEffect(() => {
    if (!isNormalRoom) { setPvView(null); return; }
    let cancelled = false;
    const pull = () => {
      void pvApi
        .list(roomId)
        .then((r) => {
          if (!cancelled) setPvView(r);
        })
        .catch(() => undefined);
    };
    pull();
    const t = setInterval(pull, 5000);
    return () => {
      cancelled = true;
      clearInterval(t);
    };
  }, [isNormalRoom, roomId]);

  const pvStop = () => {
    pvPubRef.current?.stop();
    pvPubRef.current = null;
  };

  const pvEnd = async () => {
    const callId = pvView?.myCall?.callId ?? pvView?.ownerView?.active?.id;
    if (!callId) return;
    setPvBusy(true);
    try {
      await pvApi.end(callId);
      pvStop();
      await load();
    } catch (e) {
      setPvErr((e as Error).message);
    } finally {
      setPvBusy(false);
    }
  };

  const pvApprove = async (callId: string, ok: boolean) => {
    setPvBusy(true);
    try {
      await pvApi[ok ? "approve" : "reject"](callId);
      await load();
    } catch (e) {
      setPvErr((e as Error).message);
    } finally {
      setPvBusy(false);
    }
  };

  const pvApply = async (packageIndex: number) => {
    setPvBusy(true);
    setPvErr("");
    try {
      await pvApi.apply(roomId, packageIndex, user?.username ?? user?.id);
      // 申请成功：刷新通话视图（myCall 出现为 pending）。此处【不】推流——
      // 服务端鉴权钩子只放行 active 通话的推流，pending 阶段推流必被拒；
      // 主播接通后 status 变 active，由下方 effect 自动启动摄像头推流。
      await pvApi.list(roomId).then(setPvView);
    } catch (e) {
      setPvErr((e as Error).message);
    } finally {
      setPvBusy(false);
      setPvPickerOpen(false);
    }
  };

  // 发起者摄像头推流：仅在本人通话 active 期间启动；挂断/到期/被拒/离开页面即停止并释放
  const pvMyId = pvView?.myCall?.callId;
  const pvMyStatus = pvView?.myCall?.status;
  useEffect(() => {
    if (pvMyStatus !== "active") {
      pvStop();
      return;
    }
    let cancelled = false;
    void (async () => {
      try {
        const pub = await pvApi.publish();
        if (cancelled) return;
        // WHIP 地址是 8889 端口（WebRTC），模拟器/局域网用 normalizeWhep 同款映射
        pvPubRef.current = await startWhipPublish(normalizeWhep(pub.whipUrl) ?? pub.whipUrl);
      } catch (e) {
        if (!cancelled) setPvErr((e as Error).message);
      }
    })();
    return () => {
      cancelled = true;
      pvStop();
    };
    // pvStop 只读写 ref，引用稳定，无需进依赖
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pvMyId, pvMyStatus]);

  // ── 按需转推（redirect 房的 flv/直链源）：App 播放器只支持 HLS，
  // 打开房间时调 play-redirect 触发服务端 ffmpeg 转推，改播平台 HLS 输出。
  const isFlvRoom = /\.flv(\?|$)/i.test(room?.playbackUrl ?? "");
  const [odUrl, setOdUrl] = useState<string | null>(null);
  const [odBusy, setOdBusy] = useState(false);
  const [odError, setOdError] = useState("");
  useEffect(() => {
    if (!room || room.roomType !== "redirect" || !isFlvRoom) return;
    let cancelled = false;
    setOdBusy(true);
    setOdError("");
    roomApi
      .playRedirect(roomId)
      .then((r) => {
        if (!cancelled) setOdUrl(r.playUrl);
      })
      .catch((e: unknown) => {
        if (!cancelled) setOdError((e as Error).message || "转推启动失败");
      })
      .finally(() => {
        if (!cancelled) setOdBusy(false);
      });
    return () => {
      cancelled = true;
    };
  }, [room?.id, room?.roomType, isFlvRoom, roomId]);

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

  /** 面板 toast：抢红包金额/失败文案，3s 自动消失 */
  const showRpToast = useCallback((text: string, ok: boolean) => {
    if (rpToastTimer.current) clearTimeout(rpToastTimer.current);
    setRpToast({ text, ok });
    rpToastTimer.current = setTimeout(() => setRpToast(null), 3000);
  }, []);

  // 抽奖进行中每秒跳一次倒计时（面板打开时才渲染剩余时间）
  useEffect(() => {
    if (panel !== "lottery" || !lottery || lottery.drawn) return;
    const t = setInterval(() => setLotteryTick(Date.now()), 1000);
    return () => clearInterval(t);
  }, [panel, lottery]);

  // 卸载清理 toast 定时器
  useEffect(() => {
    return () => {
      if (rpToastTimer.current) clearTimeout(rpToastTimer.current);
    };
  }, []);

  // 观看心跳：每 10 秒；房主自己（mode=owner）跳过；402 → 弹付费墙并停发心跳（购买成功后由 resumeRef 恢复）
  const resumeHeartbeatRef = useRef<(() => void) | null>(null);
  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setInterval> | null = null;
    let inFlight = false;

    const beat = async () => {
      if (stopped || inFlight || paywallRef.current) return;
      inFlight = true;
      try {
        const hb = await watchHeartbeat(roomId);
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
        if (hb.mode === "owner") {
          setTrialLeft(null);
          return;
        }
        // 服务端持久化 watchedSeconds（退出重进/重登不重置）；优先用它推剩余时间
        const free = vipRef.current?.freeTrialSeconds;
        if (typeof hb.watchedSeconds === "number" && typeof free === "number") {
          setTrialLeft(Math.max(0, free - hb.watchedSeconds));
        } else if (typeof hb.remainingSeconds === "number") {
          setTrialLeft(hb.remainingSeconds);
        }
      } catch {
        /* 心跳失败静默，下个周期重试 */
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
  }, [roomId]);

  // 进出房间 + 弹幕/礼物/在线人数
  useEffect(() => {
    let socket: Socket | null = null;
    let cancelled = false;

    (async () => {
      const token = await loadToken();
      if (cancelled) return;
      socket = io(SOCKET_BASE, {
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
        (m: { fromName: string; giftName: string; count: number; giftId?: string; price?: number }) => {
          setMessages((prev) => [
            ...prev.slice(-199),
            {
              id: `gift_${Date.now()}`,
              name: "系统",
              content: `${m.fromName} 送出 ${m.giftName} ×${m.count}`,
              ts: Date.now(),
            },
          ]);
          // 礼物特效：按档位播放覆盖层（float/drive 单 emoji，fireworks+ 全屏爆发+横幅）
          const total = (m.price ?? 0) * m.count;
          const emoji = giftEmoji(m.giftId ?? "", "");
          const tier = giftTier(total);
          const fxId = `fx_${Date.now()}`;
          setGiftFx({ id: fxId, emoji, fromName: m.fromName, giftName: m.giftName, count: m.count, tier });
          const dur = tier === "epic" || tier === "carteam" ? 3800 : tier === "fireworks" ? 3200 : 2600;
          setTimeout(() => {
            setGiftFx((prev) => (prev && prev.id === fxId ? null : prev));
          }, dur);
        },
      );
      socket.on("mic.updated", () => {
        void micApi.list(roomId).then(setMic).catch(() => undefined);
      });
      socket.on("pv.updated", () => {
        if (room?.roomType !== "redirect") {
          void pvApi
            .list(roomId)
            .then(setPvView)
            .catch(() => undefined);
        }
      });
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
      socket.on("connect_error", (e: Error) => setError(`聊天连接失败：${e.message}`));
    })();

    return () => {
      cancelled = true;
      socket?.emit("leave_room", { roomId });
      socket?.disconnect();
      socketRef.current = null;
    };
  }, [roomId]);

  // 退出直播间清理横幅定时器
  useEffect(() => {
    return () => {
      if (bannerTimer.current) clearTimeout(bannerTimer.current);
    };
  }, []);

  /**
   * 全站试看门禁（本房间一次，刷新页面重新计）：
   * 非会员/游客进任何直播房（普通 active 房 + redirect 源房）试看 180 秒后弹会员遮罩；
   * 会员/房主/admin 不受限；付费房不叠加（走服务端按分钟计费链路）。
   * vipState 缓存 60s：vip 由 /vip/status 拉取（进房一次 + 购买后刷新）。
   */
  const siteTrialApplies =
    !!room && vipChecked && needsSiteTrial(user, room, { active: vip?.active });
  useEffect(() => {
    if (!siteTrialApplies) {
      setSiteTrialLeft(null);
      return;
    }
    setSiteTrialLeft(SITE_TRIAL_SECONDS);
    const t = setInterval(() => {
      setSiteTrialLeft((s) => {
        if (s == null) return null;
        if (s <= 1) {
          clearInterval(t);
          // 标记本地门禁原因：防止服务端心跳（redirect/免费房返回 ok）把遮罩清掉
          paywallRef.current = "site_trial_expired";
          setPaywall((p) => p ?? "site_trial_expired");
          setTrialLeft(null);
          return 0;
        }
        return s - 1;
      });
    }, 1000);
    return () => clearInterval(t);
  }, [siteTrialApplies]);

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

  const micApply = async () => {
    setMicBusy(true);
    setError("");
    try {
      await micApi.apply(roomId);
      const m = await micApi.list(roomId).catch(() => null);
      setMic(m);
      const w = await walletApi.balance().catch(() => null);
      if (w) setCoins(w.coins);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setMicBusy(false);
    }
  };

  const micEnd = async (applicationId: string) => {
    setMicBusy(true);
    try {
      await micApi.end(applicationId);
      const [m, w] = await Promise.all([
        micApi.list(roomId).catch(() => null),
        walletApi.balance().catch(() => null),
      ]);
      setMic(m);
      if (w) setCoins(w.coins);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setMicBusy(false);
    }
  };

  const sendGift = async (gift: GiftDef) => {
    try {
      await giftApi.send(roomId, gift.id, 1);
      const w = await walletApi.balance().catch(() => null);
      if (w) setCoins(w.coins);
    } catch (e) {
      setError((e as Error).message);
    }
  };

  /* ---------------- 红包：抢 / 发（成功后刷新列表 + 余额） ---------------- */

  const claimRedpacket = async (id: string) => {
    try {
      const r = await redpacketApi.claim(id);
      showRpToast(`🎉 抢到 ${r.amount} 币`, true);
    } catch (e) {
      showRpToast((e as Error).message, false);
    } finally {
      loadRedpackets();
      const w = await walletApi.balance().catch(() => null);
      if (w) setCoins(w.coins);
    }
  };

  const createRedpacket = async () => {
    if (rpBusy) return;
    const total = Math.floor(Number(rpTotal));
    const count = Math.floor(Number(rpCount));
    if (!Number.isFinite(total) || total <= 0 || !Number.isFinite(count) || count < 1) {
      showRpToast("请填写有效的金额与个数", false);
      return;
    }
    setRpBusy(true);
    try {
      await redpacketApi.create(roomId, total, count, rpMode);
      showRpToast("🧧 红包已发出", true);
      loadRedpackets();
      const w = await walletApi.balance().catch(() => null);
      if (w) setCoins(w.coins);
    } catch (e) {
      showRpToast((e as Error).message, false);
    } finally {
      setRpBusy(false);
    }
  };

  /* ---------------- 抽奖：参与 / 开奖 / 发起 ---------------- */

  const joinLottery = async (id: string) => {
    try {
      await lotteryApi.join(id);
      showRpToast("✅ 已参与抽奖", true);
    } catch (e) {
      showRpToast((e as Error).message, false);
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
        prev && prev.id === id
          ? { ...prev, drawn: true, winners: r.winnerNames ?? r.winners }
          : prev,
      );
      showRpToast(`🎊 开奖完成：${(r.winnerNames ?? r.winners).join("、") || "无人参与"}`, true);
    } catch (e) {
      showRpToast((e as Error).message, false);
    } finally {
      setLtBusy(false);
    }
  };

  const createLottery = async () => {
    if (ltBusy) return;
    const winnerCount = Math.floor(Number(ltWinners));
    const durationSec = Math.floor(Number(ltDuration));
    if (!Number.isFinite(winnerCount) || winnerCount < 1) {
      showRpToast("中奖人数至少 1 人", false);
      return;
    }
    if (!Number.isFinite(durationSec) || durationSec < 10) {
      showRpToast("倒计时至少 10 秒", false);
      return;
    }
    setLtBusy(true);
    try {
      const r = await lotteryApi.create(roomId, ltTitle.trim() || "幸运抽奖", winnerCount, durationSec);
      showRpToast(r.free ? "🎰 抽奖已发起（今日免费额度内）" : `🎰 已发起（扣 ${r.charged} 币）`, true);
      loadLottery();
      loadLotteryStatus();
    } catch (e) {
      showRpToast((e as Error).message, false);
    } finally {
      setLtBusy(false);
    }
  };

  // 付费墙内购买 VIP：成功 → 解除付费墙并恢复心跳（恢复后立即跳一拍拿新权限）
  const buyVip = async () => {
    setPayBusy(true);
    setPayMsg("");
    try {
      const r = await vipApi.purchase();
      setVip((prev) => ({
        ...(prev ?? {}),
        active: true,
        expiresAt: r?.expiresAt ?? prev?.expiresAt,
      }));
      paywallRef.current = null;
      setPaywall(null);
      setPayMsg("");
      setTrialLeft(null);
      // 会员生效：全站试看计时不再适用，遮罩随之消失
      setSiteTrialLeft(null);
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

  if (!room) {
    return (
      <View style={[styles.wrap, styles.center]}>
        {error ? <Text style={styles.error}>{error}</Text> : <ActivityIndicator color="#60a5fa" />}
        <Pressable onPress={onBack} style={styles.backBtn}>
          <Text style={styles.backText}>返回</Text>
        </Pressable>
      </View>
    );
  }

  /** 内容源观看房：仅观看，隐藏弹幕输入/礼物/连麦入口（与 Web 端一致） */
  const viewOnly = room.roomType === "redirect";

  /** 抽奖剩余秒数（面板打开且活动抽奖未开奖时显示） */
  const lotteryLeftSec =
    panel === "lottery" && lottery && !lottery.drawn
      ? Math.max(0, Math.ceil((lottery.endsAt - lotteryTick) / 1000))
      : 0;
  const isOwner = !!user && user.id === room.ownerId;

  /** 红包面板列表项（可抢状态 = 未过期且未抢完） */
  const renderRedpacketRow = (r: RedpacketItem) => {
    const done = r.expired || r.empty;
    return (
      <View key={r.id} style={[styles.rpRow, done && styles.rpRowDone]}>
        <Text style={styles.rpIcon}>🧧</Text>
        <View style={{ flex: 1 }}>
          <Text style={styles.rpTitle}>
            {r.total} 币
            <Text style={styles.rpMeta}>
              {"  "}
              {r.mode === "random" ? "拼手气" : "均分"} · {r.claimed}/{r.count} 已抢
            </Text>
          </Text>
          <View style={styles.rpProgressBg}>
            <View
              style={[
                styles.rpProgressBar,
                { width: `${Math.min(100, (r.claimed / Math.max(1, r.count)) * 100)}%` as `${number}%` },
              ]}
            />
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

  return (
    <KeyboardAvoidingView
      style={styles.wrap}
      behavior={Platform.OS === "ios" ? "padding" : undefined}
    >
      {/* 礼物特效覆盖层（悬浮在最上层） */}
      <GiftFxOverlay fx={giftFx} />
      <ScrollView contentContainerStyle={{ paddingBottom: 16 }}>
        <View>
          {isFlvRoom && !odUrl ? (
            // FLV 频道：按需转推启动中/失败提示（转推就绪前不黑屏）
            <View
              style={{
                aspectRatio: 16 / 9,
                backgroundColor: "#111",
                alignItems: "center",
                justifyContent: "center",
                padding: 20,
              }}
            >
              <Text style={{ color: "#ddd", fontSize: 14, textAlign: "center", lineHeight: 22 }}>
                {odBusy
                  ? "频道启动中，请稍候（首次进入约需数秒）…"
                  : odError || "频道暂不可播放，请稍后重试"}
              </Text>
            </View>
          ) : (
            <WhepPlayer
              // redirect 内容源房（外部拉流/B站/TVBox）跳过 WHEP 直接 HLS：
              // 外部转码源 WHEP 冷路径首次必失败（白等 1.5s+ 试错）才回落，与 Web 端一致直接 HLS 起播
              // flv 房：走按需转推的平台 HLS 输出（odUrl）；HLS 源直接透传
              whepUrl={room.roomType === "redirect" ? undefined : normalizeWhep(room.whepUrl)}
              hlsUrl={
                isFlvRoom && odUrl ? normalizeMediaUrl(odUrl) : normalizeMediaUrl(room.playbackUrl)
              }
              live={room.status === "active"}
              onTransport={setTransport}
            />
          )}
          {/* 传输方式角标：WebRTC=低延迟，HLS=兼容兜底 */}
          {transport ? (
            <View
              style={[
                styles.transportBadge,
                transport === "webrtc" ? styles.transportWebrtc : styles.transportHls,
              ]}
            >
              <Text style={styles.transportText}>
                {transport === "webrtc" ? "⚡ WebRTC" : "HLS"}
              </Text>
            </View>
          ) : null}
          {/* 试看倒计时（付费房服务端返回了剩余/已看秒数时显示） */}
          {trialLeft !== null && !paywall ? (
            <View style={styles.trialBadge}>
              <Text style={styles.trialText}>试看 {fmtMMSS(trialLeft)}</Text>
            </View>
          ) : null}
          {/* 全站试看角标：非会员在所有直播房（含 redirect 源房）内的 180 秒倒计时 */}
          {siteTrialLeft !== null && siteTrialLeft > 0 && !paywall && trialLeft === null ? (
            <View style={styles.trialBadge}>
              <Text style={styles.trialText}>
                免费试看 {fmtMMSS(siteTrialLeft)}
              </Text>
            </View>
          ) : null}
          {/* 付费墙：覆盖播放器 */}
          {paywall ? (
            <PaywallOverlay
              kind={paywall}
              vipPriceCoins={vip?.priceCoins}
              vipDurationHours={vip?.durationHours}
              pricePerMinCoins={room.pricePerMinCoins}
              busy={payBusy}
              message={payMsg}
              onPurchase={() => void buyVip()}
              onRecharge={goRecharge}
              onExit={onBack}
            />
          ) : null}
        </View>

        <View style={styles.head}>
          <View style={{ flex: 1 }}>
            <Text style={styles.title}>{room.title}</Text>
            <Text style={styles.meta}>
              {room.status === "active" ? "🔴 直播中" : "未开播"} · {room.viewerCount ?? 0} 人在看
              {room.isPaid && room.pricePerMinCoins !== undefined
                ? ` · 💰${room.pricePerMinCoins}币/分钟`
                : " · 免费试看 180 秒 · 开通会员畅看"}
              {coins !== null ? ` · 余额 ${coins} 币` : ""}
            </Text>
          </View>
          <Pressable onPress={onBack}>
            <Text style={styles.backText}>返回</Text>
          </Pressable>
        </View>

        {room.announcement ? (
          <Text style={styles.announce} numberOfLines={2}>
            📢 {room.announcement}
          </Text>
        ) : null}

        {error ? <Text style={styles.error}>{error}</Text> : null}

        {/* 弹幕区 */}
        <View style={styles.chatBox}>
          {messages.length === 0 ? (
            <Text style={styles.empty}>还没有弹幕，发一条吧</Text>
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
              return (
                <Text key={m.id} style={styles.msg}>
                  <Text style={styles.msgName}>{m.name}：</Text>
                  {m.content}
                </Text>
              );
            })
          )}
        </View>

        {/* 付费连麦：麦位 + 申请/下麦（观看房隐藏） */}
        {!viewOnly && mic?.enabled ? (
          <View style={styles.micCard}>
            <Text style={styles.micTitle}>🎙️ 连麦 · {mic.priceCoins} 币 / 次</Text>
            <View style={styles.micSeats}>
              {Array.from({ length: mic.maxSeats }, (_, i) => i + 1).map((n) => {
                const seat = mic.activeSeats.find((x) => x.seatNo === n);
                const mine = seat && mic.myApplication && seat.id === mic.myApplication.id;
                return (
                  <View
                    key={n}
                    style={[
                      styles.micSeat,
                      seat ? (mine ? styles.micSeatMine : styles.micSeatTaken) : null,
                    ]}
                  >
                    <Text style={{ fontSize: 16 }}>{seat ? "🎤" : "＋"}</Text>
                    <Text style={styles.micSeatName} numberOfLines={1}>
                      {seat ? seat.userName : `麦位 ${n}`}
                    </Text>
                  </View>
                );
              })}
            </View>

            {mic.myApplication ? (
              <View style={styles.micRow}>
                <Text style={styles.micStatus}>
                  {mic.myApplication.status === "pending"
                    ? `已付 ${mic.myApplication.priceCoins} 币，等待房主同意…`
                    : `你正在 ${mic.myApplication.seatNo} 号麦位`}
                </Text>
                <Pressable
                  style={styles.micBtnGhost}
                  disabled={micBusy}
                  onPress={() => void micEnd(mic.myApplication!.id)}
                >
                  <Text style={styles.micBtnGhostText}>
                    {mic.myApplication.status === "pending" ? "取消退款" : "下麦"}
                  </Text>
                </Pressable>
              </View>
            ) : mic.isOwner ? (
              <Text style={styles.micStatus}>你是主播，麦位由观众付费申请</Text>
            ) : (
              <Pressable style={styles.micBtn} disabled={micBusy} onPress={() => void micApply()}>
                <Text style={styles.micBtnText}>
                  {micBusy ? "处理中…" : `申请连麦（${mic.priceCoins} 币）`}
                </Text>
              </Pressable>
            )}
          </View>
        ) : null}

        {/* ── 1v1 私密视频通话（normal 房；仅发起者与主播有 UI） ── */}
        {isNormalRoom && (pvView?.pvAvailable || pvView?.myCall) ? (
          <View style={{ backgroundColor: "rgba(127,127,127,0.08)", borderRadius: 12, padding: 12, marginBottom: 12 }}>
            <Text style={{ color: "#fff", fontWeight: "700", marginBottom: 6 }}>📞 私密视频通话（仅你和对方可见）</Text>
            {pvErr ? <Text style={{ color: "#ff6b6b", marginBottom: 6 }}>{pvErr}</Text> : null}

            {/* 主播：审批队列 + 私密画面 */}
            {pvView.isOwner ? (
              <View>
                {pvView.ownerView?.pending.map((p) => (
                  <View key={p.id} style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
                    <Text style={{ color: "#ddd" }}>{p.userName} 申请私密通话</Text>
                    <View style={{ flexDirection: "row", gap: 8 }}>
                      <Pressable style={[styles.micBtn, { paddingVertical: 4, paddingHorizontal: 12, opacity: pvBusy ? 0.6 : 1 }]} disabled={pvBusy} onPress={() => void pvApprove(p.id, true)}>
                        <Text style={styles.micBtnText}>接通</Text>
                      </Pressable>
                      <Pressable style={[styles.micBtn, { paddingVertical: 4, paddingHorizontal: 12, backgroundColor: "#ef4444", opacity: pvBusy ? 0.6 : 1 }]} disabled={pvBusy} onPress={() => void pvApprove(p.id, false)}>
                        <Text style={styles.micBtnText}>拒绝</Text>
                      </Pressable>
                    </View>
                  </View>
                ))}
                {pvView.ownerView?.active?.whepUrl ? (
                  <View>
                    <Text style={{ color: "#ddd", marginBottom: 4 }}>与 {pvView.ownerView!.active!.userName} 私密通话中（仅双方可见）</Text>
                    <WhepPlayer whepUrl={pvView.ownerView!.active!.whepUrl} hlsUrl="" live />
                  </View>
                ) : (
                  pvView.ownerView!.pending.length === 0 ? (
                    <Text style={{ color: "#888" }}>暂无私密通话申请</Text>
                  ) : null
                )}
              </View>
            ) : (
              /* 发起者视角 */
              <View>
                {pvView.myCall ? (
                  <View>
                    <Text style={{ color: "#ddd", marginBottom: 8 }}>
                      {pvView.myCall.status === "active"
                        ? `通话中（${pvView.myCall.minutes} 分钟档）· 到期自动挂断`
                        : "等待主播接通…（取消全额退款）"}
                    </Text>
                    <Pressable style={[styles.micBtn, { opacity: pvBusy ? 0.6 : 1 }]} disabled={pvBusy} onPress={() => void pvEnd()}>
                      <Text style={styles.micBtnText}>{pvView.myCall.status === "active" ? "挂断" : "取消申请"}</Text>
                    </Pressable>
                  </View>
                ) : (
                  <Pressable style={[styles.micBtn, { opacity: pvBusy ? 0.6 : 1 }]} disabled={pvBusy} onPress={() => setPvPickerOpen(true)}>
                    <Text style={styles.micBtnText}>发起私密视频通话</Text>
                  </Pressable>
                )}
              </View>
            )}
          </View>
        ) : null}

        {/* 礼物区（redirect 观看房开放礼物打赏；admin 不送礼物） */}
        {!isSuperAdmin && gifts.length > 0 ? (
          <View style={styles.giftRow}>
            {gifts.map((g) => (
              <Pressable key={g.id} style={styles.gift} onPress={() => sendGift(g)}>
                {absoluteUrl(g.icon) ? (
                  <Image source={{ uri: absoluteUrl(g.icon)! }} style={styles.giftIcon} />
                ) : (
                  <Text style={{ fontSize: 22 }}>{giftEmoji(g.id)}</Text>
                )}
                <Text style={styles.giftName}>{g.name}</Text>
                <Text style={styles.giftPrice}>{g.price} 币</Text>
              </Pressable>
            ))}
          </View>
        ) : null}

        {/* 互动入口行：与礼物行同级（红包🧧 / 抽奖🎁图标）；admin 只看不玩，隐藏入口 */}
        {!viewOnly && !isSuperAdmin ? (
          <View style={styles.interactRow}>
            <Pressable
              style={[styles.interactBtn, panel === "redpacket" && styles.interactBtnActive]}
              onPress={() => setPanel((p) => (p === "redpacket" ? "none" : "redpacket"))}
            >
              <Text style={styles.interactIcon}>🧧</Text>
              <Text style={[styles.interactLabel, panel === "redpacket" && styles.interactLabelActive]}>
                红包
              </Text>
            </Pressable>
            <Pressable
              style={[styles.interactBtn, panel === "lottery" && styles.interactBtnActive]}
              onPress={() => setPanel((p) => (p === "lottery" ? "none" : "lottery"))}
            >
              <Text style={styles.interactIcon}>🎁</Text>
              <Text style={[styles.interactLabel, panel === "lottery" && styles.interactLabelActive]}>
                抽奖
              </Text>
            </Pressable>
          </View>
        ) : null}

        {/* 红包面板 */}
        {!viewOnly && !isSuperAdmin && panel === "redpacket" ? (
          <View style={styles.panelCard}>
            <Text style={styles.panelTitle}>🧧 红包</Text>
            {redpackets.length === 0 ? (
              <Text style={styles.panelEmpty}>暂无红包，发一个活跃气氛吧</Text>
            ) : (
              redpackets.map(renderRedpacketRow)
            )}
            {/* 发红包表单（未登录隐藏） */}
            {user ? (
              <>
                <View style={styles.rpFormRow}>
                  <TextInput
                    style={styles.rpInput}
                    keyboardType="number-pad"
                    value={rpTotal}
                    onChangeText={setRpTotal}
                    placeholder="总金额"
                    placeholderTextColor="#6b7280"
                  />
                  <TextInput
                    style={styles.rpInput}
                    keyboardType="number-pad"
                    value={rpCount}
                    onChangeText={setRpCount}
                    placeholder="个数"
                    placeholderTextColor="#6b7280"
                  />
                  <Pressable
                    style={styles.rpModeBtn}
                    onPress={() => setRpMode((m) => (m === "random" ? "equal" : "random"))}
                  >
                    <Text style={styles.rpModeText}>{rpMode === "random" ? "拼手气" : "均分"}</Text>
                  </Pressable>
                  <Pressable
                    style={[styles.rpSendBtn, rpBusy && { opacity: 0.6 }]}
                    disabled={rpBusy}
                    onPress={() => void createRedpacket()}
                  >
                    <Text style={styles.rpSendText}>{rpBusy ? "发送中…" : "发红包"}</Text>
                  </Pressable>
                </View>
                <Text style={styles.rpHint}>金额 1-99999 币 · 个数 1-100 · 24 小时有效</Text>
              </>
            ) : null}
          </View>
        ) : null}

        {/* 抽奖面板 */}
        {!viewOnly && !isSuperAdmin && panel === "lottery" ? (
          <View style={styles.panelCard}>
            <View style={styles.ltHead}>
              <Text style={styles.panelTitle}>🎰 抽奖 · 免费连麦 ×1</Text>
              {lottery ? (
                <Text style={styles.ltBadge}>👥 {lottery.participants}</Text>
              ) : null}
            </View>
            {lottery ? (
              <>
                <Text style={styles.ltTitle}>{lottery.title}</Text>
                <Text style={styles.ltMeta}>
                  {lottery.drawn
                    ? `已开奖 · 中奖 ${lottery.winnerCount} 人`
                    : `⏳ 剩余 ${lotteryLeftSec}s · 中奖 ${lottery.winnerCount} 人`}
                </Text>
                {lottery.winners && lottery.winners.length > 0 ? (
                  <Text style={styles.ltWinners}>🎉 中奖：{lottery.winners.join("、")}</Text>
                ) : null}
                <View style={styles.ltActions}>
                  {!lottery.drawn && user ? (
                    <Pressable style={styles.ltJoinBtn} onPress={() => void joinLottery(lottery.id)}>
                      <Text style={styles.ltJoinText}>参与</Text>
                    </Pressable>
                  ) : null}
                  {!lottery.drawn && isOwner ? (
                    <Pressable
                      style={[styles.ltDrawBtn, ltBusy && { opacity: 0.6 }]}
                      disabled={ltBusy}
                      onPress={() => void drawLottery(lottery.id)}
                    >
                      <Text style={styles.ltDrawText}>{ltBusy ? "开奖中…" : "开奖"}</Text>
                    </Pressable>
                  ) : null}
                </View>
              </>
            ) : (
              <Text style={styles.panelEmpty}>暂无进行中的抽奖</Text>
            )}
            {/* 房主发起表单（非房主隐藏） */}
            {isOwner ? (
              <>
                <View style={styles.rpFormRow}>
                  <TextInput
                    style={[styles.rpInput, { flex: 2 }]}
                    value={ltTitle}
                    onChangeText={setLtTitle}
                    placeholder="抽奖标题"
                    placeholderTextColor="#6b7280"
                  />
                  <TextInput
                    style={styles.rpInput}
                    keyboardType="number-pad"
                    value={ltWinners}
                    onChangeText={setLtWinners}
                    placeholder="人数"
                    placeholderTextColor="#6b7280"
                  />
                  <TextInput
                    style={styles.rpInput}
                    keyboardType="number-pad"
                    value={ltDuration}
                    onChangeText={setLtDuration}
                    placeholder="秒"
                    placeholderTextColor="#6b7280"
                  />
                  <Pressable
                    style={[styles.rpSendBtn, ltBusy && { opacity: 0.6 }]}
                    disabled={ltBusy}
                    onPress={() => void createLottery()}
                  >
                    <Text style={styles.rpSendText}>{ltBusy ? "发起中…" : "发起"}</Text>
                  </Pressable>
                </View>
                {lotteryStatus ? (
                  <Text style={styles.rpHint}>
                    {lotteryStatus.freeLeft > 0
                      ? `今日免费 ${lotteryStatus.freeLeft}/${lotteryStatus.dailyFree} 次，用完后每次 ${lotteryStatus.price} 币`
                      : `今日免费次数已用完，下次发起需 ${lotteryStatus.price} 币`}
                  </Text>
                ) : null}
              </>
            ) : null}
          </View>
        ) : null}

        {/* 抢红包/抽奖结果 toast */}
        {rpToast ? (
          <View style={styles.rpToastBox} pointerEvents="none">
            <Text style={[styles.rpToastText, !rpToast.ok && styles.rpToastErr]}>{rpToast.text}</Text>
          </View>
        ) : null}
        {/* 1v1 私密通话：档位选择弹窗 */}
        {pvPickerOpen ? (
          <View style={{ position: "absolute", left: 0, right: 0, top: 0, bottom: 0, backgroundColor: "rgba(0,0,0,0.6)", alignItems: "center", justifyContent: "center", zIndex: 999 }}>
            <View style={{ backgroundColor: "#1c1c1e", borderRadius: 16, padding: 18, width: "82%" }}>
              <Text style={{ color: "#fff", fontWeight: "800", fontSize: 15, marginBottom: 12 }}>选择私密通话时长</Text>
              {(pvView?.packages ?? []).map((p, i) => (
                <Pressable
                  key={i}
                  onPress={() => void pvApply(i)}
                  disabled={pvBusy}
                  style={{ flexDirection: "row", justifyContent: "space-between", padding: 12, borderRadius: 10, borderWidth: 1, borderColor: "rgba(127,127,127,0.35)", marginBottom: 8 }}>
                  <Text style={{ color: "#fff", fontWeight: "700" }}>{p.minutes} 分钟</Text>
                  <Text style={{ color: "#3b82f6", fontWeight: "800" }}>{p.coins} 币</Text>
                </Pressable>
              ))}
              <Pressable onPress={() => setPvPickerOpen(false)} style={{ alignItems: "center", padding: 8 }}>
                <Text style={{ color: "#888" }}>取消</Text>
              </Pressable>
            </View>
          </View>
        ) : null}
      </ScrollView>

      {/* tier3 进场横幅：顶部 slide-down，3s 后移除 */}
      {banner ? (
        <Animated.View
          pointerEvents="none"
          style={[
            styles.entryBannerWrap,
            {
              transform: [
                {
                  translateY: bannerAnim.interpolate({
                    inputRange: [0, 1],
                    outputRange: [-80, 0],
                  }),
                },
              ],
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

      {/* 输入栏（观看房隐藏输入，仅观看） */}
      {!viewOnly ? (
        <View style={styles.bar}>
          <TextInput
            style={styles.input}
            placeholder="发条弹幕…"
            placeholderTextColor="#6b7280"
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
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  wrap: { flex: 1, backgroundColor: "#0b0f17" },
  center: { alignItems: "center", justifyContent: "center" },
  head: { flexDirection: "row", alignItems: "center", padding: 12 },
  title: { color: "#f1f5f9", fontSize: 16, fontWeight: "700" },
  meta: { color: "#8b97a8", fontSize: 12, marginTop: 4 },
  announce: { color: "#94a3b8", fontSize: 12, paddingHorizontal: 12, paddingBottom: 8 },
  chatBox: { paddingHorizontal: 12, minHeight: 120 },
  empty: { color: "#475569", fontSize: 12 },
  msg: { color: "#cbd5e1", fontSize: 13, marginBottom: 4 },
  msgName: { color: "#60a5fa" },
  /* 进场特效：字幕条（tier1 银 / tier2·3 金） */
  entryBar: {
    alignSelf: "flex-start",
    maxWidth: "100%",
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 5,
    marginBottom: 4,
    borderWidth: 1,
  },
  entryText: { fontSize: 13, fontWeight: "600" },
  entrySilver: {
    backgroundColor: "#c0c0c022",
    borderColor: "#c0c0c0aa",
  },
  entrySilverText: { color: "#e2e8f0" },
  entryGold: {
    backgroundColor: "#f59e0b33",
    borderColor: "#f59e0b",
  },
  entryGoldText: { color: "#fbbf24" },
  /* tier3 顶部横幅 */
  entryBannerWrap: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    alignItems: "center",
    zIndex: 50,
    elevation: 50,
  },
  entryBanner: {
    marginTop: 8,
    marginHorizontal: 16,
    paddingHorizontal: 16,
    paddingVertical: 10,
    borderRadius: 12,
    backgroundColor: "#f59e0b33",
    borderWidth: 1,
    borderColor: "#f59e0b",
  },
  entryBannerText: { color: "#fbbf24", fontSize: 16, fontWeight: "700" },
  micCard: { margin: 12, padding: 12, backgroundColor: "#141a24", borderRadius: 12 },
  micTitle: { color: "#e2e8f0", fontSize: 13, fontWeight: "600", marginBottom: 10 },
  micSeats: { flexDirection: "row", gap: 8 },
  micSeat: {
    flex: 1,
    paddingVertical: 10,
    borderRadius: 10,
    backgroundColor: "rgba(148,163,184,.10)",
    borderWidth: 1,
    borderColor: "#334155",
    alignItems: "center",
  },
  micSeatTaken: { backgroundColor: "rgba(34,197,94,.16)", borderColor: "#22c55e" },
  micSeatMine: { backgroundColor: "rgba(37,99,235,.25)", borderColor: "#2563eb" },
  micSeatName: { color: "#cbd5e1", fontSize: 11, marginTop: 4, maxWidth: 76 },
  micRow: { flexDirection: "row", alignItems: "center", marginTop: 10 },
  micStatus: { flex: 1, color: "#94a3b8", fontSize: 12 },
  micBtn: {
    marginTop: 10,
    backgroundColor: "#2563eb",
    borderRadius: 10,
    paddingVertical: 11,
    alignItems: "center",
  },
  micBtnText: { color: "#fff", fontWeight: "600", fontSize: 13 },
  micBtnGhost: { paddingHorizontal: 12, paddingVertical: 7, borderRadius: 8, borderWidth: 1, borderColor: "#475569" },
  micBtnGhostText: { color: "#cbd5e1", fontSize: 12 },
  giftRow: { flexDirection: "row", flexWrap: "wrap", padding: 12, gap: 10 },
  gift: {
    width: 78,
    paddingVertical: 10,
    borderRadius: 10,
    backgroundColor: "#141a24",
    alignItems: "center",
  },
  giftIcon: { width: 28, height: 28 },
  giftName: { color: "#e2e8f0", fontSize: 12, marginTop: 4 },
  giftPrice: { color: "#f59e0b", fontSize: 11 },
  bar: {
    flexDirection: "row",
    alignItems: "center",
    padding: 10,
    borderTopWidth: 1,
    borderTopColor: "#1e293b",
    backgroundColor: "#0f1520",
  },
  input: {
    flex: 1,
    backgroundColor: "#141a24",
    borderRadius: 20,
    paddingHorizontal: 14,
    paddingVertical: 9,
    color: "#fff",
  },
  sendBtn: { marginLeft: 8, backgroundColor: "#2563eb", borderRadius: 18, paddingHorizontal: 16, paddingVertical: 9 },
  sendText: { color: "#fff", fontWeight: "600" },
  backBtn: { marginTop: 16, padding: 10 },
  backText: { color: "#60a5fa", fontSize: 14 },
  error: { color: "#f87171", padding: 12 },
  transportBadge: {
    position: "absolute",
    top: 8,
    right: 10,
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 999,
    zIndex: 5,
  },
  transportWebrtc: { backgroundColor: "rgba(34,197,94,.85)" },
  transportHls: { backgroundColor: "rgba(0,0,0,.55)" },
  transportText: { color: "#fff", fontSize: 11, fontWeight: "600" },
  trialBadge: {
    position: "absolute",
    top: 8,
    left: 10,
    backgroundColor: "rgba(217,119,6,.85)",
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 999,
    zIndex: 5,
  },
  trialText: { color: "#fff", fontSize: 11, fontWeight: "600" },
  /* 红包/抽奖互动入口行（与礼物行同级） */
  interactRow: { flexDirection: "row", paddingHorizontal: 12, paddingTop: 4, gap: 10 },
  interactBtn: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    paddingVertical: 9,
    borderRadius: 10,
    backgroundColor: "#141a24",
    borderWidth: 1,
    borderColor: "#1e293b",
    gap: 6,
  },
  interactBtnActive: { borderColor: "#f59e0b", backgroundColor: "rgba(245,158,11,.12)" },
  interactIcon: { fontSize: 18 },
  interactLabel: { color: "#94a3b8", fontSize: 13, fontWeight: "600" },
  interactLabelActive: { color: "#fbbf24" },
  /* 面板卡片（红包/抽奖共用，同 micCard 底色） */
  panelCard: { margin: 12, marginTop: 10, padding: 12, backgroundColor: "#141a24", borderRadius: 12 },
  panelTitle: { color: "#e2e8f0", fontSize: 13, fontWeight: "600" },
  panelEmpty: { color: "#475569", fontSize: 12, paddingVertical: 10 },
  /* 红包列表行 */
  rpRow: { flexDirection: "row", alignItems: "center", paddingVertical: 8, gap: 10 },
  rpRowDone: { opacity: 0.45 },
  rpIcon: { fontSize: 22 },
  rpTitle: { color: "#f1f5f9", fontSize: 14, fontWeight: "600" },
  rpMeta: { color: "#8b97a8", fontSize: 11, fontWeight: "400" },
  rpProgressBg: {
    height: 4,
    borderRadius: 2,
    backgroundColor: "rgba(148,163,184,.18)",
    marginTop: 6,
    overflow: "hidden",
  },
  rpProgressBar: { height: 4, borderRadius: 2, backgroundColor: "#f59e0b" },
  rpClaimBtn: {
    backgroundColor: "#f59e0b",
    borderRadius: 8,
    paddingHorizontal: 14,
    paddingVertical: 6,
  },
  rpClaimBtnDone: { backgroundColor: "#334155" },
  rpClaimText: { color: "#1c1206", fontSize: 13, fontWeight: "700" },
  rpClaimTextDone: { color: "#94a3b8" },
  /* 发送表单行 */
  rpFormRow: { flexDirection: "row", alignItems: "center", gap: 8, marginTop: 10 },
  rpInput: {
    flex: 1,
    minWidth: 56,
    backgroundColor: "rgba(148,163,184,.10)",
    borderWidth: 1,
    borderColor: "#334155",
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 7,
    color: "#f1f5f9",
    fontSize: 13,
  },
  rpModeBtn: {
    paddingHorizontal: 10,
    paddingVertical: 8,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: "#475569",
  },
  rpModeText: { color: "#cbd5e1", fontSize: 12 },
  rpSendBtn: { backgroundColor: "#f59e0b", borderRadius: 8, paddingHorizontal: 12, paddingVertical: 8 },
  rpSendText: { color: "#1c1206", fontSize: 12, fontWeight: "700" },
  rpHint: { color: "#64748b", fontSize: 11, marginTop: 8 },
  /* 抽奖面板 */
  ltHead: { flexDirection: "row", alignItems: "center", justifyContent: "space-between" },
  ltBadge: { color: "#94a3b8", fontSize: 12 },
  ltTitle: { color: "#f1f5f9", fontSize: 15, fontWeight: "700", marginTop: 8 },
  ltMeta: { color: "#8b97a8", fontSize: 12, marginTop: 4 },
  ltWinners: { color: "#34d399", fontSize: 12, marginTop: 6 },
  ltActions: { flexDirection: "row", gap: 10, marginTop: 10 },
  ltJoinBtn: {
    backgroundColor: "#2563eb",
    borderRadius: 8,
    paddingHorizontal: 18,
    paddingVertical: 8,
  },
  ltJoinText: { color: "#fff", fontSize: 13, fontWeight: "600" },
  ltDrawBtn: {
    backgroundColor: "#f59e0b",
    borderRadius: 8,
    paddingHorizontal: 18,
    paddingVertical: 8,
  },
  ltDrawText: { color: "#1c1206", fontSize: 13, fontWeight: "700" },
  /* 抢红包/抽奖 toast（屏幕下方悬浮） */
  rpToastBox: {
    position: "absolute",
    bottom: 90,
    left: 0,
    right: 0,
    alignItems: "center",
    zIndex: 60,
    elevation: 60,
  },
  rpToastText: {
    color: "#fff",
    fontSize: 13,
    fontWeight: "600",
    backgroundColor: "rgba(15,23,42,.92)",
    borderWidth: 1,
    borderColor: "#22c55e",
    borderRadius: 999,
    paddingHorizontal: 18,
    paddingVertical: 9,
    overflow: "hidden",
  },
  rpToastErr: { borderColor: "#f87171" },
});
