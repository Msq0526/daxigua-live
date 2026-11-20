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
  micApi,
  roomApi,
  vipApi,
  walletApi,
  watchHeartbeat,
  type DanmakuItem,
  type EntryEffectTier,
  type GiftDef,
  type MicInfo,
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
import PaywallOverlay from "../components/PaywallOverlay";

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
  const [messages, setMessages] = useState<DanmakuItem[]>([]);
  const [gifts, setGifts] = useState<GiftDef[]>([]);
  const [coins, setCoins] = useState<number | null>(null);
  const [mic, setMic] = useState<MicInfo | null>(null);
  const [micBusy, setMicBusy] = useState(false);
  const [text, setText] = useState("");
  const [error, setError] = useState("");
  const [transport, setTransport] = useState<"webrtc" | "hls" | "">("");
  const [vip, setVip] = useState<VipStatus | null>(null);
  const [paywall, setPaywall] = useState<WatchDenyReason | null>(null);
  const [trialLeft, setTrialLeft] = useState<number | null>(null);
  const [payBusy, setPayBusy] = useState(false);
  const [payMsg, setPayMsg] = useState("");
  const [banner, setBanner] = useState<RoomEntryMessage | null>(null);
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
    }
  }, [roomId]);

  useEffect(() => {
    void load();
  }, [load]);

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
      socket.on("gift", (m: { fromName: string; giftName: string; count: number }) => {
        setMessages((prev) => [
          ...prev.slice(-199),
          {
            id: `gift_${Date.now()}`,
            name: "系统",
            content: `${m.fromName} 送出 ${m.giftName} ×${m.count}`,
            ts: Date.now(),
          },
        ]);
      });
      socket.on("mic.updated", () => {
        void micApi.list(roomId).then(setMic).catch(() => undefined);
      });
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

  return (
    <KeyboardAvoidingView
      style={styles.wrap}
      behavior={Platform.OS === "ios" ? "padding" : undefined}
    >
      <ScrollView contentContainerStyle={{ paddingBottom: 16 }}>
        <View>
          <WhepPlayer
            // redirect 内容源房（外部拉流/B站/TVBox）跳过 WHEP 直接 HLS：
            // 外部转码源 WHEP 冷路径首次必失败（白等 1.5s+ 试错）才回落，与 Web 端一致直接 HLS 起播
            whepUrl={room.roomType === "redirect" ? undefined : normalizeWhep(room.whepUrl)}
            hlsUrl={normalizeMediaUrl(room.playbackUrl)}
            live={room.status === "active"}
            onTransport={setTransport}
          />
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
          {/* 试看倒计时（免费房非会员、服务端返回了剩余/已看秒数时显示） */}
          {trialLeft !== null && !paywall ? (
            <View style={styles.trialBadge}>
              <Text style={styles.trialText}>试看 {fmtMMSS(trialLeft)}</Text>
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
                : ""}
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

        {/* 礼物区（观看房隐藏 + admin 不送礼物） */}
        {!viewOnly && !isSuperAdmin && gifts.length > 0 ? (
          <View style={styles.giftRow}>
            {gifts.map((g) => (
              <Pressable key={g.id} style={styles.gift} onPress={() => sendGift(g)}>
                {absoluteUrl(g.icon) ? (
                  <Image source={{ uri: absoluteUrl(g.icon)! }} style={styles.giftIcon} />
                ) : (
                  <Text style={{ fontSize: 22 }}>🎁</Text>
                )}
                <Text style={styles.giftName}>{g.name}</Text>
                <Text style={styles.giftPrice}>{g.price} 币</Text>
              </Pressable>
            ))}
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
});
