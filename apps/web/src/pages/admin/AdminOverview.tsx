import { useCallback, useEffect, useState } from "react";
import MiniBars from "../../components/MiniBars";
import { get, post } from "../../lib/api";

interface Revenue {
  rechargeTotal: number;
  giftBurn: number;
  vipTotal: number;
  roomFeeTotal: number;
}

interface ExternalSources {
  total: number;
  pulling: number;
  error: number;
}

interface Stats {
  users: number;
  rooms: number;
  publicRooms: number;
  pendingWithdrawals: number;
  revenue?: Revenue;
  liveNow?: number;
  vipCount?: number;
  paidRooms?: number;
  externalSources?: ExternalSources;
  todayNewUsers?: number;
  todayRevenue?: number;
}

interface OverviewUser {
  id: string;
  name: string;
  username: string;
  email: string;
  avatarUrl: string;
  coins: number;
  vipActive: boolean;
  vipExpiresAt: number;
  roomCount: number;
  createdAt: number;
  banned: boolean;
  muted: boolean;
  isSuperAdmin: boolean;
}

interface TrendPoint {
  date: string;
  users: number;
  rooms: number;
  revenue: number;
}

const REVENUE_CARDS: { key: keyof Revenue; label: string; icon: string; tint: string }[] = [
  { key: "rechargeTotal", label: "充值总额", icon: "💰", tint: "rgba(48, 209, 88, 0.14)" },
  { key: "giftBurn", label: "礼物消耗", icon: "🎁", tint: "rgba(255, 159, 10, 0.14)" },
  { key: "vipTotal", label: "会员收入", icon: "👑", tint: "rgba(10, 132, 255, 0.16)" },
  { key: "roomFeeTotal", label: "付费房收入", icon: "🎫", tint: "rgba(94, 92, 230, 0.16)" },
];

const SMALL_CARDS: { label: string; icon: string; value: (s: Stats) => string }[] = [
  { label: "直播中", icon: "🔴", value: (s) => String(s.liveNow ?? 0) },
  { label: "活跃会员", icon: "👑", value: (s) => String(s.vipCount ?? 0) },
  { label: "付费房", icon: "🎫", value: (s) => String(s.paidRooms ?? 0) },
  {
    label: "免费直播源（拉流中）",
    icon: "📡",
    value: (s) => `${s.externalSources?.pulling ?? 0}`,
  },
  { label: "今日新增用户", icon: "🆕", value: (s) => String(s.todayNewUsers ?? 0) },
  {
    label: "今日充值",
    icon: "🪙",
    value: (s) => `${s.todayRevenue ?? 0} 西瓜币`,
  },
];

const FEATURE_LABELS: Record<string, string> = {
  maintenanceEnabled: "维护模式",
  registrationEnabled: "开放注册",
  recordingEnabled: "录播",
  transcodingEnabled: "转码",
  lotteryEnabled: "抽奖",
  publicListEnabled: "公开列表",
};

function fmtTime(ts?: number): string {
  if (!ts) return "—";
  const d = new Date(ts);
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, "0")}:${String(
    d.getMinutes(),
  ).padStart(2, "0")}`;
}

function fmtCoins(n: number): string {
  return n.toLocaleString("zh-CN");
}

export default function AdminOverview() {
  const [stats, setStats] = useState<Stats | null>(null);
  const [users, setUsers] = useState<OverviewUser[]>([]);
  const [features, setFeatures] = useState<Record<string, boolean> | null>(null);
  const [trends, setTrends] = useState<TrendPoint[]>([]);
  const [flagBusy, setFlagBusy] = useState<string | null>(null);

  const load = useCallback(() => {
    get<Stats>("/admin/stats")
      .then(setStats)
      .catch(() => undefined);
    get<OverviewUser[]>("/admin/overview-users")
      .then(setUsers)
      .catch(() => undefined);
    get<Record<string, boolean>>("/admin/features")
      .then(setFeatures)
      .catch(() => undefined);
    get<TrendPoint[]>("/admin/trends")
      .then(setTrends)
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  /** 封禁/解封/禁言/解除禁言：直接复用 /admin/user-flag */
  const flag = async (userId: string, field: "banned" | "muted", value: boolean) => {
    const action = field === "banned" ? (value ? "封禁" : "解封") : value ? "禁言" : "解除禁言";
    if (!window.confirm(`确认对用户执行「${action}」？`)) return;
    setFlagBusy(`${userId}:${field}`);
    try {
      await post("/admin/user-flag", { userId, field, value });
      await get<OverviewUser[]>("/admin/overview-users").then(setUsers);
    } catch {
      // 失败静默，保持原表
    } finally {
      setFlagBusy(null);
    }
  };

  const rev = stats?.revenue;

  return (
    <div>
      <div className="flex between" style={{ marginBottom: 12 }}>
        <h2 style={{ margin: 0 }}>概览</h2>
        {features && (
          <div className="flex wrap" style={{ gap: 6 }}>
            {Object.entries(FEATURE_LABELS).map(([k, label]) => (
              <span key={k} className={`badge ${features[k] ? "badge-ok" : ""}`}>
                {label} {features[k] ? "开" : "关"}
              </span>
            ))}
          </div>
        )}
      </div>

      {/* 盈利总览：四大收入卡片（西瓜币） */}
      <div className="grid grid-4">
        {REVENUE_CARDS.map((c) => (
          <div className="stat-card" key={c.key}>
            <span className="stat-icon" style={{ background: c.tint }}>
              {c.icon}
            </span>
            <div className="muted small">{c.label}</div>
            <div className="num">{fmtCoins(rev?.[c.key] ?? 0)}</div>
            <div className="muted small" style={{ marginTop: 2 }}>
              西瓜币
            </div>
          </div>
        ))}
      </div>

      {/* 运营小卡片 */}
      <div className="grid grid-3" style={{ marginTop: 12 }}>
        {SMALL_CARDS.map((c) => (
          <div className="stat-card" key={c.label} style={{ padding: "14px 16px" }}>
            <div className="flex" style={{ gap: 10, alignItems: "center" }}>
              <span className="stat-icon" style={{ width: 30, height: 30, fontSize: 15, marginBottom: 0 }}>
                {c.icon}
              </span>
              <div>
                <div className="muted small">{c.label}</div>
                <div style={{ fontSize: 20, fontWeight: 700, fontVariantNumeric: "tabular-nums" }}>
                  {stats ? c.value(stats) : "-"}
                </div>
              </div>
            </div>
          </div>
        ))}
      </div>

      {trends.length > 0 && (
        <div className="grid grid-3" style={{ marginTop: 16 }}>
          <div className="card">
            <div className="flex between">
              <h3 style={{ margin: 0, fontSize: 14 }}>📈 新增用户（14 天）</h3>
              <span className="muted small">{trends.reduce((s, t) => s + t.users, 0)}</span>
            </div>
            <MiniBars
              values={trends.map((t) => t.users)}
              labels={trends.map((t) => t.date)}
              color="#0a84ff"
              format={(v) => `${v} 人`}
            />
          </div>
          <div className="card">
            <div className="flex between">
              <h3 style={{ margin: 0, fontSize: 14 }}>📺 新增房间（14 天）</h3>
              <span className="muted small">{trends.reduce((s, t) => s + t.rooms, 0)}</span>
            </div>
            <MiniBars
              values={trends.map((t) => t.rooms)}
              labels={trends.map((t) => t.date)}
              color="#5e5ce6"
              format={(v) => `${v} 个`}
            />
          </div>
          <div className="card">
            <div className="flex between">
              <h3 style={{ margin: 0, fontSize: 14 }}>🪙 充值收入（14 天）</h3>
              <span className="muted small">{fmtCoins(trends.reduce((s, t) => s + t.revenue, 0))} 西瓜币</span>
            </div>
            <MiniBars
              values={trends.map((t) => t.revenue)}
              labels={trends.map((t) => t.date)}
              color="#30d158"
              format={(v) => `${fmtCoins(v)} 西瓜币`}
            />
          </div>
        </div>
      )}

      {/* 用户总览 */}
      <div className="flex between" style={{ marginTop: 20, marginBottom: 8, alignItems: "center" }}>
        <h3 style={{ margin: 0, fontSize: 15 }}>👥 用户总览（{users.length}）</h3>
        <span className="muted small">西瓜币 · 最多展示 500 条</span>
      </div>
      <div className="table-wrap" style={{ maxHeight: 560, overflowY: "auto" }}>
        <table className="table">
          <thead>
            <tr>
              <th>用户</th>
              <th>余额</th>
              <th>会员状态</th>
              <th>房间数</th>
              <th>注册时间</th>
              <th>状态</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            {users.length === 0 && (
              <tr>
                <td className="table-empty" colSpan={7}>
                  暂无用户
                </td>
              </tr>
            )}
            {users.map((u) => (
              <tr key={u.id}>
                <td>
                  <div className="flex" style={{ gap: 10 }}>
                    <span className="avatar" style={{ width: 28, height: 28, fontSize: 12 }}>
                      {u.avatarUrl ? <img src={u.avatarUrl} alt="" /> : u.name?.[0] ?? "U"}
                    </span>
                    <div>
                      {u.name}
                      {u.isSuperAdmin && (
                        <span title="超级管理员" style={{ marginLeft: 6 }}>
                          🛡️
                        </span>
                      )}
                      <div className="muted small">@{u.username}</div>
                    </div>
                  </div>
                </td>
                <td>
                  <span style={{ fontWeight: 600, fontVariantNumeric: "tabular-nums" }}>
                    {fmtCoins(u.coins)}
                  </span>
                  <span className="muted small" style={{ marginLeft: 4 }}>
                    西瓜币
                  </span>
                </td>
                <td>
                  {u.vipActive ? (
                    <span className="badge badge-ok">
                      👑 生效中 · {fmtTime(u.vipExpiresAt)} 到期
                    </span>
                  ) : (
                    <span className="muted small">普通通</span>
                  )}
                </td>
                <td>{u.roomCount}</td>
                <td className="muted">{fmtTime(u.createdAt)}</td>
                <td>
                  {u.banned && <span className="badge badge-live">已封禁</span>}
                  {u.muted && <span className="badge badge-warn">禁言中</span>}
                  {!u.banned && !u.muted && <span className="badge badge-ok">正常</span>}
                </td>
                <td>
                  <div className="flex" style={{ gap: 6 }}>
                    <button
                      className={`btn btn-sm ${u.banned ? "" : "btn-danger"}`}
                      disabled={flagBusy === `${u.id}:banned`}
                      onClick={() => flag(u.id, "banned", !u.banned)}
                    >
                      {u.banned ? "解封" : "封禁"}
                    </button>
                    <button
                      className="btn btn-sm"
                      disabled={flagBusy === `${u.id}:muted`}
                      onClick={() => flag(u.id, "muted", !u.muted)}
                    >
                      {u.muted ? "解除禁言" : "禁言"}
                    </button>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
