import { useCallback, useEffect, useRef, useState } from "react";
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

/** 影视页标签行里的一项：count 是这个标签下有几个视频 */
interface TagRow {
  id: string;
  name: string;
  count: number;
}

export default function Vod() {
  const { user, loading } = useAuth();
  const [params, setSearchParams] = useSearchParams();
  const [cards, setCards] = useState<VodCard[] | null>(null);
  const [tags, setTags] = useState<TagRow[]>([]);
  // 当前选中的标签："" = 还没选（标签行加载完后默认选第一个；没有标签时不带 tag 拉全部）
  const [activeTag, setActiveTag] = useState("");
  const [tagsLoaded, setTagsLoaded] = useState(false);
  const [loadErr, setLoadErr] = useState("");
  const [playing, setPlaying] = useState<VodCard | null>(null);
  const [playUrl, setPlayUrl] = useState("");
  const [playErr, setPlayErr] = useState("");
  const [showVip, setShowVip] = useState(false);
  const hlsRef = useRef<Hls | null>(null);

  const loadCards = useCallback(
    (tagId: string) => {
      const qs = tagId ? `?tag=${encodeURIComponent(tagId)}` : "";
      return get<VodCard[]>(`/vod/list${qs}`);
    },
    [],
  );

  // 标签行拉一次（只列下面还有视频的标签）；加载完默认选第一个
  useEffect(() => {
    if (!user) return;
    get<TagRow[]>("/vod/tags")
      .then((rows) => {
        const list = Array.isArray(rows) ? rows : [];
        setTags(list);
        setActiveTag(list[0]?.id ?? "");
        setTagsLoaded(true);
      })
      .catch(() => {
        // 影视库没开放等：不带标签再试一次，接口会给出明确的原因
        setTagsLoaded(true);
      });
  }, [user]);

  useEffect(() => {
    if (!user || !tagsLoaded) return;
    loadCards(activeTag)
      .then((r) => {
        setCards(r);
        setLoadErr("");
      })
      .catch((e: unknown) => setLoadErr(e instanceof Error ? e.message : "加载失败"));
  }, [user, activeTag, tagsLoaded, loadCards]);

  // 支持 ?play=<id> 直达播放（后台「视频库」的预览入口）：不用等列表，直接按 id 取播放地址
  useEffect(() => {
    const pid = params.get("play");
    if (!pid || !user || playing) return;
    void openCard({ id: pid, name: "视频预览", cover: null, category: "", sort: 0 });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [params, user]);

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
    // 回到列表：沿用已经拉到的内容，不重新请求；预览入口带来的 ?play= 一并去掉，否则又会自动打开
    if (params.get("play")) setSearchParams({}, { replace: true });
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
      ) : loadErr && !(cards ?? []).length ? (
        // 整个列表都拉不到（比如影视库没对用户开放）：只显示原因，不带「会员专享」「下载 App」那些引导
        <div className="status-page">
          <span className="status-icon">🎬</span>
          <h2>影视</h2>
          <p className="muted">{loadErr}</p>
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
          {/* 标签行：只有细分标签，没有「全部」，默认选中第一个（没打标签的视频在「未分类」里） */}
          {tags.length > 0 && (
            <div className="chips" role="tablist" aria-label="影视标签" style={{ marginBottom: 16 }}>
              {tags.map((t) => (
                <button
                  type="button"
                  key={t.id}
                  role="tab"
                  aria-selected={t.id === activeTag}
                  className={`chip${t.id === activeTag ? " active" : ""}`}
                  onClick={() => setActiveTag(t.id)}
                >
                  {t.name}
                  <span className="chip-count">{t.count}</span>
                </button>
              ))}
            </div>
          )}
          {loadErr ? <div className="empty">{loadErr}</div> : null}
          {!loadErr && cards && cards.length === 0 ? (
            <div className="empty">{activeTag ? "该标签下暂无内容" : "暂无影视内容，敬请期待"}</div>
          ) : null}
          <div className="grid" style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(180px, 1fr))", gap: 14 }}>
            {(cards ?? []).map((c) => (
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
