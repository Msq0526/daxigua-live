import { MediaStream, RTCPeerConnection, RTCView, registerGlobals } from "react-native-webrtc";
import React, { useCallback, useEffect, useRef, useState } from "react";
import { StyleSheet, Text, View, type StyleProp, type ViewStyle } from "react-native";
import VideoPlayer from "./VideoPlayer";

// 原生模块在非 Expo Go 的裸工程里需手动挂到全局（幂等，可重复调用）
registerGlobals();

interface Props {
  /** WHEP(WebRTC) 低延迟地址（要带播放凭据 ?tok=，见 config.withPlayToken）；为空或失败时自动回落 HLS */
  whepUrl?: string;
  /** HLS(m3u8) 播放地址（兜底，同样要带播放凭据） */
  hlsUrl?: string;
  /** 是否在播（用于占位显示；流还没就绪时的重试也只在「在播」时做） */
  live?: boolean;
  /**
   * 被拦停（试看到期 / 余额不足 / 付费墙）：主动断流并停掉 HLS，而不是只在上面盖一层遮罩——
   * 遮罩挡不住声音，也挡不住拆掉界面后继续拉流
   */
  blocked?: boolean;
  /** 链路切换回调：webrtc | hls */
  onTransport?: (t: "webrtc" | "hls") => void;
  /** 容器样式覆盖（小窗：麦位 / 私密通话画中画） */
  style?: StyleProp<ViewStyle>;
  /** 原生控制条（播放 / 全屏）：主播放器开着；小窗关掉 */
  controls?: boolean;
  /** 撑满父容器（全屏通话页用），不用 16:9 的固定比例 */
  fill?: boolean;
  /** 画面填充方式：直播默认 contain（不裁切），一对一通话用 cover（铺满屏幕） */
  objectFit?: "contain" | "cover";
}

const ICE_TIMEOUT_MS = 1500;
/**
 * 流还没上来时 WHEP 返回 404——麦位刚通过审批、通话刚接通、主播刚开播的那几秒都是这样。
 * 以前一拿到 404 就永久回落 HLS，而 HLS 源当时同样不存在、之后也不会再试，小窗就一直黑着
 * （真机实测：主播同意连麦后，麦位画面始终不出来）。
 */
const NOT_READY_RETRIES = 14;
const NOT_READY_RETRY_MS = 2500;

class StreamNotReady extends Error {}

/**
 * 直播间播放器：WHEP(WebRTC) 低延迟优先，失败/不支持自动回落 HLS。
 * 逻辑与 web 端 Player.tsx 的 startWhep 一致：
 *  addTransceiver(recvonly) → createOffer → 等 ICE complete(≤1.5s)
 *  → POST SDP 到 whepUrl → setRemoteDescription(answer) → ontrack 绑 RTCView。
 */
export default function WhepPlayer({
  whepUrl,
  hlsUrl,
  live,
  blocked = false,
  onTransport,
  style,
  controls = true,
  fill = false,
  objectFit = "contain",
}: Props) {
  const [stream, setStream] = useState<string | null>(null);
  const base = fill ? styles.fill : styles.wrap;
  const [mode, setMode] = useState<"webrtc" | "hls" | "connecting">(
    whepUrl ? "connecting" : "hls",
  );
  const [error, setError] = useState("");
  const pcRef = useRef<RTCPeerConnection | null>(null);
  const sessionRef = useRef(0);
  /** WHEP 会话地址：断开时 DELETE 一下，流服务器立刻释放这一路（不等 ICE 超时） */
  const sessionUrlRef = useRef("");

  const closeSession = useCallback(() => {
    const pc = pcRef.current;
    pcRef.current = null;
    pc?.close();
    const sessionUrl = sessionUrlRef.current;
    sessionUrlRef.current = "";
    if (sessionUrl) fetch(sessionUrl, { method: "DELETE" }).catch(() => undefined);
  }, []);

  // 上报链路切换
  useEffect(() => {
    if (mode === "webrtc" || mode === "hls") onTransport?.(mode);
  }, [mode, onTransport]);

  // 启动 WHEP：成功 → 显示 RTCView；失败 → 回落 HLS
  const startWhep = useCallback(
    async (sid: number) => {
      if (!whepUrl) throw new Error("no whep url");

      const pc = new RTCPeerConnection({ iceServers: [] });
      pcRef.current = pc;
      pc.addTransceiver("video", { direction: "recvonly" });
      pc.addTransceiver("audio", { direction: "recvonly" });

      pc.ontrack = (ev) => {
        if (sessionRef.current !== sid) return;
        // RTCTrackEvent（运行时真实类型）；d.ts 把它放宽为 Event<string>
        const streams = (ev as unknown as { streams?: MediaStream[] }).streams;
        const ms = streams?.[0];
        if (ms) setStream(ms.toURL());
      };

      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);

      // WHEP 需要完整 offer（非 trickle）：等 ICE 收集完成，最多等 1.5s
      await new Promise<void>((resolve) => {
        if (pc.iceGatheringState === "complete") return resolve();
        const done = () => {
          if (pc.iceGatheringState === "complete") {
            pc.removeEventListener("icegatheringstatechange", done);
            resolve();
          }
        };
        pc.addEventListener("icegatheringstatechange", done);
        setTimeout(resolve, ICE_TIMEOUT_MS);
      });
      if (sessionRef.current !== sid) throw new Error("stale session");

      const res = await fetch(whepUrl, {
        method: "POST",
        headers: { "Content-Type": "application/sdp" },
        body: pc.localDescription?.sdp ?? offer.sdp,
      });
      if (!res.ok) {
        // 401/403 = 播放凭据无效 / 过期 / 已被吊销：这是「不给看」，不是链路问题——不回落 HLS（同样会被拒）
        if (res.status === 401 || res.status === 403) {
          const e = new Error("denied") as Error & { denied?: boolean };
          e.denied = true;
          throw e;
        }
        if (res.status === 404) throw new StreamNotReady("whep 404");
        throw new Error(`whep ${res.status}`);
      }
      sessionUrlRef.current = res.headers.get("Location") ?? "";
      const answer = await res.text();
      await pc.setRemoteDescription({ type: "answer", sdp: answer });
      // 远程轨道经 ontrack 绑定后即开始渲染
      setMode("webrtc");
    },
    [whepUrl],
  );

  useEffect(() => {
    if (blocked) {
      // 被拦停：断掉 WebRTC 会话，HLS 也不再给地址（VideoPlayer 收到空地址会暂停）
      sessionRef.current++;
      setStream(null);
      closeSession();
      setMode("hls");
      return;
    }

    const sid = ++sessionRef.current;
    setError("");
    setStream(null);

    if (!whepUrl) {
      setMode("hls");
      return;
    }

    setMode("connecting");
    let attempts = 0;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    const attempt = () => {
      startWhep(sid).catch((e: Error & { denied?: boolean }) => {
        if (sessionRef.current !== sid) return;
        closeSession();
        // 流还没上来：等一会儿再试（只在房间确实在播时；没开播直接走 HLS 的「未开播」占位）
        if (e instanceof StreamNotReady && live && attempts < NOT_READY_RETRIES) {
          attempts += 1;
          retryTimer = setTimeout(attempt, NOT_READY_RETRY_MS);
          return;
        }
        // 日志里不打完整地址：地址里带着播放凭据
        console.warn("[WhepPlayer] WHEP 失败，回落 HLS", e.message);
        setError(e.message);
        setMode("hls");
      });
    };
    attempt();

    return () => {
      sessionRef.current++;
      if (retryTimer) clearTimeout(retryTimer);
      closeSession();
    };
  }, [whepUrl, startWhep, blocked, closeSession, live]);

  // WHEP 未建立时回落 HLS（无 whepUrl 或建立失败）；被拦停时暂停
  if (mode !== "webrtc") {
    return (
      <View style={[base, style]}>
        <VideoPlayer src={hlsUrl} live={live} paused={blocked} controls={controls} />
        {mode === "connecting" && !blocked ? (
          <View style={styles.overlay}>
            <Text style={styles.overlayText}>⚡ 正在连接低延迟 WebRTC…</Text>
          </View>
        ) : null}
      </View>
    );
  }

  // WHEP 已建立：渲染 WebRTC 远端画面
  return (
    <View style={[base, style]}>
      {stream ? (
        <RTCView
          style={StyleSheet.absoluteFill}
          streamURL={stream}
          objectFit={objectFit}
        />
      ) : (
        <View style={[base, styles.center]}>
          <Text style={styles.tip}>正在接收 WebRTC 流…</Text>
        </View>
      )}
      {error ? <Text style={styles.errSmall}>{error}</Text> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { width: "100%", aspectRatio: 16 / 9, backgroundColor: "#000" },
  fill: { flex: 1, width: "100%", backgroundColor: "#000" },
  center: { alignItems: "center", justifyContent: "center" },
  tip: { color: "#e5e7eb", fontSize: 14 },
  overlay: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: "rgba(0,0,0,.4)",
  },
  overlayText: { color: "#a7f3d0", fontSize: 13 },
  errSmall: {
    position: "absolute",
    bottom: 4,
    left: 8,
    color: "#fca5a5",
    fontSize: 10,
  },
});
