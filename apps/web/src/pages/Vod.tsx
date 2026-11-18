import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import type Hls from "hls.js";
import VipDialog from "../components/VipDialog";
import { useAuth } from "../context/AuthContext";
import { get } from "../lib/api";

/** 影视卡片（后端契约：绝不返回 url 字段，地址只在 /vod/:id/play 按需下发） */
interface VodCard {
  id: string;
  name: string;
  cover: string | null;
  category: string;
  sort: number;
  playCount?: number;
}

const ALL = "全部";

/** 标签（/tags/list 投影：id + name） */
interface TagRow {
  id: string;
  name: string;
}

export default function Vod() {
  const { user, loading } = useAuth();
  const [params] = useSearchParams();
  const [cards, setCards] = useState<VodCard[] | null>(null);
  const [tags, setTags] = useState<TagRow[]>([]);
  const [activeTag, setActiveTag] = useState(""); // ""=全部；否则为标签 id
  const [loadErr, setLoadErr] = useState("");
  const [cat, setCat] = useState(ALL);
  const [playing, setPlaying] = useState<VodCard | null>(null);
  const [playUrl, setPlayUrl] = useState("");
  const [playErr, setPlayErr] = useState("");
  const [showVip, setShowVip] = useState(false);
  const [backToList, setBackToList] = useState<VodCard[] | null>(null);
  const hlsRef = useRef<Hls | null>(null);

  const loadCards = useCallback(
    (tagId: string) => {
      const qs = tagId ? `?tag=${encodeURIComponent(tagId)}` : "";
      return get<VodCard[]>(`/vod/list${qs}`);
    },
    [],
  );

  // 标签列表拉一次；内容列表跟随标签筛选重拉
  useEffect(() => {
    if (!user) return;
    get<TagRow[]>("/tags/list")
      .then(setTags)
      .catch(() => undefined);
  }, [user]);

  useEffect(() => {
    if (!user) return;
    loadCards(activeTag)
      .then((r) => {
        setCards(r);
        // 仅在「全部」视图记录返回列表（页内返回播放时还原）
        if (!activeTag) setBackToList(r);
        setLoadErr("");
      })
      .catch((e: unknown) => setLoadErr(e instanceof Error ? e.message : "加载失败"));
  }, [user, activeTag, loadCards]);

  // 支持 ?play=<id> 直达播放（广场「热门影视」卡片跳转入口；标签筛选视图不触发）
  useEffect(() => {
    const pid = params.get("play");
    if (!pid || !cards || activeTag) return;
    const target = cards.find((c) => c.id === pid);
    if (target) void openCard(target);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cards, params]);

  const categories = useMemo(() => {
    const set = new Set((cards ?? []).map((c) => c.category));
    return [ALL, ...set];
  }, [cards]);

  const filtered = useMemo(
    () => (cat === ALL ? cards ?? [] : (cards ?? []).filter((c) => c.category === cat)),
    [cards, cat],
  );

  const destroyHls = useCallback(() => {
    hlsRef.current?.destroy();
    hlsRef.current = null;
  }, []);

  // 播放：m3u8 走 hls.js；mp4/其他直连 <video src>
  useEffect(() => {
    if (!playing || !playUrl) return;
    const video = document.getElementById("vod-video") as HTMLVideoElement | null;
    if (!video) return;
    const isHls = /\.m3u8(\?|$)/i.test(playUrl);
    if (isHls && !video.canPlayType("application/vnd.apple.mpegurl")) {
      let disposed = false;
      import("hls.js")
        .then(({ default: HlsCtor }) => {
          if (disposed) return;
          const hls = new HlsCtor();
          hlsRef.current = hls;
          hls.loadSource(playUrl);
          hls.attachMedia(video);
          hls.on(HlsCtor.Events.MANIFEST_PARSED, () => void video.play().catch(() => undefined));
        })
        .catch(() => setPlayErr("播放器加载失败，请重试"));
      return () => {
        disposed = true;
        destroyHls();
      };
    }
    video.src = playUrl;
    void video.play().catch(() => undefined);
    return () => {
      video.removeAttribute("src");
      video.load();
    };
  }, [playing, playUrl, destroyHls]);

  useEffect(() => () => destroyHls(), [destroyHls]);

  const openCard = async (c: VodCard) => {
    setPlayErr("");
    setPlaying(c);
    try {
      const r = await get<{ playUrl: string }>(`/vod/${c.id}/play`);
      setPlayUrl(r.playUrl);
    } catch (e) {
      // 403：非会员 → 弹开通引导；其余报错
      setPlaying(null);
      const msg = e instanceof Error ? e.message : "";
      if (msg.includes("会员")) {
        setShowVip(true);
      } else {
        setPlayErr(msg || "获取播放地址失败");
      }
    }
  };

  const closePlayer = () => {
    destroyHls();
    setPlaying(null);
    setPlayUrl("");
    // 返回列表：使用已拉取的数据，不重新请求也不清空筛选（标签筛选视图不还原快照）
    if (backToList && !activeTag) setCards(backToList);
  };

  if (loading) return <div className="empty container">加载中…</div>;

  if (!user) {
    return (
      <div className="status-page container">
        <span className="status-icon">🎬</span>
        <h2>登录后观看影视</h2>
        <p className="muted">影视点播为会员专享内容，登录后即可浏览频道</p>
        <Link className="btn btn-primary" to="/login?redirect=%2Fvod">
          去登录
        </Link>
      </div>
    );
  }

  return (
    <div className="container" style={{ paddingTop: 16 }}>
      {playing ? (
        <div>
          <div style={{ display: "flex", alignItems: "center", gap: 12, marginBottom: 12 }}>
            <button className="btn btn-sm" onClick={closePlayer}>
              ← 返回
            </button>
            <strong style={{ fontSize: 16 }}>{playing.name}</strong>
            <span className="muted">{playing.category}</span>
          </div>
          <div
            style={{
              background: "#000",
              borderRadius: 12,
              overflow: "hidden",
              aspectRatio: "16 / 9",
              maxHeight: "72vh",
            }}
          >
            <video
              id="vod-video"
              controls
              playsInline
              autoPlay
              style={{ width: "100%", height: "100%", display: "block" }}
            />
          </div>
          {playErr ? <p className="muted" style={{ marginTop: 10 }}>{playErr}</p> : null}
        </div>
      ) : (
        <>
          <div style={{ display: "flex", alignItems: "baseline", gap: 10, marginBottom: 14 }}>
            <h2 style={{ margin: 0 }}>影视</h2>
            <span className="muted small">
              手机上看片更爽？
              <Link to="/app" style={{ color: "var(--text)", marginLeft: 4 }}>
                下载 App
              </Link>
            </span>
            <span className="muted">会员专享 · 点击卡片即可观看</span>
          </div>
          {/* 标签筛选 chips（全部 + 各标签；点标签过滤该标签下的点播内容） */}
          {tags.length > 0 && (
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: 10 }}>
              <button
                className={activeTag === "" ? "btn btn-sm btn-primary" : "btn btn-sm"}
                onClick={() => setActiveTag("")}
              >
                全部
              </button>
              {tags.map((t) => (
                <button
                  key={t.id}
                  className={activeTag === t.id ? "btn btn-sm btn-primary" : "btn btn-sm"}
                  onClick={() => setActiveTag(t.id)}
                >
                  {t.name}
                </button>
              ))}
            </div>
          )}
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: 16 }}>
            {categories.map((c) => (
              <button
                key={c}
                className={c === cat ? "btn btn-sm btn-primary" : "btn btn-sm"}
                onClick={() => setCat(c)}
              >
                {c}
              </button>
            ))}
          </div>
          {loadErr ? <div className="empty">{loadErr}</div> : null}
          {!loadErr && cards && cards.length === 0 ? (
            <div className="empty">{activeTag ? "该标签下暂无内容" : "暂无影视内容，敬请期待"}</div>
          ) : null}
          <div className="grid" style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(180px, 1fr))", gap: 14 }}>
            {filtered.map((c) => (
              <button
                key={c.id}
                onClick={() => void openCard(c)}
                style={{
                  padding: 0,
                  border: "1px solid var(--border)",
                  borderRadius: 10,
                  overflow: "hidden",
                  background: "var(--glass-thin)",
                  color: "var(--text)",
                  cursor: "pointer",
                  textAlign: "left",
                }}
              >
                <div
                  style={{
                    position: "relative",
                    aspectRatio: "16 / 9",
                    background: "#111827",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  {c.cover ? (
                    <img
                      src={c.cover}
                      alt={c.name}
                      style={{ width: "100%", height: "100%", objectFit: "cover" }}
                      loading="lazy"
                    />
                  ) : (
                    <span style={{ fontSize: 34 }}>🎞️</span>
                  )}
                  <span
                    style={{
                      position: "absolute",
                      top: 8,
                      right: 8,
                      background: "rgba(0,0,0,.65)",
                      color: "#fbbf24",
                      fontSize: 12,
                      padding: "2px 8px",
                      borderRadius: 999,
                    }}
                  >
                    👑 会员专享
                  </span>
                </div>
                <div style={{ padding: "8px 10px" }}>
                  <div
                    style={{
                      fontWeight: 600,
                      fontSize: 14,
                      color: "var(--text)",
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                    }}
                    title={c.name}
                  >
                    {c.name}
                  </div>
                  <div style={{ fontSize: 12, marginTop: 2, color: "var(--text-dim)" }}>{c.category}</div>
                </div>
              </button>
            ))}
          </div>
        </>
      )}

      {showVip ? (
        <VipDialog
          onClose={() => setShowVip(false)}
          onPurchased={() => {
            // 开通成功后弹层自关；下次点卡片即可播放
            setShowVip(false);
          }}
        />
      ) : null}
    </div>
  );
}
