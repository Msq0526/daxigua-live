import { useCallback, useEffect, useRef, useState } from "react";
import { get, post } from "../lib/api";
import { normalizeStreamHost, whepUrlFor } from "../lib/play-token";
import WhipPublisher from "./WhipPublisher";

/** 时长档位式通话档位 */
export interface PvPackage {
  minutes: number;
  coins: number;
}

/** 一路流的地址（服务端下发，已带凭据：看用播放凭据、推用推流令牌） */
interface PvStream {
  whepUrl?: string;
  playbackUrl?: string;
  whipUrl?: string;
}

interface PvView {
  pvEnabled: boolean;
  /** 功能开启且房主有直播权限（二者同时满足才显示入口） */
  pvAvailable?: boolean;
  packages: PvPackage[];
  isOwner: boolean;
  /** 发起者：pending 时只有自己的推流地址；接通后还有看主播那路流的地址（peer*） */
  myCall: ({
    callId: string;
    status: "pending" | "active" | "ended" | "rejected";
    minutes: number;
    expiresAt?: number;
  } & PvStream & { peerWhepUrl?: string; peerPlaybackUrl?: string }) | null;
  /** 主播：接通后拿到看发起者这路流的地址 + 自己这路流的推流地址（owner*） */
  ownerView: {
    pending: { id: string; userName: string }[];
    active: ({ id: string; userName: string } & PvStream & { ownerWhipUrl?: string; ownerPlaybackUrl?: string }) | null;
  } | null;
  active: { callId: string; userId: string; userName: string; minutes: number; expiresAt?: number } | null;
}

/** 秒级倒计时（active 且有 expiresAt 时启用） */
function mmss(sec: number): string {
  return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}`;
}

/**
 * 1v1 私密视频通话面板（Room 页内）——双向：
 * - 发起者（非主播观众）：档位选择 → 申请付费（冻结）→ pending → 接通后推自己的摄像头（WHIP）+ 看主播这路流（WHEP）
 * - 主播：审批队列 + 接通后看发起者这路流 + 推自己的摄像头（此前主播的回话只能走公开房间流，等于没有私密通话）
 * - 其他观众：不渲染（父组件按身份裁剪）
 * 流地址本身不鉴权，凭据就是钥匙：所有地址都由服务端只下发给双方。
 */
export default function PrivateCallPanel({ roomId }: { roomId: string; userId?: string }) {
  const [view, setView] = useState<PvView | null>(null);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const [pickOpen, setPickOpen] = useState(false);
  const [reload, setReload] = useState(0);

  const reloadView = useCallback(() => {
    get<PvView>(`/pv/list?roomId=${encodeURIComponent(roomId)}`)
      .then((r) => setView(r))
      .catch(() => setView(null));
  }, [roomId]);

  useEffect(() => {
    reloadView();
    // 5s 轮询（后续可改 WS 驱动；pv.updated 事件不含地址，需带鉴权拉取）
    const t = setInterval(reloadView, 5000);
    return () => clearInterval(t);
  }, [reloadView, reload]);

  const act = async (path: string, body: Record<string, unknown>) => {
    setBusy(true);
    setErr("");
    try {
      await post(`/pv/${path}`, body);
      setReload((n) => n + 1);
    } catch (e) {
      setErr(e instanceof Error ? e.message : "操作失败");
    } finally {
      setBusy(false);
    }
  };

  // 权限收口：仅「开通直播权限的主播」的房间有私密通话；进行中的通话保持渲染
  if (!view || (!view.pvAvailable && !view.myCall)) return null;
  const countdown = countdownOf(view.isOwner ? view.ownerView?.active?.id === view.active?.callId ? view.active?.expiresAt : undefined : view.myCall?.expiresAt);

  // ── 主播视角 ──
  if (view.isOwner) {
    const active = view.ownerView?.active ?? null;
    return (
      <div className="card" style={{ padding: 12, marginTop: 10 }}>
        <div className="flex between" style={{ marginBottom: 8 }}>
          <b style={{ fontSize: 13 }}>📞 私密通话（双向 · 仅你和对方可见）</b>
        </div>
        {(view.ownerView?.pending ?? []).map((p) => (
          <div key={p.id} className="flex between" style={{ marginBottom: 8, gap: 8 }}>
            <span className="small">{p.userName} 申请私密通话</span>
            <span className="flex" style={{ gap: 6 }}>
              <button className="btn btn-sm btn-primary" disabled={busy} onClick={() => void act("approve", { callId: p.id })}>
                接通
              </button>
              <button className="btn btn-sm btn-danger" disabled={busy} onClick={() => void act("reject", { callId: p.id })}>
                拒绝
              </button>
            </span>
          </div>
        ))}
        {active && active.whepUrl && (
          <div>
            <div className="small muted" style={{ marginBottom: 4 }}>
              与 {active.userName} 通话中{countdown != null ? ` · 剩余 ${mmss(countdown)}` : ""}
            </div>
            {/* 双向：左边看对方（WHEP），右边是自己的摄像头（同时在往对方推） */}
            <div className="flex" style={{ gap: 8, alignItems: "flex-start" }}>
              <div style={{ flex: 2, minWidth: 0 }}>
                <PvViewer whepUrl={whepUrlFor(active.whepUrl, undefined)} />
              </div>
              {active.ownerWhipUrl && (
                <div style={{ flex: 1, minWidth: 96 }}>
                  <WhipPublisher whipUrl={active.ownerWhipUrl} onStop={() => setReload((n) => n + 1)} />
                  <div className="muted" style={{ fontSize: 11, textAlign: "center", marginTop: 2 }}>我的画面（对方看到）</div>
                </div>
              )}
            </div>
            <button className="btn btn-sm btn-danger" style={{ marginTop: 8 }} disabled={busy} onClick={() => void act("end", { callId: active.id })}>
              挂断
            </button>
          </div>
        )}
        {!active && (view.ownerView?.pending ?? []).length === 0 && (
          <p className="muted small" style={{ margin: 0 }}>
            暂无私密通话申请
          </p>
        )}
      </div>
    );
  }

  // ── 发起者视角 ──
  const my = view.myCall;
  const pkg = view.packages;
  return (
    <div className="card" style={{ padding: 12, marginTop: 10 }}>
      <div className="flex between" style={{ marginBottom: 8 }}>
        <b style={{ fontSize: 13 }}>📞 私密通话（双向 · 仅你和主播可见）</b>
      </div>
      {err && <div className="alert alert-error">{err}</div>}
      {my?.status === "active" && my.whipUrl && (
        <>
          {/* 双向：左边是自己的摄像头（同时在往主播推），右边看主播 */}
          <div className="flex" style={{ gap: 8, alignItems: "flex-start" }}>
            <div style={{ flex: 1, minWidth: 96 }}>
              <WhipPublisher whipUrl={my.whipUrl} onStop={() => setReload((n) => n + 1)} />
              <div className="muted" style={{ fontSize: 11, textAlign: "center", marginTop: 2 }}>我的画面（主播看到）</div>
            </div>
            {my.peerWhepUrl && (
              <div style={{ flex: 2, minWidth: 0 }}>
                <PvViewer whepUrl={whepUrlFor(my.peerWhepUrl, undefined)} />
              </div>
            )}
          </div>
          <div className="flex between" style={{ marginTop: 8 }}>
            <span className="small">
              通话中{countdown != null ? ` · 剩余 ${mmss(countdown)}` : ""}（{my.minutes} 分钟档）
            </span>
            <button className="btn btn-sm btn-danger" disabled={busy} onClick={() => void act("end", { callId: my.callId })}>
              挂断
            </button>
          </div>
        </>
      )}
      {my?.status === "pending" && (
        <div className="flex between" style={{ alignItems: "center" }}>
          <span className="small muted">等待主播接通…（取消将全额退款）</span>
          <button className="btn btn-sm" disabled={busy} onClick={() => void act("end", { callId: my.callId })}>
            取消申请
          </button>
        </div>
      )}
      {!my && (
        <>
          {pickOpen ? (
            <div style={{ display: "grid", gap: 8 }}>
              {pkg.map((p, i) => (
                <button
                  key={i}
                  className="btn"
                  style={{ display: "flex", justifyContent: "space-between" }}
                  disabled={busy}
                  onClick={() => {
                    setPickOpen(false);
                    void act("apply", { roomId, packageIndex: i });
                  }}
                >
                  <span>{p.minutes <= 0 ? "永久" : `${p.minutes} 分钟`}</span>
                  <span style={{ fontWeight: 800 }}>{p.coins} 币</span>
                </button>
              ))}
              <button className="btn btn-sm" onClick={() => setPickOpen(false)}>
                取消
              </button>
            </div>
          ) : (
            <button className="btn btn-primary" style={{ width: "100%" }} onClick={() => setPickOpen(true)}>
              发起私密通话
            </button>
          )}
        </>
      )}
    </div>
  );
}

function countdownOf(expiresAt?: number): number | null {
  if (!expiresAt) return null;
  return Math.max(0, Math.floor((expiresAt - Date.now()) / 1000));
}

/** WHEP 拉对方这一路流（地址已由服务端带好播放凭据；只修正主机名） */
function PvViewer({ whepUrl }: { whepUrl?: string }) {
  const ref = useRef<HTMLVideoElement>(null);
  const [state, setState] = useState<"connecting" | "live" | "error">("connecting");
  useEffect(() => {
    if (!whepUrl) return;
    const pc = new RTCPeerConnection();
    // WHEP 拉流需要收流方向
    pc.addTransceiver("video", { direction: "recvonly" });
    pc.addTransceiver("audio", { direction: "recvonly" });
    let cancelled = false;
    // ontrack 必须在发 offer 之前挂好：远端轨道可能在 answer 设置完成之前就到
    pc.ontrack = (e) => {
      if (cancelled) return;
      if (ref.current && e.streams[0]) {
        ref.current.srcObject = e.streams[0];
        void ref.current.play().catch(() => undefined);
        setState("live");
      }
    };
    const url = normalizeStreamHost(whepUrl) ?? whepUrl;
    (async () => {
      try {
        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        await new Promise<void>((r) => setTimeout(r, 1500));
        const resp = await fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/sdp" },
          body: pc.localDescription?.sdp ?? "",
        });
        if (!resp.ok) {
          // 401：凭据失效（通话已结束 / 被挂断）；上层轮询会收敛到结束态
          if (!cancelled) setState("error");
          return;
        }
        const answer = await resp.text();
        if (cancelled) return;
        await pc.setRemoteDescription({ type: "answer", sdp: answer });
      } catch {
        if (!cancelled) setState("error");
      }
    })();
    return () => {
      cancelled = true;
      pc.close();
    };
  }, [whepUrl]);
  return (
    <div style={{ position: "relative", width: "100%", aspectRatio: "4 / 3", background: "#111", borderRadius: 12, overflow: "hidden" }}>
      <video
        ref={ref}
        autoPlay
        playsInline
        style={{ width: "100%", height: "100%", objectFit: "cover" }}
      />
      {state !== "live" && (
        <span
          style={{
            position: "absolute",
            top: 8,
            right: 10,
            fontSize: 11,
            fontWeight: 700,
            color: state === "error" ? "#ff6b6b" : "#ffd60a",
            textShadow: "0 1px 4px rgba(0,0,0,.8)",
          }}
        >
          {state === "error" ? "对方画面不可用" : "连接中…"}
        </span>
      )}
    </div>
  );
}
