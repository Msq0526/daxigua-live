import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import Modal from "./Modal";
import { ApiError, get, post } from "../lib/api";

export interface VipStatus {
  active?: boolean;
  expiresAt?: string | number;
  priceCoins?: number;
  durationHours?: number;
  enabled?: boolean;
  freeTrialSeconds?: number;
  permanent?: boolean;
  packages?: { days: number; coins: number; permanent?: boolean; label?: string }[];
}

/** expiresAt 兼容 ISO 字符串 / epoch 毫秒；解析失败原样返回 */
export function formatDate(v?: string | number): string {
  if (v == null || v === "") return "";
  const d = new Date(v);
  return isNaN(d.getTime()) ? String(v) : d.toLocaleString("zh-CN", { hour12: false });
}

function pkgLabel(days: number): string {
  return days <= 0 ? "永久会员" : days === 1 ? "1 天" : `${days} 天`;
}

/**
 * VIP 购买弹层：展示会员档位卡片（后台自定义 1/3/7/30 天 + 永久），选档购买。
 * 后端契约未就绪（/vip/* 404）时降级为错误提示，页面不崩。
 */
export default function VipDialog({
  onClose,
  onPurchased,
}: {
  onClose: () => void;
  /** 购买成功回调（Room 用于恢复播放/心跳，Profile 用于刷新状态） */
  onPurchased?: (expiresAt?: string | number) => void;
}) {
  const [status, setStatus] = useState<VipStatus | null>(null);
  const [loadErr, setLoadErr] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [insufficient, setInsufficient] = useState(false);
  const [newExpiry, setNewExpiry] = useState("");
  const [picked, setPicked] = useState(0);

  useEffect(() => {
    get<VipStatus>("/vip/status")
      .then((s) => {
        setStatus(s);
        // 默认选中第一个非永久档（永久档通常最贵）
        const idx = (s.packages ?? []).findIndex((p) => !p.permanent);
        setPicked(idx >= 0 ? idx : 0);
      })
      .catch((e: unknown) =>
        setLoadErr(e instanceof Error ? e.message : "会员服务暂不可用"),
      );
  }, []);

  const active = status?.active === true;
  const permanent = status?.permanent === true;
  const packages = status?.packages ?? [];

  const purchase = async () => {
    if (busy) return;
    setBusy(true);
    setErr("");
    setInsufficient(false);
    try {
      const r = await post<{ expiresAt?: string | number }>("/vip/purchase", {
        packageIndex: picked,
      });
      const exp = typeof r?.expiresAt === "number" || typeof r?.expiresAt === "string" ? formatDate(r?.expiresAt) : "";
      setNewExpiry(exp.startsWith("2100") ? "永久有效" : exp || "已生效");
      onPurchased?.(r?.expiresAt);
      // 展示新到期时间后自动关闭
      setTimeout(onClose, 1800);
    } catch (e) {
      const code = e instanceof ApiError ? String(e.code) : "";
      const msgText = e instanceof Error ? e.message : "";
      // 余额不足：现有 INSUFFICIENT_BALANCE 错误（code 可能是字符串或 402）
      if (code === "402" || code.includes("INSUFFICIENT") || msgText.includes("余额不足")) {
        setInsufficient(true);
      } else {
        setErr(msgText || "购买失败，请稍后重试");
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title="👑 VIP 会员" onClose={onClose}>
      {newExpiry ? (
        <div className="empty" style={{ padding: "24px 0" }}>
          <div style={{ fontSize: 36 }}>✅</div>
          <p style={{ margin: "8px 0 0" }}>会员开通成功！</p>
          <p className="muted small" style={{ margin: "4px 0 0" }}>
            {newExpiry === "永久有效" ? "永久会员已生效 🎉" : `有效期至 ${newExpiry}`}
          </p>
        </div>
      ) : (
        <>
          <div
            className="card"
            style={{
              margin: "0 0 14px",
              padding: 14,
              background: "linear-gradient(135deg, rgba(255,190,10,.12), rgba(94,92,230,.12))",
            }}
          >
            <div className="flex between" style={{ marginBottom: 6 }}>
              <b>{permanent ? "👑 永久会员" : active ? "会员生效中" : "未开通会员"}</b>
              <span className={`badge ${active ? "badge-ok" : ""}`}>
                {permanent ? "永久有效" : active ? "生效中" : "未开通"}
              </span>
            </div>
            {active && status?.expiresAt && !permanent && (
              <p className="small muted" style={{ margin: 0 }}>
                到期时间：{formatDate(status.expiresAt)}
              </p>
            )}
            {permanent && (
              <p className="small" style={{ margin: 0 }}>
                永久会员特权生效中，无需续费
              </p>
            )}
          </div>

          {loadErr && <div className="alert alert-error">{loadErr}</div>}
          {err && <div className="alert alert-error">{err}</div>}
          {insufficient && (
            <div className="alert alert-error flex between" style={{ gap: 10 }}>
              <span>西瓜币余额不足，无法开通会员</span>
              <Link className="btn btn-sm btn-primary" to="/recharge" onClick={onClose}>
                去充值
              </Link>
            </div>
          )}

          {/* 档位卡片 */}
          {packages.length > 0 && (
            <div className="field">
              <div style={{ display: "grid", gap: 8 }}>
                {packages.map((p, i) => {
                  const sel = picked === i;
                  return (
                    <button
                      key={`${p.days}_${i}`}
                      type="button"
                      className={sel ? "btn btn-primary" : "btn"}
                      style={{
                        width: "100%",
                        display: "flex",
                        justifyContent: "space-between",
                        alignItems: "center",
                        border: sel ? "2px solid var(--accent)" : "1px solid var(--border)",
                        padding: "10px 14px",
                      }}
                      disabled={busy}
                      onClick={() => setPicked(i)}
                    >
                      <span style={{ fontWeight: 700 }}>
                        {pkgLabel(p.days)}
                        {p.permanent && (
                          <span className="badge badge-ok" style={{ marginLeft: 8 }}>
                            永久
                          </span>
                        )}
                        {p.label ? <span className="muted small" style={{ marginLeft: 8 }}>{p.label}</span> : null}
                      </span>
                      <span style={{ fontWeight: 800, color: "var(--accent)" }}>{p.coins} 币</span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          <button
            className="btn btn-primary"
            style={{ width: "100%" }}
            disabled={busy || !!loadErr || packages.length === 0}
            onClick={() => void purchase()}
          >
            {busy
              ? "开通中…"
              : packages.length > 0
                ? `${active ? "续费" : "开通"}（${packages[picked]?.coins ?? ""} 西瓜币 / ${pkgLabel(packages[picked]?.days ?? 1)}）`
                : "开通会员"}
          </button>
          <p className="muted small" style={{ margin: "10px 0 0", textAlign: "center" }}>
            开通后有效期内免费频道无限畅看（付费房不豁免）
          </p>
        </>
      )}
    </Modal>
  );
}
