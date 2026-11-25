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
  Text,
  TextInput,
  View,
} from "react-native";
import {
  danmakuApi,
  loadToken,
  roomApi,
  watchHeartbeat,
  type DanmakuItem,
  type RoomDetail,
} from "../api/client";
import { mediaHost, mediaSecure, normalizeStreamUrl, socketBase } from "../config";
import {
  restoreBeautyParams,
  saveBeautyParams,
  type BeautyParams,
} from "../utils/beauty";
import BeautyPanel from "../components/BeautyPanel";
import MicBoard from "../components/MicBoard";
import PvBoard from "../components/PvBoard";
import { useWhipPublish } from "../hooks/useWhipPublish";
import { useMic, usePvCall } from "../hooks/useRoomInteractions";
import { preferH264 } from "../webrtc/whip-publish";
import { giftEmoji } from "../lib/gift-emoji";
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
    return `推流失败：MediaMTX 未就绪或推流地址错误${code ? `（HTTP ${code}）` : ""}，请确认后端已启动`;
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
    return "网络错误：无法连接服务器，请检查网络或后端地址";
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
 */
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

  // ---- 美颜：仅 Android 有原生 GPU 处理器（BeautyProcessor 挂 videoEffects 管道）----
  const beautySupported = Platform.OS === "android";
  const [beautyParams, setBeautyParams] = useState<BeautyParams>({
    enabled: true,
    smooth: 60,
    white: 30,
    pink: 20,
  });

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
  const pvWhip = pv.view?.ownerView?.active
    ? normalizeStreamUrl(pv.view.ownerView.active.ownerWhipUrl)
    : undefined;
  const pvPubError = useWhipPublish(live ? pvWhip : undefined, streamRef.current?.getTracks());

  // ---- 直播中的房间消息：弹幕 / 礼物 / 在线人数 / 麦位与通话变化 ----
  const [chat, setChat] = useState<DanmakuItem[]>([]);
  const [viewers, setViewers] = useState(0);
  const micRefreshRef = useRef(mic.refresh);
  micRefreshRef.current = mic.refresh;
  const pvRefreshRef = useRef(pv.refresh);
  pvRefreshRef.current = pv.refresh;
  useEffect(() => {
    if (!live || !roomId) return;
    let socket: Socket | null = null;
    let cancelled = false;

    // 进场先把最近弹幕拉出来（服务端倒序返回，显示时翻回正序）
    danmakuApi
      .recent(roomId)
      .then((h) => {
        if (!cancelled) setChat([...h].reverse().slice(-30));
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
      // 处理器内部参数经 BeautyController 实时控制，关闭/全 0 时原帧直通零损耗。
      if (beautySupported) {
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

  if (live || phase === "connecting") {
    return (
      <View style={[styles.root, { paddingBottom: insets.bottom }]}>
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
              <Text style={styles.overlayText}>正在推流（WHIP）…</Text>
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
        </View>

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

        <ScrollView style={styles.panel} contentContainerStyle={{ paddingBottom: 4 }}>
          <PvBoard pv={pv} publishError={pvPubError} compact />
          <MicBoard
            mic={mic.info}
            playSid={playSid}
            busy={mic.busy}
            error={mic.error}
            role="owner"
            onEnd={mic.end}
            onApprove={(id) => mic.approve(id, true)}
            onReject={(id) => mic.approve(id, false)}
          />
        </ScrollView>

        <BeautyPanel
          params={beautyParams}
          onChange={onBeautyChange}
          supported={beautySupported}
        />

        <Pressable style={[styles.btn, styles.endBtn]} onPress={end}>
          <Text style={styles.endBtnText}>结束直播</Text>
        </Pressable>

        <Text style={styles.meta} numberOfLines={1}>
          {room?.title ?? roomId} · WHIP 推流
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
            房间 <Text style={styles.hintStrong}>{roomId}</Text>：点击下方按钮，摄像头画面会经
            WHIP 推到 MediaMTX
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
  /* 连麦 / 私密通话面板（可滚动，避免把结束按钮挤出屏幕） */
  panel: { flex: 1 },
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
