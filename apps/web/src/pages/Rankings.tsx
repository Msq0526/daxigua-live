import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { get } from "../lib/api";

type Metric = "viewers" | "gifts";
type Period = "day" | "week" | "all";
type Tab = "rooms" | "users" | "vip";

interface RoomRankItem {
  roomId: string;
  title: string;
  ownerName?: string;
  metricValue: number;
}

interface UserRankItem {
  userId: string;
  userName?: string;
  metricValue: number;
}

interface VipItem {
  userId: string;
  userName?: string;
  expiresAt: number | string;
}

const MEDALS = ["🥇", "🥈", "🥉"];

const ROOM_METRICS: { key: Metric; label: string }[] = [
  { key: "viewers", label: "👀 人气" },
  { key: "gifts", label: "🎁 礼物" },
];

const PERIODS: { key: Period; label: string }[] = [
  { key: "day", label: "今日" },
  { key: "week", label: "本周" },
  { key: "all", label: "总榜" },
];

const TABS: { key: Tab; label: string }[] = [
  { key: "rooms", label: "🏆 房间榜" },
  { key: "users", label: "💎 消费榜" },
  { key: "vip", label: "👑 VIP 榜" },
];

/** 归一化 expiresAt（秒/毫秒/日期串均可） */
function fmtExpiry(v: number | string): string {
  const t = typeof v === "number" ? (v < 1e12 ? v * 1000 : v) : Date.parse(v);
  if (!Number.isFinite(t)) return String(v);
  return new Date(t).toLocaleString("zh-CN", { hour12: false });
}

function fmtMetric(v: number): string {
  return Number(v ?? 0).toLocaleString("zh-CN");
}

function SkeletonRows({ n = 5 }: { n?: number }) {
  return (
    <div className="card" aria-hidden>
      {Array.from({ length: n }).map((_, i) => (
        <div className="list-row" key={i}>
          <span className="skeleton" style={{ width: 26, height: 22, borderRadius: 8 }} />
          <span className="skeleton grow" style={{ height: 14 }} />
          <span className="skeleton" style={{ width: 56, height: 14, borderRadius: 6 }} />
        </div>
      ))}
    </div>
  );
}

function EmptyState({ text }: { text: string }) {
  return (
    <div className="empty" style={{ padding: "72px 0" }}>
      <div style={{ fontSize: 44, marginBottom: 12 }}>🏜️</div>
      <p style={{ margin: 0 }}>{text}</p>
    </div>
  );
}

export default function Rankings() {
  const [tab, setTab] = useState<Tab>("rooms");
  const [period, setPeriod] = useState<Period>("day");
  const [metric, setMetric] = useState<Metric>("viewers");
  const [rooms, setRooms] = useState<RoomRankItem[]>([]);
  const [users, setUsers] = useState<UserRankItem[]>([]);
  const [vip, setVip] = useState<VipItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setFailed(false);

    if (tab === "rooms") {
      get<RoomRankItem[]>(`/rank/rooms?metric=${metric}&period=${period}`)
        .then((r) => {
          if (!alive) return;
          setRooms(Array.isArray(r) ? r : []);
          setLoading(false);
        })
        .catch(() => {
          if (!alive) return;
          setRooms([]);
          setLoading(false);
          setFailed(true);
        });
    } else if (tab === "users") {
      get<UserRankItem[]>(`/rank/users?metric=coins_spent&period=${period}`)
        .then((r) => {
          if (!alive) return;
          setUsers(Array.isArray(r) ? r : []);
          setLoading(false);
        })
        .catch(() => {
          if (!alive) return;
          setUsers([]);
          setLoading(false);
          setFailed(true);
        });
    } else {
      get<VipItem[]>("/rank/vip")
        .then((r) => {
          if (!alive) return;
          setVip(Array.isArray(r) ? r : []);
          setLoading(false);
        })
        .catch(() => {
          if (!alive) return;
          setVip([]);
          setLoading(false);
          setFailed(true);
        });
    }

    return () => {
      alive = false;
    };
  }, [tab, period, metric]);

  const renderBody = () => {
    if (loading) return <SkeletonRows />;

    if (failed) {
      return (
        <EmptyState text="榜单数据未就绪，稍后再来看看吧" />
      );
    }

    if (tab === "rooms") {
      if (rooms.length === 0) return <EmptyState text="暂无数据" />;
      return (
        <div className="card">
          {rooms.map((r, i) => (
            <Link
              key={r.roomId}
              to={`/room/${r.roomId}`}
              className="list-row"
              style={{
                color: "inherit",
                textDecoration: "none",
                borderRadius: 10,
                cursor: "pointer",
              }}
            >
              <span
                style={{
                  width: 26,
                  textAlign: "center",
                  flexShrink: 0,
                  fontSize: i < 3 ? 22 : 14,
                }}
              >
                {MEDALS[i] ?? `${i + 1}`}
              </span>
              <span className="grow" style={{ fontWeight: i < 3 ? 600 : 400 }}>
                {r.title || "未命名房间"}
                {r.ownerName && <span className="muted small"> · {r.ownerName}</span>}
              </span>
              <span className="badge">{fmtMetric(r.metricValue)}</span>
            </Link>
          ))}
        </div>
      );
    }

    if (tab === "users") {
      if (users.length === 0) return <EmptyState text="暂无数据" />;
      return (
        <div className="card">
          {users.map((u, i) => (
            <div className="list-row" key={u.userId}>
              <span
                style={{
                  width: 26,
                  textAlign: "center",
                  flexShrink: 0,
                  fontSize: i < 3 ? 22 : 14,
                }}
              >
                {MEDALS[i] ?? `${i + 1}`}
              </span>
              <span className="grow" style={{ fontWeight: i < 3 ? 600 : 400 }}>
                {u.userName || u.userId}
              </span>
              <span className="badge badge-warn">⭐ {fmtMetric(u.metricValue)}</span>
            </div>
          ))}
        </div>
      );
    }

    // vip
    if (vip.length === 0) return <EmptyState text="暂无数据" />;
    return (
      <div className="card">
        {vip.map((u, i) => (
          <div className="list-row" key={u.userId}>
            <span
              style={{
                width: 26,
                textAlign: "center",
                flexShrink: 0,
                fontSize: i < 3 ? 22 : 14,
              }}
            >
              {MEDALS[i] ?? `${i + 1}`}
            </span>
            <span className="grow" style={{ fontWeight: i < 3 ? 600 : 400 }}>
              {u.userName || u.userId}
            </span>
            <span className="badge badge-ok">👑 {fmtExpiry(u.expiresAt)}</span>
          </div>
        ))}
      </div>
    );
  };

  return (
    <div className="container">
      <div className="page-head">
        <div>
          <h2 className="page-title">排行榜</h2>
          <p className="page-sub">房间人气 / 用户消费 / VIP 会员，看看谁是星耀之星</p>
        </div>
        <div className="page-actions chips" role="tablist" aria-label="榜单类型">
          {TABS.map((t) => (
            <button
              key={t.key}
              type="button"
              className={`chip${tab === t.key ? " active" : ""}`}
              onClick={() => setTab(t.key)}
              role="tab"
              aria-selected={tab === t.key}
            >
              {t.label}
            </button>
          ))}
        </div>
      </div>

      {tab !== "vip" && (
        <div className="flex wrap" style={{ gap: 8, marginBottom: 16 }}>
          {PERIODS.map((p) => (
            <button
              key={p.key}
              type="button"
              className={`chip${period === p.key ? " active" : ""}`}
              onClick={() => setPeriod(p.key)}
            >
              {p.label}
            </button>
          ))}
          {tab === "rooms" && (
            <span className="chips" style={{ marginLeft: "auto" }}>
              {ROOM_METRICS.map((m) => (
                <button
                  key={m.key}
                  type="button"
                  className={`chip${metric === m.key ? " active" : ""}`}
                  onClick={() => setMetric(m.key)}
                >
                  {m.label}
                </button>
              ))}
            </span>
          )}
        </div>
      )}

      {renderBody()}
    </div>
  );
}
