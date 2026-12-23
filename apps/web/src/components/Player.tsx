import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import type Hls from "hls.js";

type Status = "connecting" | "waiting" | "playing" | "paused";

const RETRY_MS = 4000;
const AUTO_LEVEL = -1;

type MpegtsModule = typeof import("mpegts.js");
type MpegtsPlayer = ReturnType<MpegtsModule["default"]["createPlayer"]>;

// hls.js 模块级单例加载：保持独立 chunk 懒加载，但断流重试/换源
// 反复调用 start() 时只解析一次动态 import，不重复走模块解析。
// 加载失败（弱网 chunk 拉取失败）时清空单例，下次重试重新 import，
// 避免把被拒绝的 Promise 永久缓存导致播放器无法自愈
let hlsModule: Promise<typeof import("hls.js")> | null = null;
function loadHls(): Promise<typeof import("hls.js")> {
  hlsModule ??= import("hls.js").catch((err) => {
    hlsModule = null;
    throw err;
  });
  return hlsModule;
}

// mpegts.js：HTTP-FLV 直播流播放（聚合站/外部源多为 flv 直链，hls.js 解析不了 flv 容器）
let mpegtsModule: Promise<MpegtsModule["default"]> | null = null;
function loadMpegts(): Promise<MpegtsModule["default"]> {
  mpegtsModule ??= import("mpegts.js")
    .then((m) => m.default)
    .catch((err) => {
      mpegtsModule = null;
      throw err;
    });
  return mpegtsModule;
}

/** flv 直链判定（query 之前的路径扩展名） */
function isFlvSrc(src: string): boolean {
  const p = (src || "").split("?")[0].split("#")[0];
  return /\.flv$/i.test(p);
}

interface PlayerProps {
  src: string;
  /** WebRTC (WHEP) 低延迟地址；为空或失败时自动回落 HLS */
  whepUrl?: string;
  /** 被拦停（试看到期 / 余额不足 / 账号受限）：断开全部拉流连接，不再重试 */
  blocked?: boolean;
  /** 弹幕/礼物特效等覆盖层，渲染在播放器内部（全屏时可见） */
  children?: ReactNode;
  danmakuOn?: boolean;
  onToggleDanmaku?: () => void;
}

/**
 * B 站风格直播播放器（自绘控制条）：
 * - MSE 可用时始终走 hls.js（部分 Chromium 谎报原生 HLS 支持导致黑屏），
 *   原生 <video> HLS 仅作为 iOS Safari 兜底
 * - 流未就绪 / 中断（Mux 未推流返回 412）自动轮询重连，开播即自动出画面
 * - 多码率清晰度切换（自动 / 1080P / 720P…）、弹幕开关、网页全屏、全屏
 */
export default function Player({
  src,
  whepUrl,
  blocked = false,
  children,
  danmakuOn,
  onToggleDanmaku,
}: PlayerProps) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const hlsRef = useRef<Hls | null>(null);
  const pcRef = useRef<RTCPeerConnection | null>(null);
  const mpegtsRef = useRef<MpegtsPlayer | null>(null);
  /** 这次会话已经判定 WebRTC 走不通 / 卡住：后续重试直接走 HLS（更稳，也能吃 CDN） */
  const forceHlsRef = useRef(false);
  const srcKeyRef = useRef("");

  /** 销毁 mpegts 播放器实例（换源/重试/卸载共用） */
  const destroyMpegts = useCallback(() => {
    const p = mpegtsRef.current;
    if (!p) return;
    mpegtsRef.current = null;
    try {
      p.pause();
      p.unload();
      p.detachMediaElement();
      p.destroy();
    } catch {
      /* 已销毁的实例重复 destroy 会抛错，忽略 */
    }
  }, []);
  const sessionRef = useRef(0);
  const retryRef = useRef<ReturnType<typeof setTimeout>>();
  const hideRef = useRef<ReturnType<typeof setTimeout>>();

  const [status, setStatus] = useState<Status>("connecting");
  const [buffering, setBuffering] = useState(false);
  const [muted, setMuted] = useState(true);
  const [volume, setVolume] = useState(1);
  const [fullscreen, setFullscreen] = useState(false);
  const [webFull, setWebFull] = useState(false);
  const [controlsOn, setControlsOn] = useState(true);
  const [levels, setLevels] = useState<{ index: number; label: string }[]>([]);
  const [level, setLevel] = useState(AUTO_LEVEL);
  const [autoLevelNow, setAutoLevelNow] = useState("");
  const [qualityMenu, setQualityMenu] = useState(false);
  const [transport, setTransport] = useState<"webrtc" | "hls" | "">("");

  // —— 拉流（hls.js 优先）+ 自动重连 ——
  // —— WebRTC(WHEP) 低延迟拉流：失败 / 中途断开自动回落 HLS ——
  // onDead：连接断了（建连失败，或者看的过程中连接失败 / 关闭 / 断开 3 秒没恢复）
  const startWhep = useCallback(async (sid: number, onDead: () => void) => {
    const video = videoRef.current;
    if (!video || !whepUrl) throw new Error("no whep url");

    const pc = new RTCPeerConnection({ iceServers: [] });
    pcRef.current = pc;
    let deadTimer: ReturnType<typeof setTimeout> | undefined;
    let connectTimer: ReturnType<typeof setTimeout> | undefined;
    const clearTimers = () => {
      if (deadTimer) clearTimeout(deadTimer);
      deadTimer = undefined;
      if (connectTimer) clearTimeout(connectTimer);
      connectTimer = undefined;
    };
    const fail = () => {
      clearTimers();
      if (sessionRef.current === sid) onDead();
    };
    // ICE 连不上时 connectionState 可能长时间停在 connecting：给个硬超时，别让观众一直对着转圈等
    connectTimer = setTimeout(() => {
      if (sessionRef.current === sid && pc.connectionState !== "connected") fail();
    }, 5000);
    // 看的过程中连接断了要有人管：之前只管「建连失败」，连上以后再断就是一直黑屏
    pc.onconnectionstatechange = () => {
      if (sessionRef.current !== sid) return;
      const st = pc.connectionState;
      if (st === "connected") {
        clearTimers();
      } else if (st === "failed" || st === "closed") {
        fail();
      } else if (st === "disconnected" && !deadTimer) {
        // disconnected 多数是网络抖动，几秒内会自己恢复；恢复不了再回落
        deadTimer = setTimeout(fail, 3000);
      }
    };
    pc.addTransceiver("video", { direction: "recvonly" });
    pc.addTransceiver("audio", { direction: "recvonly" });
    pc.ontrack = (ev) => {
      if (sessionRef.current !== sid) return;
      if (video.srcObject !== ev.streams[0]) video.srcObject = ev.streams[0];
      void video.play().catch(() => undefined);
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
  }, [whepUrl]);

  const start = useCallback(() => {
    const video = videoRef.current;
    // 被拦停：什么都不拉。HLS 每个请求服务端都会拒；WebRTC 连接一旦建立服务端没法主动掐断，
    // 所以这里必须由客户端主动断开（不能只盖一层付费墙让声音继续播）
    if (!video || !src || blocked) return;
    // 换了播放地址 / WHEP 地址：重新允许尝试 WebRTC；同一地址的卡顿重试则沿用已经选定的稳定链路
    const srcKey = `${src}|${whepUrl ?? ""}`;
    if (srcKeyRef.current !== srcKey) {
      srcKeyRef.current = srcKey;
      forceHlsRef.current = false;
    }
    const sid = ++sessionRef.current;
    clearTimeout(retryRef.current);
    setStatus("connecting");
    setQualityMenu(false);
    if (forceHlsRef.current && whepUrl) setTransport("hls");
    hlsRef.current?.destroy();
    hlsRef.current = null;
    pcRef.current?.close();
    pcRef.current = null;
    destroyMpegts();
    video.srcObject = null;

    const scheduleRetry = () => {
      if (sessionRef.current !== sid) return;
      setStatus("waiting");
      clearTimeout(retryRef.current);
      retryRef.current = setTimeout(start, RETRY_MS);
    };

    const useHls = () => {
      // HTTP-FLV 直播流：mpegts.js 播放（hls.js 解析不了 flv 容器；flv 源无 WHEP）
      if (isFlvSrc(src)) {
        void loadMpegts()
          .then((Mts) => {
            if (sessionRef.current !== sid) return;
            const player = Mts.createPlayer(
              { type: "flv", isLive: true, url: src },
              // 直播追帧 + 关闭 stash 缓冲降低延迟（聚合站 flv 流延迟大，缓冲会越积越多）
              { enableStashBuffer: false, liveBufferLatencyChasing: true },
            );
            player.on("error", () => {
              if (sessionRef.current !== sid) return;
              destroyMpegts();
              scheduleRetry();
            });
            player.attachMediaElement(video);
            player.load();
            void video.play().catch(() => undefined);
            mpegtsRef.current = player;
          })
          .catch(() => scheduleRetry());
        return;
      }

      // chunk 加载失败（如弱网）时同样进入自动重试，而非停在 connecting
      const startWithHls = loadHls().then(({ default: HlsCls }) => {
        if (sessionRef.current !== sid) return;

        if (HlsCls.isSupported()) {
          const hls = new HlsCls({
            lowLatencyMode: true,
            liveDurationInfinity: true,
            // 直播贴边起播：3 个分片目标延迟（LL-HLS part 模式下约 2-3s 出画），比默认 6+ 快一倍
            liveSyncDurationCount: 3,
            manifestLoadingMaxRetry: 2,
            fragLoadingMaxRetry: 3,
            // 卡顿后自动追上直播进度：落后越多播放得越快（最多 1.5 倍），不会越看越滞后
            maxLiveSyncPlaybackRate: 1.5,
            // 缓冲别攒太多：直播流用不上长缓冲，攒多了占内存也更容易卡
            maxBufferLength: 20,
            backBufferLength: 30,
          });
          hls.loadSource(src);
          hls.attachMedia(video);
          hls.on(HlsCls.Events.MANIFEST_PARSED, () => {
            if (sessionRef.current !== sid) return;
            // 高→低排列的清晰度菜单
            const ls = hls.levels
              .map((l, i) => ({ index: i, label: l.height ? `${l.height}P` : `${Math.round(l.bitrate / 1000)}kbps` }))
              .sort((a, b) => (hls.levels[b.index].height ?? 0) - (hls.levels[a.index].height ?? 0));
            setLevels(ls);
          });
          hls.on(HlsCls.Events.LEVEL_SWITCHED, (_e, data) => {
            if (sessionRef.current !== sid) return;
            const h = hls.levels[data.level]?.height;
            setAutoLevelNow(h ? `${h}P` : "");
          });
          hls.on(HlsCls.Events.ERROR, (_e, data) => {
            if (!data.fatal || sessionRef.current !== sid) return;
            if (data.type === HlsCls.ErrorTypes.MEDIA_ERROR) {
              hls.recoverMediaError();
            } else {
              // 网络类致命错误：主播未推流（412）或流中断，稍后自动重试
              hls.destroy();
              if (hlsRef.current === hls) hlsRef.current = null;
              scheduleRetry();
            }
          });
          hlsRef.current = hls;
          video.play().catch(() => undefined);
          return;
        }

        // 兜底：真正的原生 HLS（iOS Safari）
        if (video.canPlayType("application/vnd.apple.mpegurl")) {
          const onErr = () => {
            video.removeEventListener("error", onErr);
            scheduleRetry();
          };
          video.addEventListener("error", onErr);
          video.src = src;
          video.play().catch(() => undefined);
          return;
        }

        scheduleRetry();
      });
      void startWithHls.catch(() => scheduleRetry());
    };

    // 优先 WebRTC（低延迟），失败 / 中途断开立即回落 HLS（只回落一次，不来回切）
    let fellBack = false;
    const fallBackToHls = () => {
      if (sessionRef.current !== sid || fellBack) return;
      fellBack = true;
      forceHlsRef.current = true;
      pcRef.current?.close();
      pcRef.current = null;
      video.srcObject = null;
      setTransport("hls");
      setStatus("connecting"); // 切换期间先转圈，HLS 出画面后 playing 事件会改回来
      useHls();
    };
    if (!forceHlsRef.current && whepUrl && typeof RTCPeerConnection !== "undefined") {
      startWhep(sid, fallBackToHls)
        .then(() => {
          if (sessionRef.current === sid) {
            setStatus("playing");
            setTransport("webrtc");
          }
        })
        .catch(fallBackToHls);
    } else {
      useHls();
    }
  }, [startWhep, src, whepUrl, blocked]);

  useEffect(() => {
    return () => {
      pcRef.current?.close();
      pcRef.current = null;
      destroyMpegts();
    };
    // destroyMpegts 为 useCallback 稳定引用，卸载时销毁 mpegts 实例
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    const onPlaying = () => {
      setStatus("playing");
      setBuffering(false);
    };
    const onWaiting = () => setBuffering(true);
    const onPause = () => setStatus((s) => (s === "playing" ? "paused" : s));
    video.addEventListener("playing", onPlaying);
    video.addEventListener("waiting", onWaiting);
    video.addEventListener("pause", onPause);
    start();
    return () => {
      sessionRef.current++;
      clearTimeout(retryRef.current);
      video.removeEventListener("playing", onPlaying);
      video.removeEventListener("waiting", onWaiting);
      video.removeEventListener("pause", onPause);
      // 换源 / 拦停 / 卸载：把上一路的所有连接彻底断掉（WebRTC、HLS、FLV）
      pcRef.current?.close();
      pcRef.current = null;
      video.srcObject = null;
      destroyMpegts();
      hlsRef.current?.destroy();
      hlsRef.current = null;
      setLevels([]);
      setLevel(AUTO_LEVEL);
    };
  }, [start]);

  // —— 卡住自愈：画面 8 秒不往前走（不是用户暂停、也不是被拦停）就重新拉流 ——
  // 源流「看几秒卡住」时 hls.js 往往只是报个非致命错误然后停在那，不触发上面的重连，这里兜住。
  const STALL_MS = 8000;
  const startRef = useRef(start);
  startRef.current = start;
  const blockedRef = useRef(blocked);
  blockedRef.current = blocked;
  useEffect(() => {
    let lastSession = -1;
    let lastTime = 0;
    let lastMoveAt = Date.now();
    const timer = setInterval(() => {
      const video = videoRef.current;
      // 重新拉过流（换了会话）：重新开始观察
      if (sessionRef.current !== lastSession) {
        lastSession = sessionRef.current;
        lastTime = video?.currentTime ?? 0;
        lastMoveAt = Date.now();
        return;
      }
      if (!video || blockedRef.current || video.paused || video.seeking) {
        lastMoveAt = Date.now();
        return;
      }
      if (video.currentTime > lastTime + 0.2) {
        lastTime = video.currentTime;
        lastMoveAt = Date.now();
        return;
      }
      if (Date.now() - lastMoveAt >= STALL_MS) {
        lastMoveAt = Date.now();
        // WebRTC 连着但画面一直不动：下次重试直接回落 HLS（CDN 可缓存、更稳），别一直在 WHEP 上打转
        if (pcRef.current) forceHlsRef.current = true;
        startRef.current();
      }
    }, 2000);
    return () => clearInterval(timer);
  }, []);

  // —— 控制条自动隐藏 ——
  const poke = useCallback(() => {
    setControlsOn(true);
    clearTimeout(hideRef.current);
    hideRef.current = setTimeout(() => setControlsOn(false), 2800);
  }, []);
  useEffect(() => () => clearTimeout(hideRef.current), []);

  useEffect(() => {
    const onFs = () => setFullscreen(Boolean(document.fullscreenElement));
    document.addEventListener("fullscreenchange", onFs);
    return () => document.removeEventListener("fullscreenchange", onFs);
  }, []);

  // Esc 退出网页全屏
  useEffect(() => {
    if (!webFull) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setWebFull(false);
    };
    document.addEventListener("keydown", onKey);
    document.body.style.overflow = "hidden";
    return () => {
      document.removeEventListener("keydown", onKey);
      document.body.style.overflow = "";
    };
  }, [webFull]);

  const togglePlay = () => {
    const v = videoRef.current;
    if (!v) return;
    if (v.paused) void v.play().catch(() => undefined);
    else v.pause();
  };

  const toggleMute = () => {
    const v = videoRef.current;
    if (!v) return;
    v.muted = !v.muted;
    setMuted(v.muted);
  };

  const changeVolume = (val: number) => {
    const v = videoRef.current;
    if (!v) return;
    v.volume = val;
    v.muted = val === 0;
    setVolume(val);
    setMuted(v.muted);
  };

  const jumpToLive = () => {
    const v = videoRef.current;
    if (!v) return;
    if (v.seekable.length) v.currentTime = v.seekable.end(v.seekable.length - 1);
    void v.play().catch(() => undefined);
  };

  const switchLevel = (idx: number) => {
    setLevel(idx);
    setQualityMenu(false);
    if (hlsRef.current) hlsRef.current.currentLevel = idx;
  };

  const toggleFullscreen = () => {
    if (document.fullscreenElement) void document.exitFullscreen();
    else void wrapRef.current?.requestFullscreen().catch(() => undefined);
  };

  const live = status === "playing" || status === "paused";
  const showSpinner = status === "connecting" || (buffering && status === "playing");
  const qualityLabel =
    level === AUTO_LEVEL
      ? autoLevelNow
        ? `自动 ${autoLevelNow}`
        : "自动"
      : levels.find((l) => l.index === level)?.label ?? "画质";

  return (
    <div
      ref={wrapRef}
      className={`player-wrap vplayer ${controlsOn || !live ? "vp-controls-on" : ""} ${webFull ? "vp-webfull" : ""}`}
      onMouseMove={poke}
      onMouseLeave={() => {
        setControlsOn(false);
        setQualityMenu(false);
      }}
      onTouchStart={poke}
    >
      <video
        ref={videoRef}
        autoPlay
        playsInline
        muted
        onClick={togglePlay}
        onDoubleClick={toggleFullscreen}
      />

      {/* 弹幕 / 礼物特效层（随播放器进入全屏） */}
      {children}

      {/* 状态遮罩 */}
      {status === "waiting" && (
        <div className="vp-overlay">
          <div className="vp-pulse">📡</div>
          <p>等待直播信号…</p>
          <span className="muted small">主播推流后将自动开始播放</span>
        </div>
      )}
      {showSpinner && <div className="vp-spinner" />}
      {status === "paused" && (
        <button className="vp-bigplay" onClick={togglePlay} aria-label="播放">
          ▶
        </button>
      )}
      {live && muted && (
        <button className="vp-unmute" onClick={toggleMute}>
          🔇 点击开启声音
        </button>
      )}

      {/* 传输方式标识：WebRTC=低延迟，HLS=兼容兜底 */}
      {live && transport && (
        <div
          style={{
            position: "absolute",
            top: 10,
            right: 12,
            zIndex: 5,
            fontSize: 11,
            padding: "2px 8px",
            borderRadius: 999,
            background: transport === "webrtc" ? "rgba(34,197,94,.85)" : "rgba(0,0,0,.55)",
            color: "#fff",
            pointerEvents: "none",
          }}
        >
          {transport === "webrtc" ? "⚡ 低延迟" : "流畅"}
        </div>
      )}

      {/* 控制条 */}
      <div className="vp-bar">
        <button className="vp-btn" onClick={togglePlay} aria-label={status === "paused" ? "播放" : "暂停"}>
          {status === "paused" ? "▶" : "⏸"}
        </button>
        <button className="vp-btn" onClick={start} title="刷新" aria-label="刷新">
          ↻
        </button>

        <button className={`vp-live ${live ? "on" : ""}`} onClick={jumpToLive} title="跳到最新画面">
          <i />
          直播
        </button>

        <div className="vp-volume">
          <button className="vp-btn" onClick={toggleMute} aria-label={muted ? "取消静音" : "静音"}>
            {muted ? "🔇" : volume > 0.5 ? "🔊" : "🔉"}
          </button>
          <input
            type="range"
            min={0}
            max={1}
            step={0.05}
            value={muted ? 0 : volume}
            onChange={(e) => changeVolume(Number(e.target.value))}
            aria-label="音量"
          />
        </div>

        <span className="vp-flex" />

        {onToggleDanmaku && (
          <button
            className={`vp-pill ${danmakuOn ? "on" : ""}`}
            onClick={onToggleDanmaku}
            title={danmakuOn ? "关闭弹幕" : "开启弹幕"}
          >
            弹
          </button>
        )}

        {levels.length > 1 && (
          <div className="vp-quality">
            <button className="vp-pill" onClick={() => setQualityMenu((v) => !v)}>
              {qualityLabel}
            </button>
            {qualityMenu && (
              <div className="vp-menu">
                <button
                  className={level === AUTO_LEVEL ? "active" : ""}
                  onClick={() => switchLevel(AUTO_LEVEL)}
                >
                  自动
                </button>
                {levels.map((l) => (
                  <button
                    key={l.index}
                    className={level === l.index ? "active" : ""}
                    onClick={() => switchLevel(l.index)}
                  >
                    {l.label}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}

        <button
          className="vp-btn"
          onClick={() => setWebFull((v) => !v)}
          title={webFull ? "退出网页全屏" : "网页全屏"}
          aria-label="网页全屏"
        >
          {webFull ? "🗕" : "🗖"}
        </button>
        <button className="vp-btn" onClick={toggleFullscreen} aria-label="全屏">
          {fullscreen ? "🗗" : "⛶"}
        </button>
      </div>
    </div>
  );
}
