import { useCallback, useEffect, useRef, useState } from "react";

/**
 * WHIP 推流组件（1v1 私密通话·发起者端）：
 * getUserMedia(摄像头+麦克风) → RTCPeerConnection（SendOnly）→ POST SDP 到 WHIP 端点。
 * 视频画面本地预览；通话结束/组件卸载时停止轨道并关闭连接。
 */
export default function WhipPublisher({
  whipUrl,
  muted = true,
  onStop,
}: {
  whipUrl: string;
  /** 本地预览静音（默认静音防回声） */
  muted?: boolean;
  /** 推流异常回调（上层提示/降级） */
  onStop?: (reason: string) => void;
}) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const pcRef = useRef<RTCPeerConnection | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const [status, setStatus] = useState<"connecting" | "live" | "error">("connecting");

  const cleanup = useCallback(() => {
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    pcRef.current?.close();
    pcRef.current = null;
  }, []);

  useEffect(() => {
    if (!whipUrl) return;
    let cancelled = false;
    let restartTimer: ReturnType<typeof setTimeout> | null = null;

    const start = async () => {
      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          video: { width: { ideal: 640 }, height: { ideal: 480 } },
          audio: true,
        });
        if (cancelled) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }
        streamRef.current = stream;
        if (videoRef.current) {
          videoRef.current.srcObject = stream;
          void videoRef.current.play().catch(() => undefined);
        }

        const pc = new RTCPeerConnection();
        stream.getTracks().forEach((t) => pc.addTrack(t, stream));
        pcRef.current = pc;

        pc.oniceconnectionstatechange = () => {
          const st = pc.iceConnectionState;
          if (cancelled) return;
          if (st === "connected" || st === "completed") setStatus("live");
          if (st === "failed" || st === "disconnected" || st === "closed") {
            setStatus("error");
            cleanup();
            onStop?.("连接断开");
            restartTimer = setTimeout(() => void start(), 4000);
          }
        };

        // WHIP：createOffer → POST SDP → 应用 answer（非 trickle，收集完 ICE 再发）
        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        const candidates: RTCIceCandidate[] = [];
        pc.onicecandidate = (e) => {
          if (e.candidate) candidates.push(e.candidate);
        };
        // 等 ICE 收集完成（上限 2s，直播场景足够拿到可用候选）
        await new Promise<void>((r) => setTimeout(r, 2000));
        for (const c of candidates) {
          try {
            await pc.addIceCandidate(c);
          } catch {
            /* 候选应用失败忽略 */
          }
        }
        const resp = await fetch(whipUrl, {
          method: "POST",
          headers: { "Content-Type": "application/sdp" },
          body: pc.localDescription?.sdp ?? "",
        });
        if (!resp.ok) throw new Error(`WHIP HTTP ${resp.status}`);
        const answerSdp = await resp.text();
        await pc.setRemoteDescription({ type: "answer", sdp: answerSdp });
        if (!cancelled) setStatus("live");
      } catch (e) {
        if (cancelled) return;
        setStatus("error");
        cleanup();
        onStop?.(e instanceof Error ? e.message : "推流失败");
        restartTimer = setTimeout(() => void start(), 4000);
      }
    };

    void start();
    return () => {
      cancelled = true;
      if (restartTimer) clearTimeout(restartTimer);
      cleanup();
    };
    // whipUrl 变化（换通话）时重建推流
  }, [whipUrl, cleanup, onStop]);

  return (
    <div style={{ position: "relative", width: "100%", aspectRatio: "4 / 3", background: "#111", borderRadius: 12, overflow: "hidden" }}>
      <video ref={videoRef} autoPlay playsInline muted={muted} style={{ width: "100%", height: "100%", objectFit: "cover" }} />
      <span
        style={{
          position: "absolute",
          top: 8,
          right: 10,
          fontSize: 11,
          fontWeight: 700,
          color: status === "live" ? "#69f0ae" : status === "connecting" ? "#ffd60a" : "#ff6b6b",
          textShadow: "0 1px 4px rgba(0,0,0,.8)",
        }}
      >
        {status === "live" ? "● 通话中" : status === "connecting" ? "连接中…" : "重连中…"}
      </span>
    </div>
  );
}
