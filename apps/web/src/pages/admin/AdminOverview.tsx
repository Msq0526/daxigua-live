import { useCallback, useEffect, useState } from "react";
import MiniBars from "../../components/MiniBars";
import { useAuth } from "../../context/AuthContext";
import { get, post } from "../../lib/api";
import { vipBadgeText, type VipPackageView } from "../../lib/vip-packages";
import { hasAdminPerm } from "./permission-labels";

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
  /** 导入频道里服务器正在转推的路数（老版本服务端没有这个字段） */
  restreaming?: number;
}

interface RecordingRoomStatus {
  roomId: string;
  title: string;
  count: number;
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
  /** 影视片源数量（vod_sources） */
  vodCount?: number;
  /** 录播：全局开关 + 每个在播房间的录播存量 */
  recording?: { enabled: boolean; rooms: RecordingRoomStatus[] };
}

/** 主播收礼 Top 榜（/admin/gift-stats） */
interface GiftStat {
  rank: number;
  userId: string;
  /** 展示名：服务端已按「昵称 → 用户名 → ID」回退（字段名沿用 username） */
  username: string;
  giftCount: number;
  totalCoins: number;
}

/** 公开配置只读投影（/system/config，与 App 端看到的一致） */
interface PublicConfigView {
  currencyName: string;
  currencySymbol: string;
  currencyAppVisible: boolean;
  coinRatio: number;
  vipEnabled: boolean;
  /** 旧的单档价格（兼容字段）；实际价格看 vipPackages */
  vipPriceCoins: number;
  vipDurationHours: number;
  /** 会员档位（后台「系统设置」里配的） */
  vipPackages?: VipPackageView[];
  freeTrialSeconds: number;
  paidRoomEnabled: boolean;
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

const SMALL_CARDS: { label: string; icon: string; value: (s: Stats) => string; unit?: string }[] = [
  { label: "用户总数", icon: "👥", value: (s) => String(s.users ?? 0), unit: "人" },
  { label: "直播中", icon: "🔴", value: (s) => String(s.liveNow ?? 0), unit: "个房间" },
  { label: "活跃会员", icon: "👑", value: (s) => String(s.vipCount ?? 0), unit: "人" },
  { label: "付费房", icon: "🎫", value: (s) => String(s.paidRooms ?? 0), unit: "个" },
  { label: "公开房间", icon: "🌐", value: (s) => String(s.publicRooms ?? 0), unit: "个" },
  { label: "待处理提现", icon: "💸", value: (s) => String(s.pendingWithdrawals ?? 0), unit: "笔" },
  { label: "导入频道（转推中）", icon: "📡", value: (s) => String(s.externalSources?.restreaming ?? 0), unit: "路" },
  { label: "今日新增用户", icon: "🆕", value: (s) => String(s.todayNewUsers ?? 0), unit: "人" },
  { label: "今日充值", icon: "🪙", value: (s) => fmtCoins(s.todayRevenue ?? 0), unit: "currency" },
];

const FEATURE_LABELS: Record<string, string> = {
  maintenanceEnabled: "维护模式",
  registrationEnabled: "开放注册",
  emailVerifyRequired: "注册邮箱验证",
  inviteCodeEnabled: "邀请码",
  recordingEnabled: "录播",
  transcodingEnabled: "转码",
  lotteryEnabled: "抽奖",
  publicListEnabled: "公开列表",
  vodEnabled: "影视库",
};

const RANK_MEDALS = ["🥇", "🥈", "🥉"];

function fmtTime(ts?: number): string {
  if (!ts) return "—";
  const d = new Date(ts);
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, "0")}:${String(
    d.getMinutes(),
  ).padStart(2, "0")}`;
}

function fmtCoins(n: number | undefined): string {
  // 数据面偶发缺字段（如并发加载/旧缓存），undefined 调 toLocaleString 会白屏整页
  return (Number(n) || 0).toLocaleString("zh-CN");
}

/** 数字 + 小号单位：让数值在卡片里始终是视觉中心 */
function KpiValue({ value, unit }: { value: string; unit?: string }) {
  return (
    <div className="admin-kpi-value">
      {value}
      {unit ? <span className="admin-kpi-unit">{unit}</span> : null}
    </div>
  );
}

export default function AdminOverview() {
  const [stats, setStats] = useState<Stats | null>(null);
  const [users, setUsers] = useState<OverviewUser[]>([]);
  const [features, setFeatures] = useState<Record<string, boolean> | null>(null);
  const [trends, setTrends] = useState<TrendPoint[]>([]);
  const [giftStats, setGiftStats] = useState<GiftStat[]>([]);
  const [pubCfg, setPubCfg] = useState<PublicConfigView | null>(null);
  const [flagBusy, setFlagBusy] = useState<string | null>(null);
  // 封禁 / 禁言是两个权限点：没有对应权限的不显示按钮（服务端同样会拒）
  const { user: me } = useAuth();
  const canBan = hasAdminPerm(me?.permissions, "users.ban");
  const canMute = canBan || hasAdminPerm(me?.permissions, "users.mute");

  /** 轻量的几项：统计数字、功能开关、当前生效配置 */
  const loadQuick = useCallback(() => {
    get<Stats>("/admin/stats")
      .then(setStats)
      .catch(() => undefined);
    get<Record<string, boolean>>("/admin/features")
      .then(setFeatures)
      .catch(() => undefined);
    get<PublicConfigView>("/system/config")
      .then(setPubCfg)
      .catch(() => undefined);
  }, []);

  const load = useCallback(() => {
    loadQuick();
    get<OverviewUser[]>("/admin/overview-users")
      .then(setUsers)
      .catch(() => undefined);
    get<TrendPoint[]>("/admin/trends")
      .then(setTrends)
      .catch(() => undefined);
    // 排行榜页面只展示前 5：接口支持 limit（服务端还会兜底截断）
    get<GiftStat[]>("/admin/gift-stats?limit=5")
      .then((r) => setGiftStats((Array.isArray(r) ? r : []).slice(0, 5)))
      .catch(() => undefined);
  }, [loadQuick]);

  useEffect(() => {
    load();
  }, [load]);

  // 配置可能在「系统设置」里被改了（也可能是另一位管理员改的）：
  // 每 30 秒、以及切回这个窗口时重新取一次，顶上的配置徽标不会再停在旧数字上
  useEffect(() => {
    const timer = setInterval(loadQuick, 30_000);
    const onVisible = () => {
      if (document.visibilityState === "visible") loadQuick();
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", loadQuick);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", loadQuick);
    };
  }, [loadQuick]);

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
  const recordingRooms = stats?.recording?.rooms ?? [];

  return (
    <div className="admin-overview">
      <div className="admin-page-head">
        <div>
          <h2>概览</h2>
          <p className="muted small" style={{ margin: "2px 0 0" }}>
            平台收入、运营数据与主播收益一览
          </p>
        </div>
        {features && (
          <div className="flex wrap admin-badge-row">
            {Object.entries(FEATURE_LABELS).map(([k, label]) => (
              <span key={k} className={`badge ${features[k] ? "badge-ok" : ""}`}>
                {label} {features[k] ? "开" : "关"}
              </span>
            ))}
          </div>
        )}
      </div>

      {/* 系统配置只读视图：与 App 端 /system/config 投影一致（App 端 admin 参考用），修改入口在「系统设置」 */}
      {pubCfg && (
        <div className="card admin-panel admin-config-card">
          <div className="admin-panel-head">
            <h3 className="admin-panel-title">⚙️ 当前生效配置（只读）</h3>
            <span className="muted small">与 App 端拉取的一致 · 修改请到「系统设置」</span>
          </div>
          <div className="flex wrap admin-badge-row">
            <span className="badge">
              货币 {pubCfg.currencyName}（{pubCfg.currencySymbol}）
            </span>
            <span className="badge">
              汇率 1元={pubCfg.coinRatio}
              {pubCfg.currencySymbol}
            </span>
            <span
              className={`badge ${pubCfg.vipEnabled ? "badge-ok" : ""}`}
              title={
                pubCfg.vipPackages && pubCfg.vipPackages.length > 0
                  ? `档位：${pubCfg.vipPackages
                      .map((p) => `${p.permanent || !p.days ? "永久" : `${p.days} 天`} ${p.coins}${pubCfg.currencySymbol}`)
                      .join("、")}`
                  : undefined
              }
            >
              {vipBadgeText({
                vipEnabled: pubCfg.vipEnabled,
                vipPackages: pubCfg.vipPackages,
                vipPriceCoins: pubCfg.vipPriceCoins,
                vipDurationHours: pubCfg.vipDurationHours,
                currencySymbol: pubCfg.currencySymbol,
              })}
            </span>
            <span className="badge">试看 {pubCfg.freeTrialSeconds}s</span>
            <span className={`badge ${pubCfg.paidRoomEnabled ? "badge-ok" : ""}`}>
              付费房 {pubCfg.paidRoomEnabled ? "开" : "关"}
            </span>
            <span className={`badge ${pubCfg.currencyAppVisible ? "badge-ok" : ""}`}>
              App 显示货币 {pubCfg.currencyAppVisible ? "是" : "否"}
            </span>
            {features && (
              <span className={`badge ${features.registrationEnabled ? "badge-ok" : ""}`}>
                注册 {features.registrationEnabled ? "开" : "关"}
              </span>
            )}
          </div>
        </div>
      )}

      {/* 盈利总览：四大收入卡片（西瓜币） */}
      <div className="admin-section-title">
        <h3>💰 收入概览</h3>
        <span className="muted small">单位：{pubCfg?.currencyName ?? "币"}</span>
      </div>
      <div className="admin-kpi-grid admin-kpi-grid-4">
        {REVENUE_CARDS.map((c) => (
          <div className="stat-card admin-kpi" key={c.key}>
            <div className="admin-kpi-head">
              <span className="stat-icon admin-kpi-icon" style={{ background: c.tint }}>
                {c.icon}
              </span>
              <span className="admin-kpi-label">{c.label}</span>
            </div>
            <KpiValue value={fmtCoins(rev?.[c.key] ?? 0)} unit={pubCfg?.currencyName ?? "币"} />
          </div>
        ))}
      </div>

      {/* 运营小卡片 */}
      <div className="admin-section-title">
        <h3>📈 运营数据</h3>
        <span className="muted small">实时统计</span>
      </div>
      <div className="admin-kpi-grid admin-kpi-grid-3">
        {SMALL_CARDS.map((c) => (
          <div className="stat-card admin-kpi" key={c.label}>
            <div className="admin-kpi-head">
              <span className="stat-icon admin-kpi-icon">{c.icon}</span>
              <span className="admin-kpi-label">{c.label}</span>
            </div>
            <KpiValue
              value={stats ? c.value(stats) : "-"}
              unit={stats ? (c.unit === "currency" ? (pubCfg?.currencyName ?? "币") : c.unit) : undefined}
            />
          </div>
        ))}
      </div>

      {/* 直播间 / 影视 / 录播状态：点名要有的三项 */}
      <div className="admin-section-title">
        <h3>📺 直播间 / 影视 / 录播</h3>
      </div>
      <div className="admin-kpi-grid admin-kpi-grid-3">
        <div className="stat-card admin-kpi">
          <div className="admin-kpi-head">
            <span className="stat-icon admin-kpi-icon">📺</span>
            <span className="admin-kpi-label">直播间总数 / 在播</span>
          </div>
          <KpiValue
            value={stats ? `${stats.rooms}` : "-"}
            unit={stats ? `/ ${stats.liveNow ?? 0} 在播` : undefined}
          />
        </div>
        <div className="stat-card admin-kpi">
          <div className="admin-kpi-head">
            <span className="stat-icon admin-kpi-icon">🎬</span>
            <span className="admin-kpi-label">影片数量（影视源）</span>
          </div>
          <KpiValue value={stats ? String(stats.vodCount ?? 0) : "-"} unit="条" />
        </div>
        <div className="stat-card admin-kpi admin-kpi-recording">
          <div className="admin-kpi-head">
            <span className="stat-icon admin-kpi-icon">🎞️</span>
            <span className="admin-kpi-label">
              录播功能{" "}
              <span className={`badge ${stats?.recording?.enabled ? "badge-ok" : ""}`}>
                {stats?.recording?.enabled ? "开" : "关"}
              </span>
            </span>
          </div>
          <KpiValue value={stats?.recording?.enabled ? "已开启" : "已关闭"} />
          <div className="admin-recording-list">
            {recordingRooms.length > 0 ? (
              recordingRooms.map((rm) => (
                <div key={rm.roomId} className="admin-recording-row">
                  <span className="admin-recording-name" title={rm.title || rm.roomId}>
                    {rm.title || rm.roomId}
                  </span>
                  <span className="muted small">{rm.count > 0 ? `${rm.count} 条` : "未产生录播"}</span>
                </div>
              ))
            ) : (
              <span className="muted small">当前无在播房间</span>
            )}
          </div>
        </div>
      </div>

      {/* 主播收礼 Top 榜：gift_receive 按主播聚合（礼物笔数 / 折合西瓜币） */}
      <div className="admin-section-title">
        <h3>🎁 主播收益排行榜</h3>
        <span className="muted small">Top 5 · 按收款流水聚合</span>
      </div>
      <div className="card admin-panel admin-leaderboard">
        {giftStats.length === 0 ? (
          <div className="admin-empty">暂无数据</div>
        ) : (
          <ol className="admin-rank-list">
            {giftStats.map((g) => (
              <li className="admin-rank-row" key={g.userId}>
                <span className={`admin-rank-no${g.rank <= 3 ? " is-top" : ""}`}>
                  {g.rank <= 3 ? RANK_MEDALS[g.rank - 1] : g.rank}
                </span>
                <span className="admin-rank-main">
                  <span className="admin-rank-name" title={g.username || g.userId}>
                    {g.username || g.userId}
                  </span>
                  <span className="admin-rank-sub">{g.giftCount} 笔礼物</span>
                </span>
                <span className="admin-rank-coins">
                  {fmtCoins(g.totalCoins)}
                  <span className="admin-rank-unit">币</span>
                </span>
              </li>
            ))}
          </ol>
        )}
      </div>

      {trends.length > 0 && (
        <>
          <div className="admin-section-title">
            <h3>📊 近 14 天趋势</h3>
          </div>
          <div className="admin-kpi-grid admin-kpi-grid-3 admin-trends">
            <div className="card admin-trend-card">
              <div className="admin-panel-head">
                <h3 className="admin-panel-title">📈 新增用户（14 天）</h3>
                <span className="muted small">{trends.reduce((s, t) => s + t.users, 0)}</span>
              </div>
              <MiniBars
                values={trends.map((t) => t.users)}
                labels={trends.map((t) => t.date)}
                color="#0a84ff"
                format={(v) => `${v} 人`}
              />
            </div>
            <div className="card admin-trend-card">
              <div className="admin-panel-head">
                <h3 className="admin-panel-title">📺 新增房间（14 天）</h3>
                <span className="muted small">{trends.reduce((s, t) => s + t.rooms, 0)}</span>
              </div>
              <MiniBars
                values={trends.map((t) => t.rooms)}
                labels={trends.map((t) => t.date)}
                color="#5e5ce6"
                format={(v) => `${v} 个`}
              />
            </div>
            <div className="card admin-trend-card">
              <div className="admin-panel-head">
                <h3 className="admin-panel-title">🪙 充值收入（14 天）</h3>
                <span className="muted small">{fmtCoins(trends.reduce((s, t) => s + t.revenue, 0))} {pubCfg?.currencyName ?? "币"}</span>
              </div>
              <MiniBars
                values={trends.map((t) => t.revenue)}
                labels={trends.map((t) => t.date)}
                color="#30d158"
                format={(v) => `${fmtCoins(v)} ${pubCfg?.currencyName ?? "币"}`}
              />
            </div>
          </div>
        </>
      )}

      {/* 用户总览 */}
      <div className="admin-section-title admin-users-head">
        <h3>👥 用户总览（{stats?.users ?? users.length}）</h3>
        <span className="muted small">最多展示 500 条</span>
      </div>
      <div className="table-wrap admin-users-table">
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
                      {u.name || u.username || u.id}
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
                    {pubCfg?.currencyName ?? "币"}
                  </span>
                </td>
                <td>
                  {u.vipActive ? (
                    <span className="badge badge-ok">
                      {u.vipExpiresAt >= 4102444800000
                        ? "👑 生效中 · 永久"
                        : `👑 生效中 · ${fmtTime(u.vipExpiresAt)} 到期`}
                    </span>
                  ) : (
                    <span className="muted small">普通用户</span>
                  )}
                </td>
                <td>{u.roomCount ?? 0}</td>
                <td className="muted">{fmtTime(u.createdAt)}</td>
                <td>
                  {u.banned && <span className="badge badge-live">已封禁</span>}
                  {u.muted && <span className="badge badge-warn">禁言中</span>}
                  {!u.banned && !u.muted && <span className="badge badge-ok">正常</span>}
                </td>
                <td>
                  {(canBan || canMute) && (
                    <div className="flex" style={{ gap: 6 }}>
                      {canBan && (
                        <button
                          className={`btn btn-sm ${u.banned ? "" : "btn-danger"}`}
                          disabled={flagBusy === `${u.id}:banned`}
                          onClick={() => flag(u.id, "banned", !u.banned)}
                        >
                          {u.banned ? "解封" : "封禁"}
                        </button>
                      )}
                      {canMute && (
                        <button
                          className="btn btn-sm"
                          disabled={flagBusy === `${u.id}:muted`}
                          onClick={() => flag(u.id, "muted", !u.muted)}
                        >
                          {u.muted ? "解除禁言" : "禁言"}
                        </button>
                      )}
                    </div>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
