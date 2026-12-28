import {
  MediaStream,
  RTCPeerConnection,
  RTCView,
  mediaDevices,
  registerGlobals,
} from "react-native-webrtc";
import React, { useCallback, useEffect, useRef, useState } from "react";
import { io, type Socket } from "socket.io-client";
import {
  ActivityIndicator,
  BackHandler,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
} from "react-native";
import {
  danmakuApi,
  loadToken,
  roomApi,
  systemApi,
  watchHeartbeat,
  type DanmakuItem,
  type PvBusy,
  type RoomDetail,
} from "../api/client";
import { paidRoomApi } from "../api/paid-room";
import {
  mediaHost,
  mediaSecure,
  normalizeStreamUrl,
  platformStreamUrl,
  socketBase,
  withPlayToken,
} from "../config";
import {
  applyBeautyParams,
  DEFAULT_BEAUTY_PARAMS,
  restoreBeautyParams,
  saveBeautyParams,
  type BeautyParams,
} from "../utils/beauty";
import BeautyPanel from "../components/BeautyPanel";
import BottomSheet from "../components/BottomSheet";
import ToolButton from "../components/ToolButton";
import WhepPlayer from "../components/WhepPlayer";
import CallScreen from "./CallScreen";
import { useWhipPublish } from "../hooks/useWhipPublish";
import { mmss, secondsUntil, useMic, usePvCall, useTicker } from "../hooks/useRoomInteractions";
import { preferH264 } from "../webrtc/whip-publish";
import { giftEmoji } from "../lib/gift-emoji";
import { useCriticalScreen } from "../update/AppUpdateContext";
import { useSafeAreaInsets } from "react-native-safe-area-context";

// 原生模块在非 Expo Go 的裸工程里需手动挂到全局（幂等，可重复调用）
registerGlobals();

interface Props {
  /** 从路由参数直接带进来的房间 id（优先使用，锁定该房间直接开播） */
  roomId?: string | null;
  /** 结束直播后回调（返回上一页） */
  onDone?: () => void;
}

const ICE_WAIT_MS = 2000;
/** 开播页弹幕区最多显示几条 */
const CHAT_LINES = 8;
/** 付费直播每分钟价格的范围（与服务端 paidToggle 的校验一致：1..1000，小数会被向下取整，所以界面上只让填整数） */
const PAID_PRICE_MIN = 1;
const PAID_PRICE_MAX = 1000;
/** 没设过价格（关闭付费时服务端会把价格清零）时输入框里的默认值 */
const PAID_PRICE_DEFAULT = 10;

type Phase = "idle" | "connecting" | "live" | "error";

/** 推流连接状态给主播看的说法（原始的 connected / failed 是给开发看的） */
const CONN_LABEL: Record<string, string> = {
  new: "连接中…",
  connecting: "连接中…",
  connected: "推流正常",
  disconnected: "网络抖动，重连中…",
  failed: "连接断开",
  closed: "已断开",
};

/**
 * 推流地址：优先用服务端下发的 WHIP 地址（已带推流令牌）；
 * 只拿到令牌时按流密钥自己拼（8889 是流服务器的 WebRTC 端口）。
 * 推流地址必须带令牌——流密钥对观众不是秘密，没有令牌谁知道路径都能顶替主播的流。
 */
function whipUrlFor(info: RoomDetail): string | undefined {
  const fromServer = normalizeStreamUrl(info.whipUrl);
  if (fromServer) return fromServer;
  if (info.streamKey && info.publishToken) {
    return `${mediaSecure() ? "https" : "http"}://${mediaHost()}:8889/${info.streamKey}/whip?tok=${encodeURIComponent(info.publishToken)}`;
  }
  return undefined;
}

/** 把底层异常翻译成用户能看懂的话（WHIP 失败 / 权限拒绝 / 网络不可达） */
function friendlyError(e: unknown): string {
  const msg = (e as Error)?.message || String(e);
  if (msg.includes("未拿到推流凭据")) return "你不是该房间的房主，无法开播（仅房主可见推流凭据）";
  if (msg.includes("推流被拒绝")) return "推流被拒绝：推流凭据无效或已过期，请退出后重新进入开播页";
  if (msg.includes("WHIP 推流失败")) {
    const code = msg.match(/\d+/)?.[0];
    return `开播失败，请稍后重试${code ? `（错误码 ${code}）` : ""}；持续失败请联系客服`;
  }
  const lower = msg.toLowerCase();
  if (
    lower.includes("permission") ||
    lower.includes("denied") ||
    lower.includes("notallowed") ||
    lower.includes("用户拒绝")
  ) {
    return "摄像头/麦克风权限被拒绝，请在系统设置中允许后重试";
  }
  if (
    lower.includes("network") ||
    lower.includes("failed to fetch") ||
    lower.includes("网络错误") ||
    lower.includes("network request")
  ) {
    return "网络连接失败，请检查网络后重试";
  }
  return msg;
}

/**
 * 主播推流页：react-native-webrtc 采集摄像头/麦克风，走 WHIP 推到 MediaMTX。
 * 顺序与浏览器已验证版一致（Vanilla ICE，非 trickle）：
 *  getUserMedia → addTrack → createOffer → setLocalDescription
 *  → 等 ICE complete(≤2s 兜底) → POST SDP 到 /whip → setRemoteDescription(answer)
 *
 * 直播中同时连着房间的消息通道：看弹幕 / 礼物 / 在线人数，审批连麦与私密通话
 * （这些入口以前只在观看页有——主播一离开开播页推流就断了，服务端会以「主播未开播」拒绝接通）。
 * 页面上只留预览、弹幕和一排入口：连麦 / 私密通话 / 美颜都在底部弹层里；
 * 私密通话接通后进入独立的全屏通话页（缩小后回到这里，通话继续）。
 */

/** 开播页的底部弹层 */
type Sheet = "mic" | "call" | "beauty" | "paid" | null;
export default function BroadcastScreen({ roomId: roomIdProp, onDone }: Props) {
  const [roomId, setRoomId] = useState(roomIdProp ?? "");
  const [room, setRoom] = useState<RoomDetail | null>(null);
  const [phase, setPhase] = useState<Phase>("idle");
  const [error, setError] = useState("");
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [connState, setConnState] = useState("");
  // 底部「结束直播」下面那行字曾被系统手势条压住
  const insets = useSafeAreaInsets();
  /** 房主的播放凭据：看麦位画面 / 私密通话对方的画面要带；靠观看心跳续期 */
  const [playSid, setPlaySid] = useState<string | undefined>();
  const playSidRef = useRef<string | undefined>(undefined);
  playSidRef.current = playSid;
  // 开播页（含选房 / 连接中）期间不做启动时的自动更新检查：主播正在推流，不盖下载弹窗
  useCriticalScreen();

  // ---- 选房/建房（仅当未从路由带房间 id 进入时展示）----
  const [myRooms, setMyRooms] = useState<RoomDetail[] | null>(null);
  const [setupLoading, setSetupLoading] = useState(false);
  const [setupError, setSetupError] = useState("");
  const [createTitle, setCreateTitle] = useState("");
  const [creating, setCreating] = useState(false);

  const pcRef = useRef<RTCPeerConnection | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const sessionRef = useRef(0);
  const busy = phase === "connecting";
  const live = phase === "live";

  // phase 同步到 ref，供 onconnectionstatechange（回调闭包）读取当前是否在直播中
  const phaseRef = useRef<Phase>("idle");
  useEffect(() => {
    phaseRef.current = phase;
  }, [phase]);

  // ---- 连麦 / 私密通话（直播中才有意义）----
  const mic = useMic(roomId, live);
  const pv = usePvCall(roomId, live);

  // ---- 美颜：仅 Android 有原生处理器（BeautyProcessor 挂 videoEffects 管道）----
  const beautySupported = Platform.OS === "android";
  const [beautyParams, setBeautyParams] = useState<BeautyParams>({ ...DEFAULT_BEAUTY_PARAMS });
  const beautyParamsRef = useRef(beautyParams);
  beautyParamsRef.current = beautyParams;

  // 启动时恢复记忆的滑杆参数并下发原生
  useEffect(() => {
    if (!beautySupported) return;
    restoreBeautyParams().then(setBeautyParams);
  }, [beautySupported]);

  const onBeautyChange = useCallback((next: BeautyParams) => {
    setBeautyParams(next);
    saveBeautyParams(next); // 防滑杆快速松手丢 commit
  }, []);

  /** 停止推流：关 pc、停轨道、清预览 */
  const stop = useCallback(() => {
    sessionRef.current++;
    pcRef.current?.close();
    pcRef.current = null;
    streamRef.current?.getTracks().forEach((t) => {
      try {
        t.stop();
      } catch {
        /* 忽略 */
      }
    });
    streamRef.current = null;
    setPreviewUrl(null);
    setConnState("");
    setPhase("idle");
  }, []);

  useEffect(() => () => stop(), [stop]);

  /**
   * 私密通话里主播这一路：把直播中的摄像头 / 麦克风轨道同时送进另一条连接，推到 pvo_<通话ID>。
   * 同一个摄像头不能再开一次，所以复用轨道；关播 / 挂断 / 离开页面即停。
   */
  const pvWhip = pv.ownerActive
    ? normalizeStreamUrl(pv.ownerActive.ownerWhipUrl)
    : undefined;
  const pvPub = useWhipPublish(live ? pvWhip : undefined, streamRef.current?.getTracks());

  /** 通话页：接通后自动打开；「缩小」回到开播页，这里留一条可以点回来的状态条 */
  const [callMinimized, setCallMinimized] = useState(false);
  useEffect(() => {
    setCallMinimized(false);
  }, [pv.inCall]);
  const callPeer = pv.ownerActive
    ? {
        name: pv.ownerActive.userName,
        minutes: pv.ownerActive.minutes,
        expiresAt: pv.ownerActive.expiresAt,
        peerWhepUrl: pv.ownerActive.whepUrl,
        peerPlaybackUrl: pv.ownerActive.playbackUrl,
      }
    : null;
  const tick = useTicker(!!callPeer);
  const callLeft = callPeer ? secondsUntil(callPeer.expiresAt, tick) : 0;

  const [sheet, setSheet] = useState<Sheet>(null);
  const closeSheet = useCallback(() => setSheet(null), []);

  // ---- 付费直播设置：工具栏「付费」→ 弹层里开关 + 每分钟价格 → 保存（POST /room/:id/paid-toggle） ----
  const [paidOn, setPaidOn] = useState(false);
  const [paidPrice, setPaidPrice] = useState(String(PAID_PRICE_DEFAULT));
  const [paidSaving, setPaidSaving] = useState(false);
  const [paidMsg, setPaidMsg] = useState<{ text: string; ok: boolean } | null>(null);
  /** 付费直播的全局开关 + 货币名（/system/config）。开关关着时不出「付费」入口——服务端也会拒绝保存 */
  const [paidCfg, setPaidCfg] = useState<{ enabled: boolean; currencyName: string }>({
    enabled: false,
    currencyName: "币",
  });
  useEffect(() => {
    // paidRoomEnabled 在 /system/config 里（/system/features 没有这一项）。拉不到配置按关闭处理
    let cancelled = false;
    systemApi
      .config()
      .then((c) => {
        if (!cancelled) {
          setPaidCfg({ enabled: c.paidRoomEnabled !== false, currencyName: c.currencyName || "币" });
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);
  /** 这个房间现在是不是付费直播中（工具栏按钮的小圆点 / 打开弹层时的初始值） */
  const paidIsOn = !!room?.isPaid;

  /** 打开弹层：按房间当前的状态回填（当前状态取自房间详情的 isPaid / pricePerMinCoins） */
  const openPaid = useCallback(() => {
    setPaidOn(paidIsOn);
    // 关着的时候服务端把价格清零了，输入框里给个默认值，再开不用重新想
    setPaidPrice(String(room?.pricePerMinCoins || PAID_PRICE_DEFAULT));
    setPaidMsg(null);
    setSheet("paid");
  }, [paidIsOn, room?.pricePerMinCoins]);

  const savePaid = useCallback(async () => {
    if (!room) {
      setPaidMsg({ text: "还没拿到直播间信息，请退出后重新进入开播页", ok: false });
      return;
    }
    // 开着才收价格，界面上的校验和服务端一致；关着时服务端不收价格（直接清零）
    let price = 0;
    if (paidOn) {
      const raw = paidPrice.trim();
      price = Number(raw);
      if (!/^\d+$/.test(raw) || price < PAID_PRICE_MIN || price > PAID_PRICE_MAX) {
        setPaidMsg({
          text: `每分钟价格需为 ${PAID_PRICE_MIN}~${PAID_PRICE_MAX} 的整数（${paidCfg.currencyName}/分钟）`,
          ok: false,
        });
        return;
      }
    }
    setPaidSaving(true);
    setPaidMsg(null);
    try {
      const r = await paidRoomApi.toggle(room.id, paidOn, price);
      setRoom((prev) => (prev ? { ...prev, isPaid: r.isPaid, pricePerMinCoins: r.pricePerMinCoins } : prev));
      setPaidMsg(
        r.isPaid
          ? { text: `已保存：付费直播已开启，${r.pricePerMinCoins} ${paidCfg.currencyName}/分钟`, ok: true }
          : { text: "已保存：付费直播已关闭，观众免费观看", ok: true },
      );
    } catch (e) {
      setPaidMsg({ text: (e as Error).message || "保存失败，请稍后重试", ok: false });
    } finally {
      setPaidSaving(false);
    }
  }, [room, paidOn, paidPrice, paidCfg.currencyName]);

  // ---- 直播中的房间消息：弹幕 / 礼物 / 在线人数 / 麦位与通话变化 ----
  const [chat, setChat] = useState<DanmakuItem[]>([]);
  const [viewers, setViewers] = useState(0);
  const micRefreshRef = useRef(mic.refresh);
  micRefreshRef.current = mic.refresh;
  const pvRefreshRef = useRef(pv.refresh);
  pvRefreshRef.current = pv.refresh;
  const pvBusyRef = useRef(pv.onBusyEvent);
  pvBusyRef.current = pv.onBusyEvent;
  useEffect(() => {
    if (!live || !roomId) return;
    let socket: Socket | null = null;
    let cancelled = false;

    // 进场先把最近弹幕拉出来（服务端已按时间正序返回，只留最后 30 条）
    danmakuApi
      .recent(roomId)
      .then((h) => {
        if (!cancelled) setChat(h.slice(-30));
      })
      .catch(() => undefined);

    (async () => {
      const token = await loadToken();
      if (cancelled) return;
      socket = io(socketBase(), {
        auth: token ? { token } : {},
        transports: ["websocket"],
        reconnection: true,
      });
      socket.on("connect", () => socket?.emit("join_room", { roomId }));
      socket.on("danmaku", (m: DanmakuItem) => {
        setChat((prev) => [...prev.slice(-29), m]);
      });
      socket.on(
        "gift",
        (m: { fromName: string; giftName: string; count: number; giftId?: string }) => {
          setChat((prev) => [
            ...prev.slice(-29),
            {
              id: `gift_${Date.now()}`,
              name: "礼物",
              content: `${giftEmoji(m.giftId ?? "")} ${m.fromName} 送出 ${m.giftName} ×${m.count}`,
              ts: Date.now(),
            },
          ]);
        },
      );
      socket.on("presence", (p: { registeredCount?: number }) => {
        if (typeof p?.registeredCount === "number") setViewers(p.registeredCount);
      });
      socket.on("mic.updated", () => micRefreshRef.current());
      socket.on("pv.updated", () => pvRefreshRef.current());
      socket.on("pv.busy", (m: PvBusy & { roomId?: string }) => pvBusyRef.current(m));
    })();

    return () => {
      cancelled = true;
      socket?.emit("leave_room", { roomId });
      socket?.disconnect();
    };
  }, [live, roomId]);

  // 房主的观看心跳：不计费，只用来续期自己的播放凭据（不续期 90 秒后麦位 / 通话对方的画面就看不到了）
  useEffect(() => {
    if (!live || !roomId) return;
    let stopped = false;
    const beat = async () => {
      try {
        const hb = await watchHeartbeat(roomId, playSidRef.current);
        if (!stopped && hb.code === 0 && hb.playSid) setPlaySid(hb.playSid);
      } catch {
        /* 网络抖动：下个周期重试 */
      }
    };
    void beat();
    const t = setInterval(() => void beat(), 10_000);
    return () => {
      stopped = true;
      clearInterval(t);
    };
  }, [live, roomId]);

  // 安卓返回键：直播中不响应（误触一下就把直播关了，要下播请点「结束直播」）；其余情况返回上一页
  const onDoneRef = useRef(onDone);
  onDoneRef.current = onDone;
  useEffect(() => {
    const sub = BackHandler.addEventListener("hardwareBackPress", () => {
      if (phaseRef.current === "live" || phaseRef.current === "connecting") return true;
      onDoneRef.current?.();
      return true;
    });
    return () => sub.remove();
  }, []);

  /** 加载「我的直播间」（/room/list?mine=true，本人视角含 streamKey） */
  const loadMyRooms = useCallback(async () => {
    setSetupLoading(true);
    setSetupError("");
    try {
      const rooms = await roomApi.list({ mine: true });
      setMyRooms(rooms ?? []);
    } catch (e) {
      setSetupError((e as Error).message || "加载我的直播间失败");
    } finally {
      setSetupLoading(false);
    }
  }, []);

  // 无路由 roomId 时进页即拉我的房间；有 roomId 则直接锁定
  useEffect(() => {
    if (!roomIdProp) void loadMyRooms();
  }, [roomIdProp, loadMyRooms]);

  /** 选中已有房间准备开播 */
  const selectRoom = useCallback((r: RoomDetail) => {
    setRoomId(r.id);
    setRoom(r);
    setError("");
    setSetupError("");
  }, []);

  /** 创建直播间（服务端一账号一房，重复会 403）→ 直接选中准备开播 */
  const createRoom = useCallback(async () => {
    const title = createTitle.trim();
    if (!title) {
      setSetupError("请输入房间标题");
      return;
    }
    setCreating(true);
    setSetupError("");
    try {
      const created = await roomApi.create({ title, isPublic: true });
      setRoomId(created.id);
      setRoom(created);
      setError("");
      setMyRooms((prev) => (prev ? [created, ...prev] : [created]));
    } catch (e) {
      setSetupError((e as Error).message || "创建直播间失败");
    } finally {
      setCreating(false);
    }
  }, [createTitle]);

  const start = useCallback(async () => {
    const rid = roomId.trim();
    if (!rid) {
      setError("请先选择一个直播间或创建新房间");
      return;
    }
    setError("");
    setChat([]);
    setViewers(0);
    const sid = ++sessionRef.current;
    setPhase("connecting");
    setConnState("");

    let pc: RTCPeerConnection | null = null;
    try {
      // 1. 取推流凭据（仅房主 / 管理员可见）：WHIP 地址 + 推流令牌 + 自己的播放凭据
      const info = await roomApi.get(rid);
      if (sessionRef.current !== sid) return;
      const whipUrl = whipUrlFor(info);
      if (!whipUrl) throw new Error("未拿到推流凭据（可能不是房主）");
      setRoom(info);
      setPlaySid(info.playSid);

      // 2. 采集摄像头 + 麦克风
      const stream = (await mediaDevices.getUserMedia({
        audio: true,
        video: {
          facingMode: "user",
          width: 640,
          height: 480,
          frameRate: 30,
        },
      })) as MediaStream;
      if (sessionRef.current !== sid) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }

      // 2.5 挂 GPU 美颜处理器（RNW 155 videoEffects 管道）：
      // Camera → BeautyProcessor(GPU shader) → VideoSource → 编码器(推流)+RTCView(预览)
      // 推流与预览共用滤镜输出，主播所见即观众所见；
      // 处理器内部参数经 BeautySettings 实时控制，关闭/全 0 时原帧直通零损耗。
      if (beautySupported) {
        // 先触发 NativeModules.Beauty 初始化，确保 "starlive-beauty" 已注册到 RNW；
        // 同时把当前参数下发，避免用户刚进页面就点开播时恢复参数还没跑完。
        applyBeautyParams(beautyParamsRef.current);
        const videoTrack = stream.getVideoTracks()[0];
        videoTrack?._setVideoEffects(["starlive-beauty"]);
      }
      streamRef.current = stream;
      setPreviewUrl(stream.toURL());

      // 3. 建连：轨道以 sendonly 方式加入
      pc = new RTCPeerConnection({ iceServers: [] });
      pcRef.current = pc;
      pc.onconnectionstatechange = () => {
        const s = pcRef.current?.connectionState ?? "";
        setConnState(s);
        // 直播中连接失败（网络抖动/服务端断开）：清理并给出友好提示
        if (s === "failed" && phaseRef.current === "live") {
          setError("推流连接已断开，请检查网络后重试");
          stop();
        }
      };
      stream.getTracks().forEach((track) => pc!.addTrack(track, stream));

      // 3.5 视频编码偏好 H264（MediaMTX 的 HLS 分片对 VP8 不出视频轨，H264 才能同时供 WHIP/WHEP 与 HLS 播放）
      preferH264(pc);

      // 4. 先 setLocal 再等 ICE 收集完成（非 trickle offer），最多等 2s
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      await new Promise<void>((resolve) => {
        if (pc!.iceGatheringState === "complete") return resolve();
        const done = () => {
          if (pcRef.current?.iceGatheringState === "complete") {
            pcRef.current?.removeEventListener("icegatheringstatechange", done);
            resolve();
          }
        };
        pcRef.current?.addEventListener("icegatheringstatechange", done);
        setTimeout(resolve, ICE_WAIT_MS);
      });
      if (sessionRef.current !== sid) return;

      // 5. WHIP：POST offer SDP → 拿 answer SDP（地址已带推流令牌、已换成手机能访问的主机名）
      const res = await fetch(whipUrl, {
        method: "POST",
        headers: { "Content-Type": "application/sdp" },
        body: pc.localDescription?.sdp ?? offer.sdp,
      });
      if (!res.ok) {
        // 401 / 403 = 流服务器的鉴权钩子拒绝：推流令牌无效，不是「流服务器没起来」
        if (res.status === 401 || res.status === 403) throw new Error("推流被拒绝（HTTP " + res.status + "）");
        throw new Error(`WHIP 推流失败(${res.status})`);
      }
      const answer = await res.text();
      if (sessionRef.current !== sid) return;

      await pc.setRemoteDescription({ type: "answer", sdp: answer });
      setPhase("live"); // 具体 connectionState 由 onconnectionstatechange 持续更新
    } catch (e) {
      if (sessionRef.current !== sid) return;
      setError(friendlyError(e));
      setPhase("error");
      // 清理本次会话资源（不动 sessionRef，避免误伤下一次尝试）
      pc?.close();
      if (pcRef.current === pc) pcRef.current = null;
      streamRef.current?.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
      setPreviewUrl(null);
    }
  }, [roomId, stop, beautySupported]);

  const end = useCallback(() => {
    stop();
    onDone?.();
  }, [stop, onDone]);

  /** 主播视角的连麦 / 私密通话状态 */
  const micPending = mic.info?.pending ?? [];
  const micSeats = live && playSid ? (mic.info?.activeSeats ?? []) : [];
  const micSheet = (
    <View>
      {mic.error ? <Text style={styles.sheetError}>{mic.error}</Text> : null}
      {!mic.info?.enabled ? (
        <Text style={styles.sheetHint}>该直播间没有开启连麦</Text>
      ) : (
        <>
          {micPending.length > 0 ? (
            <>
              <Text style={styles.sheetHint}>排队申请 · 同意后对方进入麦位</Text>
              {micPending.map((p) => (
                <View key={p.id} style={styles.reqRow}>
                  <Text style={styles.reqText} numberOfLines={1}>
                    {p.userName} 申请上麦 · {p.priceCoins} 币
                  </Text>
                  <Pressable
                    style={[styles.stripBtn, styles.stripBtnPrimary, mic.busy && styles.disabled]}
                    disabled={mic.busy}
                    onPress={() => mic.approve(p.id, true)}
                  >
                    <Text style={styles.stripBtnText}>同意</Text>
                  </Pressable>
                  <Pressable style={[styles.stripBtn, mic.busy && styles.disabled]} disabled={mic.busy} onPress={() => mic.approve(p.id, false)}>
                    <Text style={styles.stripBtnText}>拒绝</Text>
                  </Pressable>
                </View>
              ))}
            </>
          ) : null}

          <Text style={styles.sheetHint}>麦位由观众付费申请；同意后对方的摄像头会进你的直播间</Text>
          <View style={styles.seatRow}>
            {Array.from({ length: mic.info?.maxSeats ?? 0 }, (_, i) => i + 1).map((n) => {
              const seat = mic.info?.activeSeats.find((x) => x.seatNo === n);
              if (!seat) {
                return (
                  <View key={n} style={styles.seatEmpty}>
                    <Text style={styles.seatEmptyIcon}>＋</Text>
                    <Text style={styles.seatName}>麦位 {n} · 空闲</Text>
                  </View>
                );
              }
              return (
                <View key={n} style={styles.seatTile}>
                  <WhepPlayer
                    whepUrl={withPlayToken(normalizeStreamUrl(seat.whepUrl), playSid)}
                    // 麦位的流是平台自己的：主机名对不上也按站点源带凭据
                    hlsUrl={platformStreamUrl(normalizeStreamUrl(seat.playbackUrl), playSid)}
                    // 在麦 = 这路流应该马上就有：审批刚通过时对方还没推上来（WHEP 404），播放器要重试等它
                    live
                    controls={false}
                    style={styles.seatVideo}
                  />
                  <View style={styles.seatFoot}>
                    <Text style={styles.seatName} numberOfLines={1}>
                      {seat.seatNo} 号麦 · {seat.userName}
                    </Text>
                    <Pressable style={styles.stripBtn} disabled={mic.busy} onPress={() => mic.end(seat.id)}>
                      <Text style={styles.stripBtnText}>结束连麦</Text>
                    </Pressable>
                  </View>
                </View>
              );
            })}
          </View>
        </>
      )}
    </View>
  );

  const callSheet = (
    <View>
      {pv.error || pvPub.error ? (
        <Text style={styles.sheetError}>{[pv.error, pvPub.error].filter(Boolean).join("；")}</Text>
      ) : null}
      {callPeer ? (
        <View style={styles.reqRow}>
          <Text style={styles.reqText} numberOfLines={1}>
            正在与 {callPeer.name} 私密通话 · 剩余 {mmss(callLeft)}
          </Text>
          <Pressable style={[styles.stripBtn, styles.stripBtnPrimary]} onPress={() => setCallMinimized(false)}>
            <Text style={styles.stripBtnText}>返回通话</Text>
          </Pressable>
          <Pressable style={styles.stripBtn} disabled={pv.acting} onPress={() => pv.end(pv.ownerActive!.id)}>
            <Text style={styles.stripBtnTextDanger}>挂断</Text>
          </Pressable>
        </View>
      ) : (
        <>
          {pv.pending.map((p) => (
            <View key={p.id} style={styles.reqRow}>
              <Text style={styles.reqText} numberOfLines={1}>
                {p.userName} 请求与你私密通话{p.minutes ? ` · ${p.minutes} 分钟` : ""}
              </Text>
              <Pressable
                style={[styles.stripBtn, styles.stripBtnPrimary, pv.acting && styles.disabled]}
                disabled={pv.acting}
                onPress={() => pv.approve(p.id, true)}
              >
                <Text style={styles.stripBtnText}>接通</Text>
              </Pressable>
              <Pressable style={[styles.stripBtn, pv.acting && styles.disabled]} disabled={pv.acting} onPress={() => pv.approve(p.id, false)}>
                <Text style={styles.stripBtnText}>拒绝</Text>
              </Pressable>
            </View>
          ))}
          {pv.pending.length === 0 ? (
            <Text style={styles.sheetHint}>
              暂无私密通话申请。接通后自动进入全屏通话页；直播间里的其他人只看到「主播通话中」和剩余时间，看不到是谁。
            </Text>
          ) : null}
        </>
      )}
    </View>
  );

  /** 付费直播设置弹层：开关 + 每分钟价格 + 保存 */
  const paidSheet = (
    <View>
      <Text style={styles.sheetHint}>
        开启后观众观看按分钟扣费（每满 1 分钟结算一次），收入计入你的账户；会员不免费、没有试看，游客和余额不足的观众看不了。
      </Text>
      <View style={styles.paidRow}>
        <Text style={styles.paidRowText}>付费直播</Text>
        <Switch
          value={paidOn}
          onValueChange={setPaidOn}
          disabled={paidSaving}
          trackColor={{ false: "#334155", true: "#2563eb" }}
          thumbColor={paidOn ? "#93c5fd" : "#64748b"}
          style={styles.paidSwitch}
        />
      </View>
      <Text style={[styles.paidRowText, styles.paidLabel]}>
        每分钟价格（{paidCfg.currencyName}/分钟，{PAID_PRICE_MIN}~{PAID_PRICE_MAX} 的整数）
      </Text>
      <TextInput
        value={paidPrice}
        onChangeText={setPaidPrice}
        keyboardType="number-pad"
        maxLength={4}
        placeholder={String(PAID_PRICE_DEFAULT)}
        placeholderTextColor="#475569"
        editable={paidOn && !paidSaving}
        style={[styles.input, (!paidOn || paidSaving) && styles.disabled]}
      />
      {paidMsg ? <Text style={paidMsg.ok ? styles.sheetOk : styles.sheetError}>{paidMsg.text}</Text> : null}
      <Pressable
        style={[styles.btn, paidSaving && styles.btnDisabled]}
        disabled={paidSaving}
        onPress={() => void savePaid()}
      >
        <Text style={styles.btnText}>{paidSaving ? "保存中…" : "保存付费设置"}</Text>
      </Pressable>
    </View>
  );

  if (live || phase === "connecting") {
    return (
      <View style={[styles.root, { paddingBottom: insets.bottom }]}>
        {callPeer && !callMinimized ? (
          <CallScreen
            peerName={callPeer.name}
            minutes={callPeer.minutes}
            expiresAt={callPeer.expiresAt}
            peerWhepUrl={callPeer.peerWhepUrl}
            peerPlaybackUrl={callPeer.peerPlaybackUrl}
            publish={pvPub}
            previewUrl={pvPub.previewUrl}
            onHangup={() => pv.end(pv.ownerActive!.id)}
            onMinimize={() => setCallMinimized(true)}
          />
        ) : null}

        <View style={styles.previewWrap}>
          {previewUrl ? (
            <RTCView
              style={StyleSheet.absoluteFill}
              streamURL={previewUrl}
              objectFit="cover"
            />
          ) : (
            <View style={[styles.previewWrap, styles.center]}>
              <ActivityIndicator color="#60a5fa" />
              <Text style={styles.tip}>正在打开摄像头…</Text>
            </View>
          )}

          {phase === "connecting" ? (
            <View style={styles.overlay}>
              <ActivityIndicator color="#fbbf24" />
              <Text style={styles.overlayText}>正在连接直播…</Text>
            </View>
          ) : (
            <View style={styles.liveBadge}>
              <Text style={styles.liveBadgeText}>🔴 直播中</Text>
            </View>
          )}
          {live ? (
            <View style={styles.viewerBadge}>
              <Text style={styles.viewerText}>👥 {viewers} 人在看</Text>
            </View>
          ) : null}
          {connState ? <Text style={styles.connState}>{CONN_LABEL[connState] ?? connState}</Text> : null}

          {/* 连麦画面小窗（连麦面板打开时不重复显示） */}
          {live && sheet !== "mic" ? (
            <View style={styles.pipRow}>
              {micSeats.slice(0, 2).map((s) => (
                <View key={s.id} style={styles.pip}>
                  <WhepPlayer
                    whepUrl={withPlayToken(normalizeStreamUrl(s.whepUrl), playSid)}
                    hlsUrl={platformStreamUrl(normalizeStreamUrl(s.playbackUrl), playSid)}
                    live
                    controls={false}
                    style={styles.pipVideo}
                  />
                  <Text style={styles.pipName} numberOfLines={1}>
                    {s.seatNo} 号麦 · {s.userName}
                  </Text>
                </View>
              ))}
            </View>
          ) : null}
        </View>

        {/* 待处理：私密通话 / 连麦申请（直接在这里处理，不用去面板里找） */}
        {live ? (
          <>
            {!callPeer
              ? pv.pending.map((p) => (
                  <View key={p.id} style={[styles.strip, styles.stripRequest]}>
                    <Text style={styles.stripIcon}>📞</Text>
                    <View style={styles.stripBody}>
                      <Text style={styles.stripTitle} numberOfLines={1}>
                        {p.userName} 请求与你私密通话
                      </Text>
                      <Text style={styles.stripSub}>{p.minutes ? `${p.minutes} 分钟档 · ` : ""}接通后进入通话页</Text>
                    </View>
                    <Pressable
                      style={[styles.stripBtn, styles.stripBtnPrimary, pv.acting && styles.disabled]}
                      disabled={pv.acting}
                      onPress={() => pv.approve(p.id, true)}
                    >
                      <Text style={styles.stripBtnText}>接通</Text>
                    </Pressable>
                    <Pressable style={[styles.stripBtn, pv.acting && styles.disabled]} disabled={pv.acting} onPress={() => pv.approve(p.id, false)}>
                      <Text style={styles.stripBtnText}>拒绝</Text>
                    </Pressable>
                  </View>
                ))
              : null}
            {callPeer ? (
              <View style={styles.strip}>
                <Text style={styles.stripIcon}>📞</Text>
                <View style={styles.stripBody}>
                  <Text style={styles.stripTitle} numberOfLines={1}>
                    与 {callPeer.name} 私密通话中
                  </Text>
                  <Text style={styles.stripSub}>剩余 {mmss(callLeft)} · 仅你们两人可见</Text>
                </View>
                <Pressable style={styles.stripBtn} onPress={() => setCallMinimized(false)}>
                  <Text style={styles.stripBtnText}>返回通话</Text>
                </Pressable>
                <Pressable style={[styles.stripBtn, styles.stripBtnDanger]} disabled={pv.acting} onPress={() => pv.end(pv.ownerActive!.id)}>
                  <Text style={styles.stripBtnTextDanger}>挂断</Text>
                </Pressable>
              </View>
            ) : null}
            {micPending.slice(0, 2).map((p) => (
              <View key={p.id} style={styles.strip}>
                <Text style={styles.stripIcon}>🎙️</Text>
                <View style={styles.stripBody}>
                  <Text style={styles.stripTitle} numberOfLines={1}>
                    {p.userName} 申请上麦
                  </Text>
                  <Text style={styles.stripSub}>{p.priceCoins} 币</Text>
                </View>
                <Pressable
                  style={[styles.stripBtn, styles.stripBtnPrimary, mic.busy && styles.disabled]}
                  disabled={mic.busy}
                  onPress={() => mic.approve(p.id, true)}
                >
                  <Text style={styles.stripBtnText}>同意</Text>
                </Pressable>
                <Pressable style={[styles.stripBtn, mic.busy && styles.disabled]} disabled={mic.busy} onPress={() => mic.approve(p.id, false)}>
                  <Text style={styles.stripBtnText}>拒绝</Text>
                </Pressable>
              </View>
            ))}
            {micPending.length > 2 ? (
              <Pressable style={[styles.strip, styles.stripBusy]} onPress={() => setSheet("mic")}>
                <Text style={styles.stripIcon}>🎙️</Text>
                <View style={styles.stripBody}>
                  <Text style={styles.stripTitle}>还有 {micPending.length - 2} 人在排队</Text>
                  <Text style={styles.stripSub}>点这里处理</Text>
                </View>
              </Pressable>
            ) : null}
          </>
        ) : null}

        {/* 弹幕 / 礼物：最近几条，主播不用切回观看页也能看到观众在说什么 */}
        <View style={styles.chatBox}>
          {chat.length === 0 ? (
            <Text style={styles.chatEmpty}>还没有弹幕，邀请观众聊两句吧</Text>
          ) : (
            chat.slice(-CHAT_LINES).map((m) => (
              <Text key={m.id} style={styles.chatLine} numberOfLines={1}>
                <Text style={styles.chatName}>{m.name}：</Text>
                {m.content}
              </Text>
            ))
          )}
        </View>

        {/* 入口：连麦 / 私密通话 / 美颜 / 付费 */}
        {live ? (
          <View style={styles.tools}>
            <ToolButton icon="🎙️" label="连麦" badge={micPending.length} active={sheet === "mic"} onPress={() => setSheet("mic")} />
            <ToolButton
              icon="📞"
              label="私密通话"
              badge={callPeer ? 0 : pv.pending.length}
              dot={!!callPeer}
              active={sheet === "call"}
              onPress={() => setSheet("call")}
            />
            <ToolButton icon="💄" label="美颜" active={sheet === "beauty"} onPress={() => setSheet("beauty")} />
            {/* 付费直播：全局开关关着时不显示（服务端也不让保存）；已开启时右上角亮小圆点 */}
            {paidCfg.enabled && room?.roomType !== "redirect" ? (
              <ToolButton icon="💰" label="付费" dot={paidIsOn} active={sheet === "paid"} onPress={openPaid} />
            ) : null}
          </View>
        ) : null}

        <BottomSheet visible={sheet === "mic"} title="🎙️ 连麦" onClose={closeSheet}>
          {micSheet}
        </BottomSheet>
        <BottomSheet visible={sheet === "call"} title="📞 私密通话" onClose={closeSheet}>
          {callSheet}
        </BottomSheet>
        <BottomSheet visible={sheet === "beauty"} title="💄 美颜" onClose={closeSheet}>
          <BeautyPanel params={beautyParams} onChange={onBeautyChange} supported={beautySupported} />
        </BottomSheet>
        <BottomSheet visible={sheet === "paid"} title="💰 付费直播" onClose={closeSheet}>
          {paidSheet}
        </BottomSheet>

        <Pressable style={[styles.btn, styles.endBtn]} onPress={end}>
          <Text style={styles.endBtnText}>结束直播</Text>
        </Pressable>

        <Text style={styles.meta} numberOfLines={1}>
          {room?.title ?? roomId} · 直播中
        </Text>
      </View>
    );
  }

  // ---- 空闲/错误态：选房/建房 或 锁定房间直接开播 ----
  return (
    <ScrollView style={styles.wrap} contentContainerStyle={styles.form}>
      <Text style={styles.heading}>开播</Text>

      {roomIdProp ? (
        // 路由带房间 id：锁定该房间直接开播（无需选房/建房）
        <View>
          <Text style={styles.hint}>
            房间 <Text style={styles.hintStrong}>{roomId}</Text>：点击下方按钮开始直播
          </Text>
        </View>
      ) : (
        <View>
          <Text style={styles.hint}>选择你自己的直播间开播，或创建一个新的</Text>

          {setupLoading ? (
            <View style={styles.centerRow}>
              <ActivityIndicator color="#60a5fa" />
            </View>
          ) : null}

          {/* 我的直播间列表 */}
          {!setupLoading && myRooms && myRooms.length > 0 ? (
            <View style={styles.roomList}>
              <Text style={styles.sectionLabel}>我的直播间</Text>
              {myRooms.map((r) => (
                <Pressable
                  key={r.id}
                  style={[styles.roomCard, r.id === roomId && styles.roomCardActive]}
                  onPress={() => selectRoom(r)}
                >
                  <View style={styles.roomCardRow}>
                    <Text style={styles.roomTitle} numberOfLines={1}>
                      {r.title}
                    </Text>
                    {r.status === "active" ? (
                      <Text style={styles.roomLive}>🔴 直播中</Text>
                    ) : null}
                  </View>
                  <Text style={styles.roomIdText} numberOfLines={1}>
                    {r.id}
                  </Text>
                  {r.id === roomId ? (
                    <Text style={styles.roomSelected}>✓ 已选中</Text>
                  ) : null}
                </Pressable>
              ))}
              <Pressable style={styles.refreshLink} onPress={() => void loadMyRooms()}>
                <Text style={styles.refreshText}>↻ 刷新列表</Text>
              </Pressable>
            </View>
          ) : null}

          {/* 无房时建房表单（服务端一账号一房，有房后不再展示） */}
          {!setupLoading && (!myRooms || myRooms.length === 0) ? (
            <View style={styles.createBox}>
              <Text style={styles.sectionLabel}>创建直播间</Text>
              <TextInput
                value={createTitle}
                onChangeText={setCreateTitle}
                placeholder="房间标题（必填）"
                placeholderTextColor="#475569"
                autoCapitalize="none"
                maxLength={60}
                style={styles.input}
              />
              <Pressable
                style={[styles.btn, creating && styles.btnDisabled]}
                disabled={creating}
                onPress={() => void createRoom()}
              >
                <Text style={styles.btnText}>{creating ? "创建中…" : "创建并开播"}</Text>
              </Pressable>
            </View>
          ) : null}

          {setupError ? <Text style={styles.error}>{setupError}</Text> : null}
        </View>
      )}

      {error ? <Text style={styles.error}>{error}</Text> : null}

      {/* 已选定房间（路由带入 或 列表选中/新建）→ 开始直播 */}
      {roomId ? (
        <Pressable
          style={[styles.btn, busy && styles.btnDisabled]}
          disabled={busy}
          onPress={start}
        >
          <Text style={styles.btnText}>{busy ? "连接中…" : "开始直播"}</Text>
        </Pressable>
      ) : null}

      {!roomIdProp ? (
        <Pressable style={styles.backLink} onPress={onDone}>
          <Text style={styles.backText}>‹ 返回</Text>
        </Pressable>
      ) : null}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: "#0b0f17" },
  wrap: { flex: 1, backgroundColor: "#0b0f17" },
  form: { padding: 16, paddingBottom: 40 },
  center: { alignItems: "center", justifyContent: "center" },
  centerRow: { paddingVertical: 20, alignItems: "center" },
  heading: { color: "#e5e7eb", fontSize: 20, fontWeight: "700", marginBottom: 8 },
  hint: { color: "#64748b", fontSize: 12, lineHeight: 18, marginBottom: 16 },
  hintStrong: { color: "#94a3b8", fontWeight: "700" },
  sectionLabel: { color: "#8b97a8", fontSize: 13, marginBottom: 8, marginTop: 4 },
  input: {
    backgroundColor: "#141a24",
    color: "#e5e7eb",
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 14,
    marginBottom: 12,
  },
  btn: {
    backgroundColor: "#dc2626",
    borderRadius: 10,
    paddingVertical: 12,
    alignItems: "center",
    marginTop: 4,
  },
  btnDisabled: { opacity: 0.5 },
  btnText: { color: "#fff", fontSize: 15, fontWeight: "700" },
  endBtn: { backgroundColor: "#334155", marginTop: 12, marginHorizontal: 16 },
  endBtnText: { color: "#fecaca", fontSize: 15, fontWeight: "700" },
  error: { color: "#f87171", fontSize: 13, marginBottom: 12 },
  previewWrap: { flex: 1.1, backgroundColor: "#000" },
  tip: { color: "#64748b", fontSize: 13, marginTop: 8 },
  overlay: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: "rgba(0,0,0,.45)",
  },
  overlayText: { color: "#a7f3d0", fontSize: 14, marginTop: 8 },
  liveBadge: {
    position: "absolute",
    left: 12,
    top: 12,
    backgroundColor: "rgba(220,38,38,.9)",
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 6,
  },
  liveBadgeText: { color: "#fff", fontSize: 12, fontWeight: "700" },
  viewerBadge: {
    position: "absolute",
    left: 12,
    top: 44,
    backgroundColor: "rgba(0,0,0,.5)",
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 6,
  },
  viewerText: { color: "#e5e7eb", fontSize: 12 },
  connState: {
    position: "absolute",
    right: 12,
    top: 12,
    color: "#94a3b8",
    fontSize: 11,
    backgroundColor: "rgba(0,0,0,.5)",
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 4,
  },
  /* 弹幕 / 礼物 */
  chatBox: {
    maxHeight: 132,
    paddingHorizontal: 12,
    paddingTop: 6,
    backgroundColor: "rgba(15,21,32,.9)",
    borderTopWidth: 1,
    borderTopColor: "#1e293b",
  },
  chatEmpty: { color: "#475569", fontSize: 12, paddingVertical: 8 },
  chatLine: { color: "#cbd5e1", fontSize: 12, lineHeight: 16 },
  chatName: { color: "#60a5fa" },
  /* 连麦小窗 */
  pipRow: { position: "absolute", right: 10, bottom: 10, flexDirection: "row", gap: 6 },
  pip: { width: 104, borderRadius: 10, overflow: "hidden", backgroundColor: "#000", borderWidth: 1, borderColor: "rgba(148,163,184,.35)" },
  pipVideo: { width: "100%" },
  pipName: { color: "#e5e7eb", fontSize: 10, paddingHorizontal: 5, paddingVertical: 2, backgroundColor: "rgba(0,0,0,.55)" },
  /* 待处理状态条 */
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
  stripRequest: { borderColor: "rgba(10,132,255,.55)" },
  stripBusy: { borderColor: "rgba(94,92,230,.55)" },
  stripIcon: { fontSize: 18 },
  stripBody: { flex: 1 },
  stripTitle: { color: "#f1f5f9", fontSize: 13, fontWeight: "700" },
  stripSub: { color: "#94a3b8", fontSize: 11, marginTop: 1 },
  stripBtn: { paddingHorizontal: 10, paddingVertical: 6, borderRadius: 999, borderWidth: 1, borderColor: "#475569" },
  stripBtnText: { color: "#e2e8f0", fontSize: 12, fontWeight: "600" },
  stripBtnPrimary: { backgroundColor: "#2563eb", borderColor: "#2563eb" },
  stripBtnDanger: { borderColor: "rgba(255,69,58,.6)" },
  stripBtnTextDanger: { color: "#ff6b6b", fontSize: 12, fontWeight: "600" },
  tools: { flexDirection: "row", paddingHorizontal: 8, paddingTop: 6 },
  /* 弹层内容 */
  sheetError: { color: "#ff6b6b", fontSize: 12, marginBottom: 8 },
  sheetOk: { color: "#34d399", fontSize: 12, marginBottom: 8 },
  sheetHint: { color: "#8b97a8", fontSize: 12, lineHeight: 17, marginBottom: 10 },
  /* 付费直播设置 */
  paidRow: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", marginBottom: 10 },
  paidRowText: { color: "#e2e8f0", fontSize: 13 },
  paidLabel: { marginBottom: 6 },
  paidSwitch: { transform: [{ scaleX: 0.85 }, { scaleY: 0.85 }] },
  reqRow: { flexDirection: "row", alignItems: "center", gap: 8, padding: 10, borderRadius: 12, backgroundColor: "rgba(148,163,184,.07)", marginBottom: 8 },
  reqText: { flex: 1, color: "#e2e8f0", fontSize: 13 },
  seatRow: { flexDirection: "row", flexWrap: "wrap", gap: 10 },
  seatTile: { width: "47%", borderRadius: 12, overflow: "hidden", backgroundColor: "#0b0f17", borderWidth: 1, borderColor: "#22c55e" },
  seatVideo: { width: "100%" },
  seatFoot: { flexDirection: "row", alignItems: "center", paddingHorizontal: 8, paddingVertical: 6, gap: 6 },
  seatEmpty: { width: "47%", aspectRatio: 16 / 9, borderRadius: 12, alignItems: "center", justifyContent: "center", borderWidth: 1, borderColor: "#334155", borderStyle: "dashed" },
  seatEmptyIcon: { color: "#475569", fontSize: 22 },
  seatName: { flex: 1, color: "#cbd5e1", fontSize: 11 },
  disabled: { opacity: 0.5 },
  meta: { color: "#475569", fontSize: 12, textAlign: "center", paddingBottom: 12 },
  roomList: { marginBottom: 8 },
  roomCard: {
    backgroundColor: "#141a24",
    borderRadius: 10,
    borderWidth: 1,
    borderColor: "#26314a",
    padding: 12,
    marginBottom: 8,
  },
  roomCardActive: { borderColor: "#dc2626", backgroundColor: "#1a1420" },
  roomCardRow: { flexDirection: "row", alignItems: "center", justifyContent: "space-between" },
  roomTitle: { color: "#e5e7eb", fontSize: 14, fontWeight: "600", flex: 1 },
  roomLive: { color: "#f87171", fontSize: 11, marginLeft: 8 },
  roomIdText: { color: "#64748b", fontSize: 11, marginTop: 4 },
  roomSelected: { color: "#34d399", fontSize: 11, marginTop: 4, fontWeight: "600" },
  refreshLink: { alignSelf: "flex-start", paddingVertical: 4 },
  refreshText: { color: "#60a5fa", fontSize: 12 },
  createBox: { marginTop: 8 },
  backLink: { alignSelf: "flex-start", marginTop: 16, paddingVertical: 6 },
  backText: { color: "#64748b", fontSize: 14 },
});
