import {
  MediaStream,
  RTCPeerConnection,
  RTCView,
  registerGlobals,
  type MediaStreamTrack,
} from "react-native-webrtc";
import React, { useCallback, useEffect, useRef, useState } from "react";
import { AppState, StyleSheet, Text, View, type StyleProp, type ViewStyle } from "react-native";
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

type Timer = ReturnType<typeof setTimeout>;

/** 播放链路：webrtc 已连上 / hls（回落，或本来就没有 WHEP 地址）/ connecting 建立中 */
type Mode = "webrtc" | "hls" | "connecting";

const ICE_TIMEOUT_MS = 1500;
/**
 * 流还没上来时 WHEP 返回 404——麦位刚通过审批、通话刚接通、主播刚开播的那几秒都是这样。
 * 以前一拿到 404 就永久回落 HLS，而 HLS 源当时同样不存在、之后也不会再试，小窗就一直黑着
 * （真机实测：主播同意连麦后，麦位画面始终不出来）。
 */
const NOT_READY_RETRIES = 14;
const NOT_READY_RETRY_MS = 2500;

/**
 * 连上之后再断要回落 HLS——以前只管「建立失败」，连上以后再断就是一直黑屏。
 * 每隔 WHEP_WATCH_MS 看一眼连接状态和远端视频轨道，下面三种情况持续得够久就回落：
 * - 连接 disconnected：多数是网络抖动，几秒内会自己恢复，恢复不了再回落
 *   （手机网络比宽带抖得多，比网页端的 3 秒多等一会）；failed / closed 直接连不上了，立刻回落。
 * - 画面不动：react-native-webrtc 的远端视频轨道约 1.5~3 秒收不到帧会标成 muted，重新收到帧再取消。
 * - 拿到了 answer 但 ICE 一直连不上 / 一直没有轨道。
 */
const WHEP_WATCH_MS = 2000;
const WHEP_DISCONNECT_MS = 5000;
const WHEP_FROZEN_MS = 5000;
const WHEP_CONNECT_MS = 8000;

class StreamNotReady extends Error {}

/**
 * 直播间播放器：WHEP(WebRTC) 低延迟优先，失败/不支持/连上后断流自动回落 HLS。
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
  const [mode, setMode] = useState<Mode>(whepUrl ? "connecting" : "hls");
  const [error, setError] = useState("");
  const pcRef = useRef<RTCPeerConnection | null>(null);
  const sessionRef = useRef(0);
  /** WHEP 会话地址：断开时 DELETE 一下，流服务器立刻释放这一路（不等 ICE 超时） */
  const sessionUrlRef = useRef("");
  /** 连上之后的巡检定时器（见 startWhep） */
  const watchRef = useRef<Timer | null>(null);

  const closeSession = useCallback(() => {
    if (watchRef.current) clearInterval(watchRef.current);
    watchRef.current = null;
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
      /** 建立成功的时刻（0 = 还没成功）：建立过程中的失败走下面的 catch，不归巡检管 */
      let establishedAt = 0;
      let gotTrack = false;
      let videoTrack: MediaStreamTrack | null = null;

      /** 这次连接还作数吗：建立成功过、会话没被换掉、也不是我们自己关的 */
      const isCurrent = () => establishedAt > 0 && sessionRef.current === sid && pcRef.current === pc;

      /** 连上以后断了 → 回落 HLS */
      const dead = (reason: string) => {
        if (!isCurrent()) return;
        // 日志里不打完整地址：地址里带着播放凭据
        console.warn("[WhepPlayer] WHEP 连接已断，回落 HLS", reason);
        setError(reason);
        closeSession();
        setStream(null);
        setMode("hls");
      };

      /**
       * 巡检：读的是连接 / 轨道的当前状态，不是靠事件计时。退到后台、或者 JS 被系统冻住过
       * （两次检查之间隔得太远）的那段时间里连接和画面停是正常的，不算断流，从回到前台起重新数。
       */
      let lostAt = 0;
      let frozenAt = 0;
      let checkedAt = 0;
      let everConnected = false;
      const check = () => {
        if (!isCurrent()) return;
        const now = Date.now();
        if (AppState.currentState === "background" || now - checkedAt > WHEP_WATCH_MS * 3) {
          lostAt = 0;
          frozenAt = 0;
          checkedAt = now;
          return;
        }
        checkedAt = now;

        const st = pc.connectionState;
        if (st === "failed" || st === "closed") return dead(`连接断开（${st}）`);
        // 没连上（disconnected 断开 / connecting 重连中）从第一次发现起数，连上就清零——
        // 一次断网里这两个状态会来回切，不能一切就重新数
        if (st === "connected") {
          everConnected = true;
          lostAt = 0;
        } else if (!lostAt) {
          lostAt = now;
        }
        // 拿到了 answer，但 ICE 一直连不上 / 一直没有轨道：等这么久还没动静就不等了
        if (!everConnected || !gotTrack) {
          if (now - establishedAt >= WHEP_CONNECT_MS) dead("迟迟连不上");
          return;
        }
        if (st !== "connected") {
          // 断开期间画面肯定也停了，只数这一项
          if (now - lostAt >= WHEP_DISCONNECT_MS) dead("连接丢失");
          return;
        }
        if (videoTrack?.muted) {
          if (!frozenAt) frozenAt = now;
          if (now - frozenAt >= WHEP_FROZEN_MS) dead("画面停住了");
        } else {
          frozenAt = 0;
        }
      };

      pc.ontrack = (ev) => {
        if (sessionRef.current !== sid) return;
        // RTCTrackEvent（运行时真实类型）；d.ts 把它放宽为 Event<string>
        const streams = (ev as unknown as { streams?: MediaStream[] }).streams;
        const ms = streams?.[0];
        if (ms) setStream(ms.toURL());
        gotTrack = true;
        const track = (ev as unknown as { track?: MediaStreamTrack | null }).track;
        if (track?.kind === "video") videoTrack = track;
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
        // 401/403 = 播放凭据无效 / 过期 / 已被吊销。照样回落 HLS：真被拒时 HLS 用同一个凭据也会被拒，
        // 由观看心跳 / 付费墙去处理；但流服务器自己的鉴权出问题时（WHEP 这条路报 401、HLS 其实能看），画面还在
        if (res.status === 404) throw new StreamNotReady("whep 404");
        throw new Error(`whep ${res.status}`);
      }
      sessionUrlRef.current = res.headers.get("Location") ?? "";
      const answer = await res.text();
      await pc.setRemoteDescription({ type: "answer", sdp: answer });
      // 远程轨道经 ontrack 绑定后即开始渲染
      establishedAt = Date.now();
      setMode("webrtc");
      watchRef.current = setInterval(check, WHEP_WATCH_MS);
    },
    [whepUrl, closeSession],
  );

  useEffect(() => {
    if (blocked) {
      // 被拦停：断掉 WebRTC 会话；HLS 也不再给地址（下面的 VideoPlayer 收到空地址会停住）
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
    let retryTimer: Timer | null = null;
    const attempt = () => {
      startWhep(sid).catch((e: Error) => {
        if (sessionRef.current !== sid) return;
        closeSession();
        // 流还没上来：等一会儿再试（只在房间确实在播时；没开播直接走 HLS 的「未开播」占位）
        if (e instanceof StreamNotReady && live && attempts < NOT_READY_RETRIES) {
          attempts += 1;
          retryTimer = setTimeout(attempt, NOT_READY_RETRY_MS);
          return;
        }
        // 其余失败（建立不了 / 凭据被拒）都回落 HLS。日志里不打完整地址：地址里带着播放凭据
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

  // WHEP 未建立时回落 HLS（无 whepUrl / 建立失败 / 连上后断流）；被拦停时不给地址
  if (mode !== "webrtc") {
    return (
      <View style={[base, style]}>
        <VideoPlayer src={blocked ? undefined : hlsUrl} live={live} paused={blocked} controls={controls} />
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
