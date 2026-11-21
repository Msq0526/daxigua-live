import { useCallback, useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import LiveThumb from "../components/LiveThumb";
import CategoryTabs, { PLAZA_TABS, type PlazaTabKey } from "../components/CategoryTabs";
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

interface PlazaPage {
  rooms: RoomItem[];
  hasMore: boolean;
}

/** 标签（/tags/list 投影） */
interface TagRow {
  id: string;
  name: string;
}

const WOND_PAGE_SIZE = 50;

/** 广场四标签（用户拍板），与 CategoryTabs / mobile ListScreen 对齐 */
const isNormal = (r: RoomItem) => (r.roomType ?? "normal") === "normal";
const isRedirect = (r: RoomItem) => r.roomType === "redirect";

/** 本地派生口径（搜索/接口降级共用）：与 /room/plaza 四标签语义一致 */
function deriveRooms(list: RoomItem[], tab: PlazaTabKey): RoomItem[] {
  switch (tab) {
    case "entertainment":
      return list.filter((r) => isNormal(r) && r.status === "active");
    case "hot":
      return [...list]
        .filter((r) => r.status === "active")
        .sort((a, b) => (b.viewerCount ?? 0) - (a.viewerCount ?? 0))
        .slice(0, 50);
    case "wonderful":
      // 与 /room/plaza 口径一致：只展示推流中（active）的 redirect 房，离线源不上广场
      return list.filter((r) => isRedirect(r) && r.status === "active");
    default: {
      // 全部：娱乐直播（normal active）排最前，其余随后；redirect 房只留推流中的
      const normalActive = list.filter((r) => isNormal(r) && r.status === "active");
      const normalIdle = list.filter((r) => isNormal(r) && r.status !== "active");
      const redirects = list.filter((r) => isRedirect(r) && r.status === "active");
      return [...normalActive, ...normalIdle, ...redirects];
    }
  }
}

export default function LiveList() {
  const { isAdmin, hasUserPerm } = useAuth();
  const [tab, setTab] = useState<string>("");
  const [query, setQuery] = useState("");
  const [rooms, setRooms] = useState<RoomItem[]>([]);
  const [loading, setLoading] = useState(true);
  const queryRef = useRef("");
  // 精彩直播分页状态
  const [wondRooms, setWondRooms] = useState<RoomItem[]>([]);
  const [wondPage, setWondPage] = useState(1);
  const [wondHasMore, setWondHasMore] = useState(false);
  const [wondLoadingMore, setWondLoadingMore] = useState(false);
  const [plazaDegraded, setPlazaDegraded] = useState(false);
  const wondReqId = useRef(0);
  // 精彩直播标签二级筛选（""=全部）
  const [tags, setTags] = useState<TagRow[]>([]);
  const [wondTag, setWondTag] = useState("");

  // 标签列表拉一次（登录才可见广场数据；未登录拉失败静默）
  useEffect(() => {
    get<TagRow[]>("/tags/list")
      .then(setTags)
      .catch(() => undefined);
  }, []);

  /** 拉取一页广场数据；搜索词非空或接口失败时本地派生（/room/list 全量） */
  const fetchPage = useCallback(
    async (key: PlazaTabKey, page: number, tag?: string): Promise<PlazaPage> => {
      // 标签筛选（仅 wonderful 下传 tag）：走 plaza 接口 ?tag= 参数
      // 搜索走本地派生：/room/plaza 契约不含 q，避免每敲一个字打聚合接口
      if (queryRef.current) {
        const list = await get<RoomItem[]>("/room/list?q=" + encodeURIComponent(queryRef.current));
        const derived = deriveRooms(list ?? [], key);
        if (key === "wonderful") {
          const start = (page - 1) * WOND_PAGE_SIZE;
          return { rooms: derived.slice(start, start + WOND_PAGE_SIZE), hasMore: start + WOND_PAGE_SIZE < derived.length };
        }
        return { rooms: derived, hasMore: false };
      }
      const params = new URLSearchParams();
      if (key) params.set("tab", key);
      if (tag && key === "wonderful") params.set("tag", tag);
      params.set("page", String(page));
      params.set("pageSize", String(WOND_PAGE_SIZE));
      const data = await get<PlazaPage | RoomItem[]>(`/room/plaza?${params.toString()}`);
      if (Array.isArray(data)) {
        return { rooms: data, hasMore: data.length >= WOND_PAGE_SIZE };
      }
      return { rooms: data?.rooms ?? [], hasMore: Boolean(data?.hasMore) };
    },
    [],
  );

  // 主加载：tab/query/wondTag 变化或切回前台时整页重置
  const load = useCallback(async () => {
    const key = tab as PlazaTabKey;
    const myReq = ++wondReqId.current;
    setLoading(true);
    try {
      let result: PlazaPage;
      try {
        result = await fetchPage(key, 1, wondTag);
        setPlazaDegraded(false);
      } catch {
        // plaza 未上线/失败：降级 /room/list 同口径派生（redirect 房恒 idle 放行在前端派生口径内已处理）
        const list = await get<RoomItem[]>("/room/list");
        const derived = deriveRooms(list ?? [], key);
        if (key === "wonderful") {
          result = { rooms: derived.slice(0, WOND_PAGE_SIZE), hasMore: derived.length > WOND_PAGE_SIZE };
        } else {
          result = { rooms: derived, hasMore: false };
        }
        setPlazaDegraded(true);
      }
      if (myReq !== wondReqId.current) return; // 过期响应丢弃
      if (key === "wonderful") {
        setWondRooms(result.rooms);
        setWondPage(1);
        setWondHasMore(result.hasMore);
      } else {
        setRooms(result.rooms);
      }
      setLoading(false);
    } catch {
      if (myReq === wondReqId.current) setLoading(false);
    }
  }, [tab, wondTag, fetchPage]);

  useEffect(() => {
    void load();
    // 精彩直播是分页拉取，不做轮询（避免翻页重复加载第一页）；其余标签保持 20s 轮询
    if (tab === "wonderful") return;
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
  }, [load, tab]);

  /** 精彩直播加载更多（只对 wonderful 生效；带上当前标签筛选） */
  const loadMoreWonderful = useCallback(async () => {
    if (tab !== "wonderful" || wondLoadingMore || !wondHasMore) return;
    setWondLoadingMore(true);
    const next = wondPage + 1;
    const myReq = ++wondReqId.current;
    try {
      let result: PlazaPage;
      try {
        result = await fetchPage("wonderful", next, wondTag);
        setPlazaDegraded(false);
      } catch {
        const list = await get<RoomItem[]>("/room/list");
        const derived = deriveRooms(list ?? [], "wonderful");
        const start = (next - 1) * WOND_PAGE_SIZE;
        result = { rooms: derived.slice(start, start + WOND_PAGE_SIZE), hasMore: start + WOND_PAGE_SIZE < derived.length };
        setPlazaDegraded(true);
      }
      if (myReq !== wondReqId.current) return;
      setWondRooms((prev) => {
        const seen = new Set(prev.map((r) => r.id));
        return [...prev, ...result.rooms.filter((r) => !seen.has(r.id))];
      });
      setWondPage(next);
      setWondHasMore(result.hasMore);
    } catch {
      /* keep */
    } finally {
      if (myReq === wondReqId.current) setWondLoadingMore(false);
    }
  }, [tab, wondTag, wondLoadingMore, wondHasMore, wondPage, fetchPage]);

  const currentTab = PLAZA_TABS.find((t) => t.key === tab) ?? PLAZA_TABS[0];
  const data = tab === "wonderful" ? wondRooms : rooms;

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
        <CategoryTabs value={tab} onChange={setTab} />
      </div>

      {/* 精彩直播 tab 内的标签二级筛选 chips */}
      {tab === "wonderful" && tags.length > 0 && (
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: 16 }}>
          <button
            className={wondTag === "" ? "btn btn-sm btn-primary" : "btn btn-sm"}
            onClick={() => setWondTag("")}
          >
            全部
          </button>
          {tags.map((t) => (
            <button
              key={t.id}
              className={wondTag === t.id ? "btn btn-sm btn-primary" : "btn btn-sm"}
              onClick={() => setWondTag(t.id)}
            >
              {t.name}
            </button>
          ))}
        </div>
      )}

      {plazaDegraded && (
        <p className="muted small" style={{ marginTop: -8, marginBottom: 12 }}>
          广场服务升级中，已切换本地排序
        </p>
      )}

      {loading && data.length === 0 ? (
        <div className="grid grid-3" aria-hidden>
          {[0, 1, 2].map((i) => (
            <div className="card" key={i}>
              <span className="skeleton skeleton-card" style={{ height: 140 }} />
              <span className="skeleton skeleton-line" style={{ width: "60%", marginTop: 14 }} />
              <span className="skeleton skeleton-line" style={{ width: "35%", marginTop: 8 }} />
            </div>
          ))}
        </div>
      ) : data.length === 0 ? (
        <div className="empty" style={{ padding: "80px 0" }}>
          <div style={{ fontSize: 44, marginBottom: 12 }}>📺</div>
          <p style={{ margin: "0 0 18px" }}>
            {query
              ? "没有匹配的直播间"
              : currentTab.label === "全部"
                ? "暂时没有正在进行的直播"
                : wondTag && currentTab.label === "精彩直播"
                  ? "该标签下暂无内容"
                  : `暂无「${currentTab.label}」内容`}
          </p>
          {!query && currentTab.label === "全部" ? (
            <Link className="btn btn-primary" to="/">
              去开一场直播
            </Link>
          ) : null}
        </div>
      ) : (
        <div className="grid grid-3">
          {data.map((r) => (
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
                    <span className="badge badge-warn">精彩直播</span>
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
              <p className="muted small" style={{ margin: 0 }}>
                {r.category || "未分类"}
              </p>
            </Link>
          ))}
        </div>
      )}

      {tab === "wonderful" && wondRooms.length > 0 && (
        <div style={{ textAlign: "center", padding: "16px 0" }}>
          {wondLoadingMore ? (
            <span className="muted small">加载中…</span>
          ) : wondHasMore ? (
            <button className="btn btn-sm" onClick={() => void loadMoreWonderful()}>
              加载更多
            </button>
          ) : (
            <span className="muted small">没有更多了</span>
          )}
        </div>
      )}
    </div>
  );
}
