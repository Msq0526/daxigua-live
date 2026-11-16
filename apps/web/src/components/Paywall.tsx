import { useNavigate } from "react-router-dom";

export type PaywallReason = "trial_expired" | "insufficient_balance";

/**
 * 全屏付费墙：作为 Player 的 children 渲染，绝对定位盖在播放器画面上。
 * 两种文案：
 * - trial_expired：试看结束 → 引导开通会员（VIP 不豁免付费房）
 * - insufficient_balance：付费房按分钟扣费但余额不足 → 引导去充值
 */
export default function Paywall({
  reason,
  vipPriceCoins,
  vipDurationHours = 24,
  pricePerMinCoins,
  onBuyVip,
}: {
  reason: PaywallReason;
  /** VIP 价格（币/24小时），来自 /vip/status 或 /system/config；未就绪时按钮不展示价格 */
  vipPriceCoins?: number;
  vipDurationHours?: number;
  /** 付费房单价（币/分钟），来自 room/get 的可选字段 */
  pricePerMinCoins?: number;
  onBuyVip?: () => void;
}) {
  const navigate = useNavigate();
  const insufficient = reason === "insufficient_balance";

  return (
    <div
      style={{
        position: "absolute",
        inset: 0,
        zIndex: 40,
        background: "rgba(0, 0, 0, 0.85)",
        backdropFilter: "blur(8px)",
        WebkitBackdropFilter: "blur(8px)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: 24,
      }}
    >
      <div
        style={{
          textAlign: "center",
          maxWidth: 380,
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          gap: 14,
        }}
      >
        <div style={{ fontSize: 44 }}>{insufficient ? "⚠️" : "⏳"}</div>
        {insufficient ? (
          <>
            <p style={{ margin: 0, fontSize: 16, fontWeight: 600, color: "#fff" }}>
              余额不足，直播按 {pricePerMinCoins ?? "?"} 币/分钟扣费
            </p>
            <p style={{ margin: 0, fontSize: 13, color: "rgba(255,255,255,.65)" }}>
              充值西瓜币后即可继续观看
            </p>
            <div style={{ display: "flex", gap: 10 }}>
              <button className="btn btn-primary" onClick={() => navigate("/recharge")}>
                去充值
              </button>
              <button
                className="btn btn-ghost"
                style={{ color: "rgba(255,255,255,.8)" }}
                onClick={() => navigate("/live-list")}
              >
                离开
              </button>
            </div>
          </>
        ) : (
          <>
            <p style={{ margin: 0, fontSize: 16, fontWeight: 600, color: "#fff" }}>
              试看已结束，充值会员可继续观看免费频道
            </p>
            {vipPriceCoins != null && (
              <p style={{ margin: 0, fontSize: 13, color: "rgba(255,255,255,.65)" }}>
                会员 {vipPriceCoins} 币 / {vipDurationHours} 小时，免费频道期内畅看（付费房不豁免）
              </p>
            )}
            <div style={{ display: "flex", gap: 10 }}>
              <button className="btn btn-primary" onClick={onBuyVip}>
                开通会员{vipPriceCoins != null ? `（${vipPriceCoins}币/${vipDurationHours}小时）` : ""}
              </button>
              <button
                className="btn btn-ghost"
                style={{ color: "rgba(255,255,255,.8)" }}
                onClick={() => navigate("/live-list")}
              >
                离开直播间
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
