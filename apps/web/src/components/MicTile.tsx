import { useCallback, useEffect, useRef, useState } from "react";
import type Hls from "hls.js";

const RETRY_MS = 4000;

// hls.js 模块级单例加载（同 Player.tsx）：断流重试时只解析一次动态 import
let hlsModule: Promise<typeof import("hls.js")> | null = null;
function loadHls(): Promise<typeof import("hls.js")> {
  hlsModule ??= import("hls.js").catch((err) => {
    hlsModule = null;
    throw err;
  });
  return hlsModule;
}

interface MicTileProps {
  /** WHEP 低延迟地址；为空或失败时自动回落 HLS */
  whepUrl?: string;
  /** HLS 播放地址（如 /hls/<streamKey>/index.m3u8，走 server 代理） */
  playbackUrl?: string;
  /** 连麦推流密钥；无则视为“尚未开流”，显示占位 */
  streamKey?: string;
  userName: string;
}

/**
 * 单个连麦小画面（画中画）：
 * - WHEP-first（RTCPeerConnection → POST SDP → ontrack 绑 srcObject），失败回落 HLS
 * - 默认静音（避免 autoplay 被浏览器拦截），点击开声音
 * - streamKey / playbackUrl / whepUrl 后端未就绪时为 undefined → 显示「等待画面…」占位
 */
export default function MicTile({ whepUrl, playbackUrl, streamKey, userName }: MicTileProps) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const hlsRef = useRef<Hls | null>(null);
  const pcRef = useRef<RTCPeerConnection | null>(null);
  const sessionRef = useRef(0);
  const retryRef = useRef<ReturnType<typeof setTimeout>>();

  const [muted, setMuted] = useState(true);
  const [connecting, setConnecting] = useState(true);
  const [playing, setPlaying] = useState(false);

  // 后端未给 playbackUrl 时，用 streamKey 推导 HLS 代理地址
  const src = playbackUrl ?? (streamKey ? `/hls/${streamKey}/index.m3u8` : undefined);
  const hasSignal = Boolean(whepUrl || src);

  const start = useCallback(() => {
    const video = videoRef.current;
    if (!video) return;
    const sid = ++sessionRef.current;
    clearTimeout(retryRef.current);
    setConnecting(true);
    hlsRef.current?.destroy();
    hlsRef.current = null;
    pcRef.current?.close();
    pcRef.current = null;
    video.srcObject = null;
    video.removeAttribute("src");

    const scheduleRetry = () => {
      if (sessionRef.current !== sid) return;
      setConnecting(true);
      clearTimeout(retryRef.current);
      retryRef.current = setTimeout(start, RETRY_MS);
    };

    // WHEP：完整 offer（非 trickle），失败/超时回落 HLS
    const startWhep = async () => {
      if (!video || !whepUrl) throw new Error("no whep url");
      const pc = new RTCPeerConnection({ iceServers: [] });
      pcRef.current = pc;
      pc.addTransceiver("video", { direction: "recvonly" });
      pc.addTransceiver("audio", { direction: "recvonly" });
      pc.ontrack = (ev) => {
        if (sessionRef.current !== sid) return;
        if (video.srcObject !== ev.streams[0]) video.srcObject = ev.streams[0];
        void video.play().catch(() => undefined);
      };

      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      await new Promise<void>((resolve) => {
        if (pc.iceGatheringState === "complete") return resolve();
        const done = () => {
          if (pc.iceGatheringState === "complete") {
            pc.removeEventListener("icegatheringstatechange", done);
            resolve();
          }
        };
        pc.addEventListener("icegatheringstatechange", done);
        setTimeout(resolve, 1500);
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
    };

    const startWithHls = loadHls().then(({ default: HlsCls }) => {
      if (sessionRef.current !== sid) return;
      if (!src) {
        // 无 HLS 地址：仅当 WHEP 存在时继续重试 WHEP，否则等占位
        scheduleRetry();
        return;
      }
      if (HlsCls.isSupported()) {
        const hls = new HlsCls({
          lowLatencyMode: true,
          liveDurationInfinity: true,
          manifestLoadingMaxRetry: 2,
          fragLoadingMaxRetry: 3,
        });
        hls.loadSource(src);
        hls.attachMedia(video);
        hls.on(HlsCls.Events.ERROR, (_e, data) => {
          if (!data.fatal || sessionRef.current !== sid) return;
          if (data.type === HlsCls.ErrorTypes.MEDIA_ERROR) {
            hls.recoverMediaError();
          } else {
            hls.destroy();
            if (hlsRef.current === hls) hlsRef.current = null;
            scheduleRetry();
          }
        });
        hlsRef.current = hls;
        video.play().catch(() => undefined);
        return;
      }
      // 兜底：原生 HLS（iOS Safari）
      if (video.canPlayType("application/vnd.apple.mpegurl")) {
        video.src = src;
        video.play().catch(() => undefined);
        return;
      }
      scheduleRetry();
    });
    const useHls = () => void startWithHls.catch(() => scheduleRetry());

    if (whepUrl && typeof RTCPeerConnection !== "undefined") {
      startWhep()
        .then(() => {
          if (sessionRef.current === sid) setConnecting(false);
        })
        .catch(() => {
          if (sessionRef.current !== sid) return;
          pcRef.current?.close();
          pcRef.current = null;
          useHls();
        });
    } else {
      useHls();
    }
  }, [src, whepUrl]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    const onPlaying = () => {
      setPlaying(true);
      setConnecting(false);
    };
    const onPause = () => setPlaying(false);
    const onWaiting = () => setConnecting(true);
    video.addEventListener("playing", onPlaying);
    video.addEventListener("pause", onPause);
    video.addEventListener("waiting", onWaiting);
    if (hasSignal) start();
    return () => {
      sessionRef.current++;
      clearTimeout(retryRef.current);
      video.removeEventListener("playing", onPlaying);
      video.removeEventListener("pause", onPause);
      video.removeEventListener("waiting", onWaiting);
      hlsRef.current?.destroy();
      hlsRef.current = null;
      pcRef.current?.close();
      pcRef.current = null;
    };
  }, [start, hasSignal]);

  const toggleMute = () => {
    const v = videoRef.current;
    if (!v) return;
    v.muted = !v.muted;
    setMuted(v.muted);
  };

  return (
    <div className="mic-tile" title={`${userName} 连麦画面`}>
      {hasSignal ? (
        <video ref={videoRef} autoPlay playsInline muted onClick={toggleMute} />
      ) : (
        <div className="mic-tile-placeholder">
          <span style={{ fontSize: 22 }}>🎙️</span>
          <span className="small">等待画面…</span>
        </div>
      )}

      {hasSignal && connecting && !playing && (
        <div className="mic-tile-busy">连接中…</div>
      )}

      {hasSignal && playing && (
        <button
          type="button"
          className="mic-tile-mute"
          onClick={toggleMute}
          title={muted ? "点击开启声音" : "静音"}
          aria-label={muted ? "点击开启声音" : "静音"}
        >
          {muted ? "🔇" : "🔊"}
        </button>
      )}

      <div className="mic-tile-name">{userName}</div>
    </div>
  );
}
