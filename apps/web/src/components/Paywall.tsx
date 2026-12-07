import { useNavigate } from "react-router-dom";
import { vipPriceHint, type VipPackageView } from "../lib/vip-packages";

export type PaywallReason = "trial_expired" | "insufficient_balance" | "site_trial_expired";

/** 付费墙触发场景：付费房服务端 402 / 全站试看到期（前端本地计时） */
export type PaywallScenario = "paid_room" | "site_trial";

/**
 * 全屏付费墙：作为 Player 的 children 渲染，绝对定位盖在播放器画面上。
 * 三种文案：
 * - trial_expired：付费房试看结束 → 引导开通会员（VIP 不豁免付费房）
 * - insufficient_balance：付费房按分钟扣费但余额不足 → 引导去充值
 * - site_trial_expired：全站直播试看 180 秒到期（含 redirect 源房）→ 开通会员畅看全部直播
 *
 * guest（未登录）：游客没有钱包也不能开会员，三种场景的主按钮统一是「登录 / 注册」——
 * 否则点「开通会员」只会得到一个 401。
 */
export default function Paywall({
  reason,
  vipPriceCoins,
  vipDurationHours = 24,
  vipPackages,
  pricePerMinCoins,
  onBuyVip,
  guest = false,
  onLogin,
}: {
  reason: PaywallReason;
  /** 当前未登录：主按钮换成登录 */
  guest?: boolean;
  onLogin?: () => void;
  /** 旧的单档价格（/vip/status 或 /system/config），只在拿不到档位时用来显示 */
  vipPriceCoins?: number;
  vipDurationHours?: number;
  /** 会员档位（后台配置的，/vip/status 或 /system/config 的 packages）：价格以它为准 */
  vipPackages?: VipPackageView[];
  /** 付费房单价（币/分钟），来自 room/get 的可选字段 */
  pricePerMinCoins?: number;
  onBuyVip?: () => void;
}) {
  const navigate = useNavigate();
  const insufficient = reason === "insufficient_balance";
  const siteTrial = reason === "site_trial_expired";
  // 价格提示：按后台配置的档位显示，拿不到档位才退回旧的单档写法
  const priceHint = vipPriceHint(vipPackages, { coins: vipPriceCoins, hours: vipDurationHours });

  if (guest) {
    return (
      <div style={{ position: "absolute", inset: 0, zIndex: 40, background: "rgba(0, 0, 0, 0.85)" }}>
        <div
          style={{
            position: "absolute",
            inset: 0,
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            justifyContent: "center",
            gap: 14,
            padding: 24,
            textAlign: "center",
          }}
        >
          <div style={{ fontSize: 44 }}>{insufficient ? "🔒" : "🎬"}</div>
          <p style={{ margin: 0, fontSize: 16, fontWeight: 600, color: "#fff" }}>
            {insufficient
              ? "这是付费直播间，登录并充值后即可观看"
              : siteTrial
                ? "免费试看已结束，登录并开通会员畅看全部直播"
                : "本直播间免费试看已结束，登录并开通会员继续观看"}
          </p>
          <div style={{ display: "flex", gap: 10 }}>
            <button className="btn btn-primary" onClick={onLogin}>
              登录 / 注册
            </button>
            <button
              className="btn btn-ghost"
              style={{ color: "rgba(255,255,255,.8)" }}
              onClick={() => navigate("/live-list")}
            >
              离开
            </button>
          </div>
        </div>
      </div>
    );
  }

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
        <div style={{ fontSize: 44 }}>{insufficient ? "⚠️" : siteTrial ? "🎬" : "⏳"}</div>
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
        ) : siteTrial ? (
          <>
            <p style={{ margin: 0, fontSize: 16, fontWeight: 600, color: "#fff" }}>
              免费试看已结束，开通会员畅看全部直播
            </p>
            {priceHint && (
              <p style={{ margin: 0, fontSize: 13, color: "rgba(255,255,255,.65)" }}>
                会员 {priceHint}，有效期内畅看全部直播间
              </p>
            )}
            <div style={{ display: "flex", gap: 10 }}>
              <button className="btn btn-primary" onClick={onBuyVip}>
                开通会员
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
        ) : (
          <>
            <p style={{ margin: 0, fontSize: 16, fontWeight: 600, color: "#fff" }}>
              试看已结束，充值会员可继续观看免费频道
            </p>
            {priceHint && (
              <p style={{ margin: 0, fontSize: 13, color: "rgba(255,255,255,.65)" }}>
                会员 {priceHint}，免费频道期内畅看（付费房不豁免）
              </p>
            )}
            <div style={{ display: "flex", gap: 10 }}>
              <button className="btn btn-primary" onClick={onBuyVip}>
                开通会员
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
