import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { useAuth } from "../context/AuthContext";
import { get } from "../lib/api";

interface LevelInfo {
  level: number;
  threshold: number;
  freeMicPerMonth: number;
  badge: string;
  color: string;
  name: string;
  perks: string[];
}

interface LevelConfig {
  levels: LevelInfo[];
  keepMode: string;
}

interface LevelMe {
  level: number;
  active: boolean;
  badge: string;
  color: string;
  freeMicLeft: number;
  freeMicTotal: number;
  periodKey: string;
  totalRecharged: number;
  periodRecharge: number;
  nextLevel: { level: number; threshold: number; need: number } | null;
}

/** 数值缩写：1000 → 1k，1000000 → 1M … */
function fmt(n: number): string {
  if (n >= 1e12) return `${n / 1e12}万亿`;
  if (n >= 1e8) return `${Math.round(n / 1e8)}亿`;
  if (n >= 1e4) return `${Math.round(n / 1e4)}万`;
  if (n >= 1e3) return `${Math.round(n / 1e3)}k`;
  return String(n);
}

const GRADIENT = "linear-gradient(135deg,#f97316 0%,#e6a23c 45%,#f43f5e 100%)";

export default function Levels() {
  const { user } = useAuth();
  const [cfg, setCfg] = useState<LevelConfig | null>(null);
  const [me, setMe] = useState<LevelMe | null>(null);

  useEffect(() => {
    get<LevelConfig>("/level/config").then(setCfg).catch(() => undefined);
    if (user) {
      get<LevelMe>("/level/me").then(setMe).catch(() => undefined);
    } else {
      setMe(null);
    }
  }, [user]);

  const levels = cfg?.levels ?? [];
  const curLevel = me?.level ?? 0;
  const cur = levels.find((l) => l.level === curLevel);

  return (
    <div className="container" style={{ maxWidth: 1080, margin: "0 auto", padding: "24px 16px 48px" }}>
      {/* Hero */}
      <div
        className="card"
        style={{
          textAlign: "center",
          padding: "36px 24px 28px",
          background: "linear-gradient(135deg,rgba(230,162,60,.18),rgba(244,63,94,.12))",
          border: "1px solid rgba(230,162,60,.35)",
        }}
      >
        <div style={{ fontSize: 44 }}>🍉</div>
        <h1 style={{ margin: "8px 0 4px", fontSize: 28 }}>累计充值，越玩越尊贵</h1>
        <p className="muted" style={{ margin: "0 0 12px" }}>
          共 {levels.length || 10} 个充值等级 · 每级福利递增 · 标识按自然月保持，下月续费即可延续
        </p>
        {user ? (
          <div style={{ fontSize: 14, color: "#e6a23c", fontWeight: 600 }}>
            {me?.active ? (
              <>
                {me.badge} 当前等级 VIP{me.level}（{cur?.name ?? ""}）· 本月剩余免费连麦 {me.freeMicLeft}/{me.freeMicTotal} 次
              </>
            ) : me && me.level > 0 ? (
              <>你已累计充值 {me.totalRecharged} 币，等级 VIP{me.level} 标识本月未激活（下月续费即可点亮）</>
            ) : (
              <>你当前累计充值 {me?.totalRecharged ?? 0} 西瓜币，还差 {me?.nextLevel?.need ?? 1000} 币到 VIP1</>
            )}
          </div>
        ) : (
          <Link className="btn" to="/login" style={{ marginTop: 8 }}>
            登录查看我的等级
          </Link>
        )}
        {me && !me.active && me.level > 0 && (
          <div style={{ marginTop: 8 }}>
            <Link className="btn btn-sm" to="/recharge">
              去充值续费 →
            </Link>
          </div>
        )}
      </div>

      {/* 进度条（登录态） */}
      {user && me && me.nextLevel && (
        <div className="card" style={{ marginTop: 16, padding: "18px 20px" }}>
          <div className="flex between" style={{ marginBottom: 8 }}>
            <span className="small">
              距 VIP{me.nextLevel.level}（{fmt(me.nextLevel.threshold)} 币）还差{" "}
              <b style={{ color: "#e6a23c" }}>{me.nextLevel.need}</b> 币
            </span>
            <span className="small muted">
              已累计 {fmt(me.totalRecharged)} / {fmt(me.nextLevel.threshold)}
            </span>
          </div>
          <div
            style={{
              height: 10,
              borderRadius: 999,
              background: "rgba(148,163,184,.2)",
              overflow: "hidden",
            }}
          >
            <div
              style={{
                height: "100%",
                width: `${Math.min(100, (me.totalRecharged / me.nextLevel.threshold) * 100)}%`,
                background: GRADIENT,
                transition: "width .4s ease",
              }}
            />
          </div>
        </div>
      )}

      {/* 等级卡片矩阵 */}
      <div className="grid grid-2" style={{ marginTop: 20, gap: 14 }}>
        {levels.map((l) => {
          const reached = me ? me.level >= l.level : false;
          const isCurrent = me?.level === l.level;
          return (
            <div
              key={l.level}
              className="card card-hover"
              style={{
                border: isCurrent ? `2px solid ${l.color}` : undefined,
                boxShadow: isCurrent ? `0 0 0 3px ${l.color}33` : undefined,
                position: "relative",
                overflow: "hidden",
              }}
            >
              {isCurrent && (
                <span
                  className="small"
                  style={{
                    position: "absolute",
                    top: 10,
                    right: 10,
                    color: "#fff",
                    background: l.color,
                    borderRadius: 999,
                    padding: "2px 10px",
                    fontSize: 12,
                  }}
                >
                  当前等级
                </span>
              )}
              <div className="flex" style={{ gap: 12, alignItems: "center", marginBottom: 10 }}>
                <span
                  style={{
                    fontSize: 34,
                    filter: reached ? "none" : "grayscale(1) opacity(.5)",
                    transition: "filter .3s",
                  }}
                >
                  {l.badge}
                </span>
                <div>
                  <div style={{ fontWeight: 700, fontSize: 17 }}>
                    VIP{l.level} · {l.name}
                  </div>
                  <span className="small muted" style={{ color: l.color, fontWeight: 600 }}>
                    累计充值 {fmt(l.threshold)} 币解锁
                  </span>
                </div>
              </div>
              <ul style={{ margin: "0 0 0 4px", paddingLeft: 18, fontSize: 13, lineHeight: 1.9 }}>
                {l.perks.map((p) => (
                  <li key={p}>{p}</li>
                ))}
                <li style={{ color: "#22c55e", fontWeight: 600 }}>🎁 每月 {l.freeMicPerMonth} 次免费连麦</li>
              </ul>
              {reached && !isCurrent && (
                <div className="small" style={{ marginTop: 8, color: "#22c55e" }}>
                  ✅ 已达成
                </div>
              )}
              {!reached && (
                <div className="small muted" style={{ marginTop: 8 }}>
                  🔒 {me ? `还差 ${fmt(Math.max(0, l.threshold - me.totalRecharged))} 币` : "登录后查看进度"}
                </div>
              )}
            </div>
          );
        })}
      </div>

      {/* 规则说明 */}
      <div className="card" style={{ marginTop: 20, padding: "18px 20px" }}>
        <h3 style={{ margin: "0 0 10px", fontSize: 16 }}>📜 规则说明</h3>
        <ul className="muted small" style={{ margin: 0, paddingLeft: 18, lineHeight: 2 }}>
          <li>等级由「累计充值」决定，只升不降（与 24h 体验会员是两套独立体系）。</li>
          <li>达到等级后标识在<b>当月自然月</b>内保持；下个自然月需当月充值 ≥ 该级门槛（续费）才继续点亮，否则标识次月 1 日失效。</li>
          <li>免费连麦次数每月 1 日重置；申请连麦时优先扣免费次数，不扣币、主播不分成。</li>
          <li>VIP3+ 专属弹幕颜色 / VIP5+ 专属进场特效 / VIP10 专属客服为文案展示，功能敬请期待。</li>
        </ul>
      </div>
    </div>
  );
}
