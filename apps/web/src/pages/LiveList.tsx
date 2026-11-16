import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import LiveThumb from "../components/LiveThumb";
import CategoryTabs from "../components/CategoryTabs";
import SearchBox from "../components/SearchBox";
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
}

export default function LiveList() {
  const [rooms, setRooms] = useState<RoomItem[]>([]);
  const [category, setCategory] = useState("");
  const [query, setQuery] = useState("");
  const [loading, setLoading] = useState(true);
  const queryRef = useRef("");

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
          setRooms(r.filter((x) => x.status === "active"));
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
        </div>
      </div>

      <div style={{ marginBottom: 20 }}>
        <CategoryTabs value={category} onChange={setCategory} />
      </div>

      {loading && rooms.length === 0 ? (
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
