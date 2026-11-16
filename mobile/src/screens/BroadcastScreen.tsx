import {
  MediaStream,
  RTCPeerConnection,
  RTCRtpSender,
  RTCView,
  mediaDevices,
  registerGlobals,
} from "react-native-webrtc";
import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { roomApi, type RoomListItem } from "../api/client";
import { MEDIA_HOST, normalizeWhep } from "../config";
import {
  applyBeautyParams,
  restoreBeautyParams,
  saveBeautyParams,
  type BeautyParams,
} from "../utils/beauty";
import BeautyPanel from "../components/BeautyPanel";

// 原生模块在非 Expo Go 的裸工程里需手动挂到全局（幂等，可重复调用）
registerGlobals();

interface Props {
  /** 从路由参数直接带进来的房间 id（优先使用） */
  roomId?: string | null;
  /** 结束直播后回调（返回上一页） */
  onDone?: () => void;
}

const ICE_WAIT_MS = 2000;
/** 模拟器里访问宿主机 MediaMTX 必须用 10.0.2.2 */
const whipUrlFor = (streamKey: string) =>
  `http://${MEDIA_HOST}:8889/${streamKey}/whip`;

type Phase = "idle" | "connecting" | "live" | "error";

/**
 * 主播推流页：react-native-webrtc 采集摄像头/麦克风，走 WHIP 推到 MediaMTX。
 * 顺序与浏览器已验证版一致（Vanilla ICE，非 trickle）：
 *  getUserMedia → addTrack → createOffer → setLocalDescription
 *  → 等 ICE complete(≤2s 兜底) → POST SDP 到 /whip → setRemoteDescription(answer)
 */
export default function BroadcastScreen({ roomId: roomIdProp, onDone }: Props) {
  const [roomId, setRoomId] = useState(roomIdProp ?? "");
  const [room, setRoom] = useState<(RoomListItem & { streamKey?: string }) | null>(
    null,
  );
  const [phase, setPhase] = useState<Phase>("idle");
  const [error, setError] = useState("");
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [connState, setConnState] = useState("");

  const pcRef = useRef<RTCPeerConnection | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const sessionRef = useRef(0);
  const busy = phase === "connecting";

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

  const start = useCallback(async () => {
    const rid = roomId.trim();
    if (!rid) {
      setError("请先填写房间 ID");
      return;
    }
    setError("");
    const sid = ++sessionRef.current;
    setPhase("connecting");
    setConnState("");

    let pc: RTCPeerConnection | null = null;
    try {
      // 1. 拿 streamKey（仅房主可见）
      const info = await roomApi.get(rid);
      if (sessionRef.current !== sid) return;
      const streamKey = info.streamKey;
      if (!streamKey) throw new Error("未拿到 streamKey（可能不是房主）");
      setRoom(info);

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
      pc.onconnectionstatechange = () => setConnState(pcRef.current?.connectionState ?? "");
      stream.getTracks().forEach((track) => pc!.addTrack(track, stream));

      // 3.5 视频编码偏好 H264（MediaMTX 的 HLS muxer 对 VP8 不出视频变体，
      //     H264 才能同时供 WHIP/WHEP 与 HLS 播放；模拟器上软编码兜底可用）
      try {
        // RTCRtpCodecCapability（含 _mimeType 私有字段）从包内直接引用会破坏类型，
        // 这里取运行时真实类（require 绕过类型层），按其 constructor 形状构造
        const RTCRtpCodecCapabilityImpl = require("react-native-webrtc/lib/module/RTCRtpCodecCapability.js")
          .default as new (init: { mimeType: string }) => unknown;
        const caps = RTCRtpSender.getCapabilities("video");
        const h264 = (caps?.codecs ?? [])
          .map((c) => c.mimeType)
          .filter((m) => m.toLowerCase() === "video/h264")
          .map((m) => new RTCRtpCodecCapabilityImpl({ mimeType: m }));
        if (h264.length) {
          pc.getTransceivers().forEach((t) => {
            const kind = (t as unknown as { receiver?: { track?: { kind?: string } } })
              .receiver?.track?.kind;
            if (kind === "video") t.setCodecPreferences(h264 as never);
          });
        }
      } catch (e) {
        // 编码协商失败不阻断开播（最坏情况退回默认编码，仅影响 HLS）
        console.warn("setCodecPreferences(H264) failed:", e);
      }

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

      // 5. WHIP：POST offer SDP → 拿 answer SDP（地址经 normalizeWhep 兜底换 host）
      const res = await fetch(normalizeWhep(whipUrlFor(streamKey))!, {
        method: "POST",
        headers: { "Content-Type": "application/sdp" },
        body: pc.localDescription?.sdp ?? offer.sdp,
      });
      if (!res.ok) throw new Error(`WHIP 推流失败(${res.status})`);
      const answer = await res.text();
      if (sessionRef.current !== sid) return;

      await pc.setRemoteDescription({ type: "answer", sdp: answer });
      setPhase("live"); // 具体 connectionState 由 onconnectionstatechange 持续更新
    } catch (e) {
      if (sessionRef.current !== sid) return;
      setError((e as Error).message || String(e));
      setPhase("error");
      // 清理本次会话资源（不动 sessionRef，避免误伤下一次尝试）
      pc?.close();
      if (pcRef.current === pc) pcRef.current = null;
      streamRef.current?.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
      setPreviewUrl(null);
    }
  }, [roomId]);

  const end = useCallback(() => {
    stop();
    onDone?.();
  }, [stop, onDone]);

  if (phase === "live" || phase === "connecting") {
    return (
      <View style={styles.root}>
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
          {connState ? <Text style={styles.connState}>{connState}</Text> : null}
        </View>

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

  return (
    <ScrollView style={styles.wrap} contentContainerStyle={styles.form}>
      <Text style={styles.heading}>开播</Text>
      <Text style={styles.hint}>
        输入自己是房主的房间 ID，拿到 streamKey 后摄像头画面会经 WHIP 推到 MediaMTX
      </Text>
      <Text style={styles.inputLabel}>房间 ID</Text>
      <TextInput
        value={roomId}
        onChangeText={setRoomId}
        placeholder="例如 room_mwemod9k3c093425"
        placeholderTextColor="#475569"
        autoCapitalize="none"
        autoCorrect={false}
        style={styles.input}
      />
      {error ? <Text style={styles.error}>{error}</Text> : null}
      <Pressable
        style={[styles.btn, busy && styles.btnDisabled]}
        disabled={busy}
        onPress={start}
      >
        <Text style={styles.btnText}>{busy ? "连接中…" : "开始直播"}</Text>
      </Pressable>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: "#0b0f17" },
  wrap: { flex: 1, backgroundColor: "#0b0f17" },
  form: { padding: 16, paddingBottom: 40 },
  center: { alignItems: "center", justifyContent: "center" },
  heading: { color: "#e5e7eb", fontSize: 20, fontWeight: "700", marginBottom: 8 },
  hint: { color: "#64748b", fontSize: 12, lineHeight: 18, marginBottom: 16 },
  inputLabel: { color: "#8b97a8", fontSize: 13, marginBottom: 6 },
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
  endBtn: { backgroundColor: "#334155", marginTop: 16, marginHorizontal: 16 },
  endBtnText: { color: "#fecaca", fontSize: 15, fontWeight: "700" },
  error: { color: "#f87171", fontSize: 13, marginBottom: 12 },
  previewWrap: { flex: 1, backgroundColor: "#000" },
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
  meta: { color: "#475569", fontSize: 12, textAlign: "center", paddingBottom: 12 },
});
