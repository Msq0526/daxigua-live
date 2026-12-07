import { useCallback, useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import LiveThumb from "../components/LiveThumb";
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
  /** 导入频道房（TVBox 订阅 / 外部直链） */
  roomType?: "normal" | "redirect";
  /** 导入频道的标签名（只有导入频道房带） */
  tags?: string[];
}

/** 广场标签行里的一项：count 是这个标签下当前广场里有几个导入直播间 */
interface PlazaTag {
  id: string;
  name: string;
  count: number;
}

/**
 * 直播广场接口的返回（用户拍板：没有「全部」，只有一行细分标签）：
 * rooms = 自己开播的（在播，按人气）在前 + 当前标签下的导入直播间（最多 50 个，坏了自动补位）；
 * tags = 标签行；tag = 这次实际选中的标签。
 */
interface PlazaPage {
  rooms: RoomItem[];
  tags: PlazaTag[];
  tag: string;
}

const isNormal = (r: RoomItem) => (r.roomType ?? "normal") === "normal";

/** 搜索结果的本地排序：自己开播且在播的在前（按人气），其余随后 */
function deriveSearch(list: RoomItem[]): RoomItem[] {
  const userLive = list
    .filter((r) => isNormal(r) && r.status === "active")
    .sort((a, b) => (b.viewerCount ?? 0) - (a.viewerCount ?? 0));
  const rest = list.filter((r) => !userLive.includes(r));
  return [...userLive, ...rest];
}

export default function LiveList() {
  const { isAdmin, hasUserPerm } = useAuth();
  const [tag, setTag] = useState("");
  const [activeTag, setActiveTag] = useState("");
  const [tags, setTags] = useState<PlazaTag[]>([]);
  const [query, setQuery] = useState("");
  const [rooms, setRooms] = useState<RoomItem[]>([]);
  const [loading, setLoading] = useState(true);
  const reqId = useRef(0);

  /** 拉广场：搜索词非空时走 /room/list?q= 本地排序（plaza 接口不含 q，避免每敲一个字打聚合接口） */
  const load = useCallback(async () => {
    const myReq = ++reqId.current;
    setLoading(true);
    try {
      let result: PlazaPage;
      if (query) {
        const list = await get<RoomItem[]>("/room/list?q=" + encodeURIComponent(query));
        result = { rooms: deriveSearch(list ?? []), tags: [], tag: "" };
      } else {
        const params = new URLSearchParams();
        if (tag) params.set("tag", tag);
        const data = await get<PlazaPage | RoomItem[]>(`/room/plaza?${params.toString()}`);
        result = Array.isArray(data)
          ? { rooms: data, tags: [], tag: "" }
          : { rooms: data?.rooms ?? [], tags: data?.tags ?? [], tag: data?.tag ?? "" };
      }
      if (myReq !== reqId.current) return; // 过期响应丢弃
      setRooms(result.rooms);
      setTags(result.tags);
      setActiveTag(result.tag);
    } catch {
      /* 保留上一屏内容，下一轮再试 */
    } finally {
      if (myReq === reqId.current) setLoading(false);
    }
  }, [tag, query]);

  // 挂载、切标签、搜索词变化、切回前台时刷新；停留期间 20 秒一轮
  useEffect(() => {
    void load();
    const timer = setInterval(() => {
      if (!document.hidden) void load();
    }, 20000);
    const onVisible = () => {
      if (!document.hidden) void load();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [load]);

  const current = tags.find((t) => t.id === activeTag);

  return (
    <div className="container">
      <div className="page-head">
        <div>
          <h2 className="page-title">直播广场</h2>
          <p className="page-sub">自己开播的直播间排在最前，下面是各标签里的导入频道；列表自动刷新</p>
        </div>
        <div className="page-actions">
          <SearchBox
            placeholder="搜索直播间…"
            onSearch={(v) => setQuery(v)}
          />
          {/* 免费直播源管理已并入后台「内容源管理」：入口指向 /admin/content */}
          {(isAdmin || hasUserPerm("external_source")) && (
            <Link className="btn btn-sm" to="/admin/content">
              免费直播源管理
            </Link>
          )}
        </div>
      </div>

      {/* 标签行：只有细分标签，没有「全部」；搜索时不显示 */}
      {!query && tags.length > 0 && (
        <div className="chips" role="tablist" aria-label="直播标签" style={{ marginBottom: 16 }}>
          {tags.map((t) => (
            <button
              type="button"
              key={t.id}
              role="tab"
              aria-selected={t.id === activeTag}
              className={`chip${t.id === activeTag ? " active" : ""}`}
              onClick={() => setTag(t.id)}
            >
              {t.name}
              <span className="chip-count">{t.count}</span>
            </button>
          ))}
        </div>
      )}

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
            {query ? "没有匹配的直播间" : current ? `「${current.name}」里暂时没有在播的直播间` : "暂时没有正在进行的直播"}
          </p>
          {!query && (
            <Link className="btn btn-primary" to="/">
              去开一场直播
            </Link>
          )}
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
                  {r.roomType === "redirect" ? (
                    // 导入频道：显示它自己的标签（最多两个）；一个标签都没打的写「导入频道」
                    (r.tags?.length ? r.tags.slice(0, 2) : ["导入频道"]).map((t) => (
                      <span key={t} className="badge">
                        {t}
                      </span>
                    ))
                  ) : r.status === "active" ? (
                    <span className="badge badge-live">直播中</span>
                  ) : (
                    <span className="badge">未开播</span>
                  )}
                  {r.isPaid === true && <span className="badge badge-warn">💰付费</span>}
                </span>
                <span className="badge">👀 {r.viewerCount}</span>
              </div>
              <h3 style={{ margin: "10px 0 2px", fontSize: 16 }}>{r.title}</h3>
              {/* 导入频道的标签已经写在角标上，这里不再重复一遍分类 */}
              <p className="muted small" style={{ margin: 0, minHeight: "1.5em" }}>
                {r.roomType === "redirect" && r.tags?.length ? "" : r.category || "未分类"}
              </p>
            </Link>
          ))}
        </div>
      )}
    </div>
  );
}
