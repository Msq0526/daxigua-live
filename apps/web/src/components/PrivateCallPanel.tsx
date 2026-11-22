import { useCallback, useEffect, useRef, useState } from "react";
import { get, post } from "../lib/api";
import WhipPublisher from "./WhipPublisher";

/** 会员档位式通话档位 */
export interface PvPackage {
  minutes: number;
  coins: number;
}

interface PvView {
  pvEnabled: boolean;
  /** 功能开启且房主有直播权限（二者同时满足才显示入口） */
  pvAvailable?: boolean;
  packages: PvPackage[];
  isOwner: boolean;
  myCall: {
    callId: string;
    status: "pending" | "active" | "ended" | "rejected";
    minutes: number;
    expiresAt?: number;
    whipUrl: string;
    playbackUrl: string;
  } | null;
  ownerView: {
    pending: { id: string; userName: string }[];
    active: { id: string; userName: string; whepUrl?: string } | null;
  } | null;
  active: { callId: string; userId: string; userName: string; minutes: number; expiresAt?: number } | null;
}

/** 秒级倒计时（active 且有 expiresAt 时启用） */
function mmss(sec: number): string {
  return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}`;
}

/**
 * 1v1 私密视频通话面板（Room 页内）：
 * - 发起者（非主播观众）：档位选择 → 申请扣费 → pending → active 推摄像头（WHIP）+ 倒计时
 * - 主播：审批队列 + 私密画面卡（WHEP 播对方，仅双方可见）
 * - 其他观众：不渲染（父组件按身份裁剪）
 */
export default function PrivateCallPanel({ roomId, userId }: { roomId: string; userId: string }) {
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
  const countdown = countdownOf(view.myCall?.expiresAt);

  // ── 主播视角 ──
  if (view.isOwner) {
    const active = view.ownerView?.active ?? null;
    return (
      <div className="card" style={{ padding: 12, marginTop: 10 }}>
        <div className="flex between" style={{ marginBottom: 8 }}>
          <b style={{ fontSize: 13 }}>📞 私密通话（仅你和对方可见）</b>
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
        {active && view.ownerView?.active?.whepUrl && (
          <div>
            <div className="small muted" style={{ marginBottom: 4 }}>
              与 {view.ownerView.active.userName} 通话中{countdown != null ? ` · 剩余 ${mmss(countdown)}` : ""}
            </div>
            {/* WHEP 拉对方摄像头：复用 MicTile 的播放逻辑较重，这里直接用 video + WHEP 拉流组件 */}
            <PvViewer whepUrl={view.ownerView.active.whepUrl} />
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
        <b style={{ fontSize: 13 }}>📞 私密通话（仅你和主播可见）</b>
      </div>
      {err && <div className="alert alert-error">{err}</div>}
      {my?.status === "active" && (
        <>
          <WhipPublisher whipUrl={my.whipUrl} onStop={() => setReload((n) => n + 1)} />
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
      {userId === "" && null}
    </div>
  );
}

function countdownOf(expiresAt?: number): number | null {
  if (!expiresAt) return null;
  return Math.max(0, Math.floor((expiresAt - Date.now()) / 1000));
}

/** 极简 WHEP 拉流（主播看对方摄像头）——复用 MicTile 的 SDP 交换逻辑的轻量版 */
function PvViewer({ whepUrl }: { whepUrl: string }) {
  const ref = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    const pc = new RTCPeerConnection();
    // WHEP 拉流需要收流方向
    pc.addTransceiver("video", { direction: "recvonly" });
    pc.addTransceiver("audio", { direction: "recvonly" });
    let cancelled = false;
    (async () => {
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      await new Promise<void>((r) => setTimeout(r, 1500));
      const resp = await fetch(whepUrl, {
        method: "POST",
        headers: { "Content-Type": "application/sdp" },
        body: pc.localDescription?.sdp ?? "",
      });
      if (!resp.ok) return;
      const answer = await resp.text();
      if (cancelled) return;
      await pc.setRemoteDescription({ type: "answer", sdp: answer });
      pc.ontrack = (e) => {
        if (ref.current && e.streams[0]) {
          ref.current.srcObject = e.streams[0];
          void ref.current.play().catch(() => undefined);
        }
      };
    })();
    return () => {
      cancelled = true;
      pc.close();
    };
  }, [whepUrl]);
  return (
    <video
      ref={ref}
      autoPlay
      playsInline
      style={{ width: "100%", aspectRatio: "4 / 3", background: "#111", borderRadius: 12, objectFit: "cover" }}
    />
  );
}

