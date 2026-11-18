import { useEffect, useRef, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import LiveThumb from "../components/LiveThumb";
import CategoryTabs from "../components/CategoryTabs";
import SearchBox from "../components/SearchBox";
import { useAuth } from "../context/AuthContext";
import { get } from "../lib/api";

interface RoomItem {
  id: string;
  title: string;
  ownerId: string;
  category: string;
  status: string;
  playbackUrl?: string;
  viewerCount: number;
  createdAt: number;
  /** 付费房（可选字段，后端未返回时不渲染角标） */
  isPaid?: boolean;
  pricePerMinCoins?: number;
  /** 引流频道房（TVBox 订阅/外部直链，恒 idle 但可点播） */
  roomType?: "normal" | "redirect";
}

/** 热门影视卡片数据（/vod/hot，无 url 字段——播放时按需校验会员） */
interface VodHotItem {
  id: string;
  name: string;
  cover: string | null;
  category: string;
  sort: number;
  playCount: number;
}

/** 热门影视卡片：播放走会员校验，未登录/非会员跳转处理 */
function VodCardItem({ vod, rank }: { vod: VodHotItem; rank: number }) {
  const nav = useNavigate();
  const onClick = () => {
    // 播放入口统一走 /vod 页的播放器逻辑（会员校验在页内处理）
    nav(`/vod?play=${vod.id}`);
  };
  return (
    <button
      type="button"
      onClick={onClick}
      className="card card-hover"
      style={{ color: "inherit", textAlign: "left", padding: 0, cursor: "pointer", border: "none", background: "var(--card)" }}
    >
      <div style={{ position: "relative" }}>
        {vod.cover ? (
          <img
            src={vod.cover}
            alt={vod.name}
            style={{ width: "100%", height: 140, objectFit: "cover", display: "block", borderRadius: "12px 12px 0 0" }}
          />
        ) : (
          <div
            style={{
              width: "100%",
              height: 140,
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              fontSize: 44,
              background: "var(--glass, rgba(255,255,255,0.04))",
              borderRadius: "12px 12px 0 0",
            }}
          >
            🎬
          </div>
        )}
        <span
          className="badge"
          style={{
            position: "absolute",
            top: 8,
            left: 8,
            background: rank <= 3 ? "linear-gradient(90deg,#f59e0b,#ef4444)" : undefined,
          }}
        >
          🔥 No.{rank}
        </span>
        <span className="badge badge-warn" style={{ position: "absolute", top: 8, right: 8 }}>
          👑 会员专享
        </span>
      </div>
      <div style={{ padding: "12px 14px 14px" }}>
        <h3 style={{ margin: "0 0 4px", fontSize: 15 }}>{vod.name}</h3>
        <p className="muted small" style={{ margin: 0 }}>
          {vod.category} · ▶️ {vod.playCount} 次播放
        </p>
      </div>
    </button>
  );
}

export default function LiveList() {
  const { isAdmin, hasUserPerm } = useAuth();
  const [rooms, setRooms] = useState<RoomItem[]>([]);
  const [category, setCategory] = useState("");
  const [query, setQuery] = useState("");
  const [loading, setLoading] = useState(true);
  const [hotVods, setHotVods] = useState<VodHotItem[]>([]);
  const queryRef = useRef("");

  // 「热门影视」分区数据：/vod/hot 播放量 top100（需登录；未登录时静默为空）
  useEffect(() => {
    if (category !== "热门影视") return;
    let alive = true;
    get<VodHotItem[]>("/vod/hot")
      .then((r) => alive && setHotVods(Array.isArray(r) ? r : []))
      .catch(() => alive && setHotVods([]));
    return () => {
      alive = false;
    };
  }, [category]);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    const params = new URLSearchParams();
    if (category) params.set("category", category);
    if (queryRef.current) params.set("q", queryRef.current);
    const qs = params.toString();

    const load = () => {
      get<RoomItem[]>(`/room/list${qs ? `?${qs}` : ""}`)
        .then((r) => {
          if (!alive) return;
          // 引流频道房（TVBox 订阅/外部直链）无推流会话，恒 idle 但可点播——放行；
          // normal 房仍只显示真实开播中
          setRooms(r.filter((x) => x.status === "active" || x.roomType === "redirect"));
          setLoading(false);
        })
        .catch(() => alive && setLoading(false));
    };
    load();
    // 后台标签页不轮询，省带宽/电量；切回前台立即拉一次
    const timer = setInterval(() => {
      if (!document.hidden) load();
    }, 20000);
    const onVisible = () => {
      if (!document.hidden) load();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      alive = false;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [category, query]);

  return (
    <div className="container">
      <div className="page-head">
        <div>
          <h2 className="page-title">直播广场</h2>
          <p className="page-sub">正在进行的直播，列表自动刷新</p>
        </div>
        <div className="page-actions">
          <SearchBox
            placeholder="搜索直播间…"
            onSearch={(v) => {
              queryRef.current = v;
              setQuery(v);
            }}
          />
          {/* 免费直播源管理已并入后台「内容源管理」：入口指向 /admin/content（旧 /external 路由重定向兜底） */}
          {(isAdmin || hasUserPerm("external_source")) && (
            <Link className="btn btn-sm" to="/admin/content">
              免费直播源管理
            </Link>
          )}
        </div>
      </div>

      <div style={{ marginBottom: 20 }}>
        <CategoryTabs value={category} onChange={setCategory} />
      </div>

      {category === "热门影视" ? (
        hotVods.length === 0 ? (
          <div className="empty" style={{ padding: "80px 0" }}>
            <div style={{ fontSize: 44, marginBottom: 12 }}>🎬</div>
            <p style={{ margin: "0 0 18px" }}>暂无影视内容，敬请期待</p>
          </div>
        ) : (
          <div className="grid grid-3">
            {hotVods.map((v, i) => (
              <VodCardItem key={v.id} vod={v} rank={i + 1} />
            ))}
          </div>
        )
      ) : loading && rooms.length === 0 ? (
        <div className="grid grid-3" aria-hidden>
          {[0, 1, 2].map((i) => (
            <div className="card" key={i}>
              <span className="skeleton skeleton-card" style={{ height: 140 }} />
              <span className="skeleton skeleton-line" style={{ width: "60%", marginTop: 14 }} />
              <span className="skeleton skeleton-line" style={{ width: "35%", marginTop: 8 }} />
            </div>
          ))}
        </div>
      ) : rooms.length === 0 ? (
        <div className="empty" style={{ padding: "80px 0" }}>
          <div style={{ fontSize: 44, marginBottom: 12 }}>📺</div>
          <p style={{ margin: "0 0 18px" }}>
            {query || category ? "没有匹配的直播间" : "暂时没有正在进行的直播"}
          </p>
          <Link className="btn btn-primary" to="/">
            去开一场直播
          </Link>
        </div>
      ) : (
        <div className="grid grid-3">
          {rooms.map((r) => (
            <Link
              to={`/room/${r.id}`}
              key={r.id}
              className="card card-hover"
              style={{ color: "inherit" }}
            >
              <LiveThumb roomId={r.id} playbackUrl={r.playbackUrl} />
              <div className="flex between" style={{ marginTop: 14 }}>
                <span className="flex" style={{ gap: 6 }}>
                  <span className="badge badge-live">直播中</span>
                  {r.isPaid === true && <span className="badge badge-warn">💰付费</span>}
                </span>
                <span className="badge">👀 {r.viewerCount}</span>
              </div>
              <h3 style={{ margin: "10px 0 2px", fontSize: 16 }}>{r.title}</h3>
              <p className="muted small" style={{ margin: 0 }}>
                {r.category || "未分类"}
              </p>
            </Link>
          ))}
        </div>
      )}
    </div>
  );
}
