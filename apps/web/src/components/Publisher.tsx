import { useCallback, useEffect, useRef, useState } from "react";

/**
 * 主播端浏览器推流（WHIP）。
 *
 * getUserMedia 采集摄像头/麦克风 → RTCPeerConnection 加 sendonly 轨道 →
 * POST SDP offer 到 MediaMTX 的 /<streamKey>/whip → 应用 answer → 观众 WHEP 可拉。
 * 断开时发 WHIP DELETE + 停轨道 + 关闭 pc。
 */

type State = "idle" | "preparing" | "live" | "error";

interface Props {
  /** 完整 WHIP 推流地址（服务端下发，带房间的推流令牌 ?tok=…）——只下发给房主 / 管理员 */
  whipUrl?: string;
  /** 推流成功（房间置 active 由服务端 hook 完成） */
  onLive?: () => void;
  /** 推流结束 */
  onEnd?: () => void;
}

export default function Publisher({
  whipUrl,
  onLive,
  onEnd,
}: Props) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const pcRef = useRef<RTCPeerConnection | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const sessionUrlRef = useRef<string | null>(null);
  const [state, setState] = useState<State>("idle");
  const [errMsg, setErrMsg] = useState("");
  const [micOn, setMicOn] = useState(true);
  const [camOn, setCamOn] = useState(true);

  // 本地预览：video 元素在 state 变 live/error 后才挂载，故在 effect 里挂 srcObject
  // （原 bug：start() 里提前赋值时 video 尚未渲染，videoRef 为 null → 黑屏）
  useEffect(() => {
    if ((state === "live" || state === "error") && videoRef.current && streamRef.current) {
      videoRef.current.srcObject = streamRef.current;
      void videoRef.current.play().catch(() => {});
    }
  }, [state]);

  const teardown = useCallback(() => {
    const url = sessionUrlRef.current;
    if (url) {
      // WHIP DELETE：让 MediaMTX 立即释放路径
      void fetch(url, { method: "DELETE" }).catch(() => {});
      sessionUrlRef.current = null;
    }
    pcRef.current?.close();
    pcRef.current = null;
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    if (videoRef.current) videoRef.current.srcObject = null;
  }, []);

  useEffect(() => () => teardown(), [teardown]);

  const start = useCallback(async () => {
    if (!whipUrl || state !== "idle") return;
    setState("preparing");
    setErrMsg("");
    try {
      const media = await navigator.mediaDevices.getUserMedia({
        video: { width: { ideal: 1280 }, height: { ideal: 720 }, facingMode: "user" },
        audio: { echoCancellation: true, noiseSuppression: true },
      });
      streamRef.current = media;

      const pc = new RTCPeerConnection({
        iceServers: [], // 本机/内网部署无需 STUN；跨网再配
      });
      pcRef.current = pc;
      media.getTracks().forEach((track) => pc.addTrack(track, media));

      // 先 setLocalDescription 再等 ICE 收集：候选是在这之后才开始收集的
      // （原实现把等待放在 createOffer 之前，那时状态恒为 new，白等 1.5s 且 offer 里没有候选）
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      await new Promise<void>((resolve) => {
        if (pc.iceGatheringState === "complete") return resolve();
        const done = () => resolve();
        pc.addEventListener("icegatheringstatechange", () => {
          if (pc.iceGatheringState === "complete") done();
        });
        setTimeout(done, 1500); // 兜底
      });

      // 推流地址带房间的推流令牌（服务端下发）：知道路径名不等于能推流
      const res = await fetch(whipUrl, {
        method: "POST",
        headers: { "Content-Type": "application/sdp" },
        body: pc.localDescription?.sdp ?? "",
      });
      if (!res.ok) {
        const txt = await res.text().catch(() => "");
        // 详细原因只进控制台，不弹给用户
        console.warn(`[Publisher] WHIP ${res.status}: ${txt.slice(0, 200)}`);
        throw new Error("推流连接失败，请重试");
      }
      const answerSdp = await res.text();
      await pc.setRemoteDescription({ type: "answer", sdp: answerSdp });

      // WHIP 标准头：Location 是会话 URL，用于 DELETE（带上同一个令牌，流服务器才认）
      const loc = res.headers.get("Location");
      if (loc) {
        const session = new URL(loc, whipUrl);
        const tok = new URL(whipUrl, window.location.origin).searchParams.get("tok");
        if (tok && !session.searchParams.has("tok")) session.searchParams.set("tok", tok);
        sessionUrlRef.current = session.toString();
      }

      // 本地预览由上方 useEffect 在 state 变 live 后挂载（video 元素此时才渲染）

      pc.addEventListener("iceconnectionstatechange", () => {
        if (["failed", "disconnected", "closed"].includes(pc.iceConnectionState)) {
          setState("error");
          setErrMsg(`连接断开：${pc.iceConnectionState}`);
          teardown();
          onEnd?.();
        }
      });

      setState("live");
      onLive?.();
    } catch (e) {
      teardown();
      setState("error");
      setErrMsg(e instanceof Error ? e.message : String(e));
    }
  }, [whipUrl, state, teardown, onLive, onEnd]);

  const stop = useCallback(() => {
    teardown();
    setState("idle");
    setErrMsg("");
    onEnd?.();
  }, [teardown, onEnd]);

  const toggleMic = () => {
    const t = streamRef.current?.getAudioTracks()[0];
    if (t) {
      t.enabled = !t.enabled;
      setMicOn(t.enabled);
    }
  };
  const toggleCam = () => {
    const t = streamRef.current?.getVideoTracks()[0];
    if (t) {
      t.enabled = !t.enabled;
      setCamOn(t.enabled);
    }
  };

  // 没有推流地址（不是房主 / 管理员，或服务端未下发）就不渲染开播面板
  if (!whipUrl) return null;

  return (
    <div className="card publisher-card">
      <h3>📡 开始直播（浏览器推流）</h3>
      <p className="muted">
        使用摄像头/麦克风直接开播，观众进房间即可观看。也可以用下方 RTMP 地址 + OBS 推流。
      </p>

      {state === "idle" && (
        <button className="btn-primary" onClick={start}>
          🎬 开播
        </button>
      )}

      {state === "preparing" && (
        <p>⏳ 正在请求摄像头/麦克风并建立连接…</p>
      )}

      {(state === "live" || state === "error") && (
        <div className="publisher-preview">
          <video
            ref={videoRef}
            autoPlay
            muted
            playsInline
            style={{ width: "100%", maxWidth: 640, borderRadius: 8, background: "#000" }}
          />
          <div className="publisher-controls">
            <span className="live-badge">
              {state === "live" ? "🔴 直播中" : "⚠️ 已断开"}
            </span>
            <button onClick={toggleMic}>{micOn ? "🎙️ 关麦" : "🔇 开麦"}</button>
            <button onClick={toggleCam}>{camOn ? "📷 关摄像头" : "📷 开摄像头"}</button>
            <button className="btn-danger" onClick={stop}>
              ⏹️ 结束直播
            </button>
          </div>
          {state === "error" && <p className="alert-error">{errMsg}</p>}
        </div>
      )}
    </div>
  );
}
