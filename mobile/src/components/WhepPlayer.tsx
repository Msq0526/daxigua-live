import { MediaStream, RTCPeerConnection, RTCView, registerGlobals } from "react-native-webrtc";
import React, { useCallback, useEffect, useRef, useState } from "react";
import { StyleSheet, Text, View } from "react-native";
import VideoPlayer from "./VideoPlayer";

// 原生模块在非 Expo Go 的裸工程里需手动挂到全局（幂等，可重复调用）
registerGlobals();

interface Props {
  /** WHEP(WebRTC) 低延迟地址；为空或失败时自动回落 HLS */
  whepUrl?: string;
  /** HLS(m3u8) 播放地址（兜底） */
  hlsUrl?: string;
  /** 是否在播（用于占位显示） */
  live?: boolean;
  /** 链路切换回调：webrtc | hls */
  onTransport?: (t: "webrtc" | "hls") => void;
}

const ICE_TIMEOUT_MS = 1500;

/**
 * 直播间播放器：WHEP(WebRTC) 低延迟优先，失败/不支持自动回落 HLS。
 * 逻辑与 web 端 Player.tsx 的 startWhep 一致：
 *  addTransceiver(recvonly) → createOffer → 等 ICE complete(≤1.5s)
 *  → POST SDP 到 whepUrl → setRemoteDescription(answer) → ontrack 绑 RTCView。
 */
export default function WhepPlayer({ whepUrl, hlsUrl, live, onTransport }: Props) {
  const [stream, setStream] = useState<string | null>(null);
  const [mode, setMode] = useState<"webrtc" | "hls" | "connecting">(
    whepUrl ? "connecting" : "hls",
  );
  const [error, setError] = useState("");
  const pcRef = useRef<RTCPeerConnection | null>(null);
  const sessionRef = useRef(0);

  // 上报链路切换
  useEffect(() => {
    if (mode === "webrtc" || mode === "hls") onTransport?.(mode);
  }, [mode, onTransport]);

  // 启动 WHEP：成功 → 显示 RTCView；失败 → 回落 HLS
  const startWhep = useCallback(async (sid: number) => {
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
    if (!res.ok) throw new Error(`whep ${res.status}`);
    const answer = await res.text();
    await pc.setRemoteDescription({ type: "answer", sdp: answer });
    // 远程轨道经 ontrack 绑定后即开始渲染
    setMode("webrtc");
  }, [whepUrl]);

  useEffect(() => {
    const sid = ++sessionRef.current;
    setError("");
    setStream(null);

    if (!whepUrl) {
      setMode("hls");
      return;
    }

    setMode("connecting");
    startWhep(sid).catch((e) => {
      if (sessionRef.current !== sid) return;
      console.error("[WhepPlayer] WHEP 失败，回落 HLS", whepUrl, (e as Error)?.message, e);
      pcRef.current?.close();
      pcRef.current = null;
      setError((e as Error).message);
      setMode("hls");
    });

    return () => {
      sessionRef.current++;
      pcRef.current?.close();
      pcRef.current = null;
    };
    // 仅依赖 whepUrl：hlsUrl 变化由下方 VideoPlayer 内部 replace 处理
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [whepUrl, startWhep]);

  // WHEP 未建立时回落 HLS（无 whepUrl 或建立失败）
  if (mode !== "webrtc") {
    return (
      <View style={styles.wrap}>
        <VideoPlayer src={hlsUrl} live={live} />
        {mode === "connecting" ? (
          <View style={styles.overlay}>
            <Text style={styles.overlayText}>⚡ 正在连接低延迟 WebRTC…</Text>
          </View>
        ) : null}
      </View>
    );
  }

  // WHEP 已建立：渲染 WebRTC 远端画面
  return (
    <View style={styles.wrap}>
      {stream ? (
        <RTCView
          style={StyleSheet.absoluteFill}
          streamURL={stream}
          objectFit="contain"
        />
      ) : (
        <View style={[styles.wrap, styles.center]}>
          <Text style={styles.tip}>正在接收 WebRTC 流…</Text>
        </View>
      )}
      {error ? <Text style={styles.errSmall}>{error}</Text> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { width: "100%", aspectRatio: 16 / 9, backgroundColor: "#000" },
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
