import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import Player from "./Player";
import { mmss, secondsUntil } from "../lib/pv-types";
import { serverNow } from "../lib/api";
import { normalizeStreamHost, whepUrlFor } from "../lib/play-token";
import { startWhipSession, type WhipSession, type WhipState } from "../lib/webrtc-send";
import { startWhepView, type WhepState } from "../lib/webrtc-view";

interface Props {
  /** 对方的称呼（发起者看到的是主播，主播看到的是发起者昵称） */
  peerName: string;
  minutes: number;
  /** 通话到期时间；到点服务端自动挂断 */
  expiresAt?: number;
  /** 自己这一路的推流地址（已带推流令牌） */
  myWhipUrl: string;
  /** 对方那一路的播放地址（已带通话级播放凭据） */
  peerWhepUrl?: string;
  peerPlaybackUrl?: string;
  /** 建连时的设备开关（发起者在下单时选的） */
  initial: { mic: boolean; camera: boolean };
  /** 我的推流状态提示（通话层外面显示的「连接中」） */
  onMyState?: (s: WhipState) => void;
  /** 防录屏水印文字（观众昵称 + 账号尾号 + 时间）：浏览器拦不住系统级录屏，用水印溯源 */
  watermark?: string;
  onHangup: () => void;
  /** 缩小成小窗回到直播间（通话继续） */
  onMinimize: () => void;
}

/**
 * 私密通话全屏层：只保留通话本身——对方画面（大）、自己的画面（小窗）、
 * 麦克风 / 摄像头开关、剩余时间、挂断。礼物、弹幕都不进来。
 */
export default function CallOverlay({
  peerName,
  minutes,
  expiresAt,
  myWhipUrl,
  peerWhepUrl,
  peerPlaybackUrl,
  initial,
  onMyState,
  watermark,
  onHangup,
  onMinimize,
}: Props) {
  const remoteRef = useRef<HTMLVideoElement>(null);
  const localRef = useRef<HTMLVideoElement>(null);
  const sessionRef = useRef<WhipSession | null>(null);
  const [myState, setMyState] = useState<WhipState>("connecting");
  const [peerState, setPeerState] = useState<WhepState>("connecting");
  const [micOn, setMicOn] = useState(initial.mic);
  const [cameraOn, setCameraOn] = useState(initial.camera);
  const [deviceErr, setDeviceErr] = useState("");
  /** 建连就失败（通常是浏览器没有 / 不允许使用摄像头）：小窗上如实说明，不写「重连中」 */
  const [startFailed, setStartFailed] = useState(false);
  const [now, setNow] = useState(serverNow);

  // 剩余时间每秒走一次；到点自动挂断（服务端也会在到期后自动挂断并结算）
  useEffect(() => {
    const t = setInterval(() => setNow(serverNow()), 1000);
    return () => clearInterval(t);
  }, []);
  // 不超过套餐总时长（本地时钟与服务器有几秒偏差时，别显示成「20:03 / 20 分钟」）
  const left = Math.min(secondsUntil(expiresAt, now), minutes * 60);
  useEffect(() => {
    if (expiresAt && left <= 0) onHangup();
    // onHangup 由父组件每次渲染重新生成：这里只需要在到点那一刻触发一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [expiresAt, left <= 0]);

  // 自己这一路：建连一次，之后开关设备不重新建连
  const onMyStateRef = useRef(onMyState);
  onMyStateRef.current = onMyState;
  useEffect(() => {
    let cancelled = false;
    let session: WhipSession | null = null;
    startWhipSession(myWhipUrl, {
      mic: initial.mic,
      camera: initial.camera,
      onState: (s) => {
        if (cancelled) return;
        setMyState(s);
        onMyStateRef.current?.(s);
      },
    })
      .then((s) => {
        if (cancelled) {
          s.stop();
          return;
        }
        session = s;
        sessionRef.current = s;
        if (localRef.current) {
          localRef.current.srcObject = s.preview;
          void localRef.current.play().catch(() => undefined);
        }
      })
      .catch((e) => {
        if (cancelled) return;
        setStartFailed(true);
        setDeviceErr(e instanceof Error ? e.message : "无法打开摄像头 / 麦克风");
        setMyState("error");
      });
    return () => {
      cancelled = true;
      sessionRef.current = null;
      session?.stop();
    };
    // 换了推流地址（另一通通话）才重建
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [myWhipUrl]);

  // 对方这一路：对方还没推上来时自动重试
  const peerUrl = whepUrlFor(peerWhepUrl, undefined);
  useEffect(() => {
    if (!peerUrl || !remoteRef.current) return;
    const stop = startWhepView(peerUrl, remoteRef.current, { onState: setPeerState });
    return stop;
  }, [peerUrl]);

  const toggleMic = useCallback(async () => {
    const s = sessionRef.current;
    if (!s) return;
    const next = !micOn;
    setMicOn(next);
    try {
      await s.setMic(next);
    } catch (e) {
      setMicOn(!next);
      setDeviceErr(next ? "无法打开麦克风，请检查浏览器权限" : "麦克风关闭失败");
    }
  }, [micOn]);

  const toggleCamera = useCallback(async () => {
    const s = sessionRef.current;
    if (!s) return;
    const next = !cameraOn;
    setCameraOn(next);
    try {
      await s.setCamera(next);
    } catch (e) {
      setCameraOn(!next);
      setDeviceErr(next ? "无法打开摄像头，请检查浏览器权限" : "摄像头关闭失败");
    }
  }, [cameraOn]);

  useEffect(() => {
    if (!deviceErr) return;
    const t = setTimeout(() => setDeviceErr(""), 4000);
    return () => clearTimeout(t);
  }, [deviceErr]);

  // Esc：缩小回直播间（不挂断——避免误触把付费通话直接挂掉）
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onMinimize();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onMinimize]);

  // 挂断要确认：接通后的通话按「已履约」结算，手滑一下就挂掉代价太大
  const [confirmHangup, setConfirmHangup] = useState(false);
  useEffect(() => {
    if (!confirmHangup) return;
    const t = setTimeout(() => setConfirmHangup(false), 3000);
    return () => clearTimeout(t);
  }, [confirmHangup]);
  const onHangupClick = () => {
    if (confirmHangup) onHangup();
    else setConfirmHangup(true);
  };

  return createPortal(
    <div className="call-overlay" role="dialog" aria-label={`与 ${peerName} 私密通话`}>
      {/* 对方画面 */}
      <div className="call-stage" onContextMenu={(e) => e.preventDefault()}>
        <video
          ref={remoteRef}
          autoPlay
          playsInline
          className="call-remote"
          // 浏览器能做到的：禁止画中画 / 下载 / 右键菜单（系统级录屏拦不住，靠水印溯源）
          disablePictureInPicture
          controlsList="nodownload noplaybackrate"
        />
        {peerState !== "live" && (
          <div className="call-waiting">
            {peerState === "error" ? (
              <>
                <div className="call-waiting-icon">📡</div>
                <div>对方画面暂时不可用</div>
                <div className="call-waiting-sub">请检查网络；声音不受影响，也可以先缩小回直播间</div>
              </>
            ) : (
              <>
                <div className="call-waiting-icon call-pulse">📞</div>
                <div>正在等待对方画面…</div>
                <div className="call-waiting-sub">接通后通常需要几秒钟</div>
              </>
            )}
          </div>
        )}
        {/* WebRTC 一直连不上：回落 HLS（低清晰度，但有画面） */}
        {peerState === "error" && peerPlaybackUrl && (
          <div className="call-fallback">
            <Player src={normalizeStreamHost(peerPlaybackUrl) ?? ""} />
          </div>
        )}

        {/* 防录屏水印：铺满画面、半透明、不可选中；泄漏出去能追到是谁录的 */}
        {watermark ? (
          <div className="call-watermark" aria-hidden="true">
            {Array.from({ length: 12 }, (_, i) => (
              <span key={i}>{watermark}</span>
            ))}
          </div>
        ) : null}

        {/* 顶部信息 */}
        <div className="call-top">
          <div className="call-pill call-pill-name">
            <span className="call-lock">🔒</span>
            <span>{peerName}</span>
            <span className="call-pill-sub">私密通话 · 仅你们两人可见</span>
          </div>
          <div className={`call-pill ${left <= 60 ? "call-pill-warn" : ""}`}>
            剩余 {mmss(left)}
            <span className="call-pill-sub">/{minutes} 分钟</span>
          </div>
        </div>
        <div className="call-guard">🛡 画面带水印 · 请勿录屏转播</div>

        {/* 自己的画面（小窗） */}
        <div className="call-self">
          <video ref={localRef} autoPlay playsInline muted className="call-self-video" />
          {!cameraOn && (
            <div className="call-self-off">
              <span>📷</span>
              摄像头已关闭
            </div>
          )}
          <div className={`call-self-tag ${myState === "live" ? "" : "call-self-tag-busy"}`}>
            {myState === "live"
              ? "我的画面"
              : myState === "connecting"
                ? "连接中…"
                : startFailed
                  ? "摄像头 / 麦克风不可用"
                  : "连接已断开"}
          </div>
        </div>

        {/* 底部操作：麦克风 / 摄像头 / 挂断 / 缩小 */}
        <div className="call-controls">
          <button
            type="button"
            className={`call-btn ${micOn ? "" : "call-btn-off"}`}
            onClick={() => void toggleMic()}
            aria-pressed={micOn}
            title={micOn ? "关闭麦克风" : "打开麦克风"}
          >
            <span className="call-btn-icon">{micOn ? "🎤" : "🔇"}</span>
            <span className="call-btn-label">{micOn ? "麦克风开" : "麦克风关"}</span>
          </button>
          <button
            type="button"
            className={`call-btn ${cameraOn ? "" : "call-btn-off"}`}
            onClick={() => void toggleCamera()}
            aria-pressed={cameraOn}
            title={cameraOn ? "关闭摄像头" : "打开摄像头"}
          >
            <span className="call-btn-icon">{cameraOn ? "📷" : "🚫"}</span>
            <span className="call-btn-label">{cameraOn ? "摄像头开" : "摄像头关"}</span>
          </button>
          <button
            type="button"
            className={`call-btn call-btn-hangup${confirmHangup ? " call-btn-confirm" : ""}`}
            onClick={onHangupClick}
            title={confirmHangup ? "再点一次确认挂断" : "挂断（需要再点一次确认）"}
          >
            <span className="call-btn-icon">📞</span>
            <span className="call-btn-label">{confirmHangup ? "确认挂断" : "挂断"}</span>
          </button>
          <button type="button" className="call-btn" onClick={onMinimize} title="缩小：回到直播间，通话继续">
            <span className="call-btn-icon">⤡</span>
            <span className="call-btn-label">缩小</span>
          </button>
        </div>
        {deviceErr && <div className="call-toast">{deviceErr}</div>}
      </div>
    </div>,
    document.body,
  );
}
