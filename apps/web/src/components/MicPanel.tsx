import { memo } from "react";

export interface MicSeat {
  id: string;
  roomId: string;
  userId: string;
  userName: string;
  seatNo: number;
  priceCoins: number;
  /** 1=本次申请使用了免费连麦次数（不扣币）；0=付费 */
  freeMic?: number;
  status: "pending" | "active" | "ended" | "rejected";
  createdAt: number;
  approvedAt?: number;
  /** 后端连麦推流信息：未就绪时为 undefined（前端需容错显示占位） */
  streamKey?: string;
  playbackUrl?: string;
  whepUrl?: string;
}

export interface MicInfo {
  enabled: boolean;
  priceCoins: number;
  maxSeats: number;
  activeSeats: MicSeat[];
  pending?: MicSeat[];
  pendingCount?: number;
  myApplication?: MicSeat;
  isOwner: boolean;
}

function MicPanel({
  mic,
  isLoggedIn,
  busy,
  freeMicLeft = 0,
  onApply,
  onApprove,
  onReject,
  onEnd,
}: {
  mic: MicInfo | null;
  isLoggedIn: boolean;
  busy: boolean;
  /** 当月剩余免费连麦次数（充值等级福利），>0 时申请按钮提示免费 */
  freeMicLeft?: number;
  onApply: () => void;
  onApprove: (id: string) => void;
  onReject: (id: string) => void;
  onEnd: (id: string) => void;
}) {
  if (!mic || !mic.enabled) return null;

  const seats = Array.from({ length: mic.maxSeats }, (_, i) => i + 1);
  const bySeat = new Map(mic.activeSeats.map((s) => [s.seatNo, s]));
  const mine = mic.myApplication;

  return (
    <div className="card">
      <h3>🎙️ 连麦 · {mic.priceCoins} SC / 次</h3>

      <div style={{ display: "flex", gap: 8, margin: "8px 0 12px" }}>
        {seats.map((n) => {
          const s = bySeat.get(n);
          const isMe = s && mine && s.id === mine.id;
          return (
            <div
              key={n}
              style={{
                flex: 1,
                minWidth: 0,
                borderRadius: 10,
                padding: "10px 6px",
                textAlign: "center",
                background: s ? (isMe ? "rgba(37,99,235,.25)" : "rgba(34,197,94,.16)") : "rgba(148,163,184,.10)",
                border: `1px solid ${s ? (isMe ? "#2563eb" : "#22c55e") : "#334155"}`,
              }}
            >
              <div style={{ fontSize: 18 }}>{s ? "🎤" : "＋"}</div>
              <div className="small" style={{ marginTop: 4, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                {s ? s.userName : `麦位 ${n}`}
              </div>
            </div>
          );
        })}
      </div>

      {/* 观众侧：申请 / 等待 / 下麦 */}
      {!mic.isOwner ? (
        !mine ? (
          <button
            type="button"
            className="btn"
            disabled={!isLoggedIn || busy}
            onClick={onApply}
            title={isLoggedIn ? `扣 ${mic.priceCoins} SC 申请连麦` : "登录后可连麦"}
          >
            {freeMicLeft > 0
              ? `申请连麦（本次免费，剩余 ${freeMicLeft} 次）`
              : `申请连麦（${mic.priceCoins} SC）`}
          </button>
        ) : mine.status === "pending" ? (
          <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
            <span className="small muted" style={{ flex: 1 }}>
              {mine.freeMic ? `已用免费额度，等待房主同意…` : `已支付 ${mine.priceCoins} SC，等待房主同意…`}
            </span>
            <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => onEnd(mine.id)}>
              取消（退款）
            </button>
          </div>
        ) : mine.status === "active" ? (
          <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
            <span className="small" style={{ flex: 1, color: "#22c55e" }}>你正在 {mine.seatNo} 号麦位</span>
            <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => onEnd(mine.id)}>
              下麦
            </button>
          </div>
        ) : null
      ) : (
        <>
          {/* 房主侧：排队审批 */}
          {mic.pending && mic.pending.length > 0 ? (
            <div style={{ display: "grid", gap: 6, marginBottom: 8 }}>
              {mic.pending.map((p) => (
                <div
                  key={p.id}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 8,
                    background: "rgba(148,163,184,.08)",
                    borderRadius: 8,
                    padding: "6px 8px",
                  }}
                >
                  <span className="small" style={{ flex: 1 }}>
                    {p.userName} 申请 {p.seatNo} 号麦 · {p.priceCoins} SC
                  </span>
                  <button type="button" className="btn" disabled={busy} onClick={() => onApprove(p.id)}>
                    同意
                  </button>
                  <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => onReject(p.id)}>
                    拒绝退款
                  </button>
                </div>
              ))}
            </div>
          ) : (
            <div className="small muted">暂无待审批申请</div>
          )}

          {/* 房主侧：把在麦上的踢下去 */}
          {mic.activeSeats.length > 0 ? (
            <div style={{ display: "grid", gap: 6 }}>
              {mic.activeSeats.map((s) => (
                <div key={s.id} style={{ display: "flex", alignItems: "center", gap: 8 }}>
                  <span className="small muted" style={{ flex: 1 }}>
                    {s.seatNo} 号麦：{s.userName}
                  </span>
                  <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => onEnd(s.id)}>
                    结束连麦
                  </button>
                </div>
              ))}
            </div>
          ) : null}
        </>
      )}
    </div>
  );
}

export default memo(MicPanel);
