import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { Link } from "react-router-dom";
import { useAuth } from "../context/AuthContext";
import { API_BASE, del, get, post as apiPost, postForm } from "../lib/api";

interface MomentAuthor {
  id: string;
  name: string;
  avatarUrl?: string;
}

interface MomentPost {
  id: string;
  title: string;
  content: string;
  images: string[];
  status: "pending" | "approved" | "rejected" | string;
  rejectReason?: string;
  createdAt: number;
  author: MomentAuthor;
  likeCount: number;
  commentCount: number;
  liked: boolean;
}

interface MomentComment {
  id: string;
  postId: string;
  content: string;
  status: string;
  pending?: boolean;
  rejectReason?: string;
  createdAt: number;
  author: MomentAuthor;
}

interface PostPage {
  items: MomentPost[];
  page: number;
  hasMore: boolean;
  total?: number;
}

const MAX_IMAGES = 9;
const MAX_TITLE_LEN = 100;

function imgSrc(url: string): string {
  return /^https?:\/\//i.test(url) ? url : `${API_BASE}${url}`;
}

function fmtTime(ts: number): string {
  if (!ts) return "";
  const d = new Date(ts);
  const now = Date.now();
  const diff = Math.max(0, now - ts);
  if (diff < 60_000) return "刚刚";
  if (diff < 3600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86400_000) return `${Math.floor(diff / 3600_000)} 小时前`;
  return d.toLocaleString("zh-CN", { hour12: false, month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
}

/** 老帖子没有标题时用正文首行兜底，论坛列表里每一条都有可扫读的标题 */
function titleOfPost(p: MomentPost): string {
  const t = String(p.title ?? "").trim();
  if (t) return t;
  const first = String(p.content ?? "")
    .split(/\r?\n/)
    .map((s) => s.trim())
    .find(Boolean);
  if (first) return first.length > 50 ? `${first.slice(0, 50)}…` : first;
  return p.images.length > 0 ? "图片动态" : "无标题";
}

function excerptOfPost(p: MomentPost): string {
  const text = String(p.content ?? "").trim();
  if (!text) return "";
  const collapsed = text.replace(/\s+/g, " ");
  return collapsed.length > 150 ? `${collapsed.slice(0, 150)}…` : collapsed;
}

function statusBadge(p: MomentPost) {
  if (p.status === "approved") return null;
  if (p.status === "rejected") {
    return (
      <span className="badge badge-danger" title={p.rejectReason || "未通过"}>
        未通过{p.rejectReason ? `：${p.rejectReason}` : ""}
      </span>
    );
  }
  return <span className="badge badge-warn">待展示</span>;
}

function CommentBox({
  post,
  onCountChange,
}: {
  post: MomentPost;
  onCountChange: (delta: number) => void;
}) {
  const { user } = useAuth();
  const [comments, setComments] = useState<MomentComment[]>([]);
  const [text, setText] = useState("");
  const [loading, setLoading] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const load = useCallback(() => {
    setLoading(true);
    get<{ items: MomentComment[] }>(`/moments/posts/${post.id}/comments`)
      .then((r) => setComments(Array.isArray(r.items) ? r.items : []))
      .catch((e) => setError((e as Error).message))
      .finally(() => setLoading(false));
  }, [post.id]);

  useEffect(() => {
    void load();
  }, [load]);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!text.trim() || sending) return;
    setSending(true);
    setError("");
    setNotice("");
    try {
      await apiPost(`/moments/posts/${post.id}/comments`, { content: text.trim() });
      setText("");
      void load();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSending(false);
    }
  };

  const remove = async (id: string) => {
    if (!confirm("删除这条评论？")) return;
    try {
      await del(`/moments/comments/${id}`);
      setComments((list) => list.filter((c) => c.id !== id));
      onCountChange(-1);
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const report = async (c: MomentComment) => {
    const reason = window.prompt("举报这条评论的原因");
    if (!reason?.trim()) return;
    try {
      await apiPost(`/moments/comments/${c.id}/report`, { reason: reason.trim() });
      setNotice("已提交举报");
    } catch (err) {
      setError((err as Error).message);
    }
  };

  return (
    <div style={{ borderTop: "1px solid var(--border)", paddingTop: 10, marginTop: 12 }}>
      {loading && comments.length === 0 && <div className="muted small">评论加载中…</div>}
      {comments.map((c) => (
        <div key={c.id} className="flex" style={{ alignItems: "flex-start", gap: 8, padding: "5px 0" }}>
          <span className="avatar" style={{ width: 26, height: 26, fontSize: 12, flex: "none" }}>
            {c.author.avatarUrl ? <img src={c.author.avatarUrl} alt="" /> : c.author.name?.[0] ?? "U"}
          </span>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div className="small">
              <b>{c.author.name}</b>{" "}
              <span className="muted" style={{ fontSize: 11 }}>{fmtTime(c.createdAt)}</span>
              {c.status === "pending" && <span className="badge badge-warn" style={{ marginLeft: 6 }}>待展示</span>}
              {c.status === "rejected" && <span className="badge badge-danger" style={{ marginLeft: 6 }}>未通过</span>}
            </div>
            <div className="small" style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{c.content}</div>
          </div>
          {c.author.id === user?.id ? (
            <button className="btn btn-sm btn-ghost" onClick={() => void remove(c.id)}>删除</button>
          ) : (
            <button className="btn btn-sm btn-ghost" onClick={() => void report(c)}>举报</button>
          )}
        </div>
      ))}
      {comments.length === 0 && !loading && <div className="muted small">还没有评论</div>}
      {error && <div className="alert alert-error" style={{ marginTop: 6 }}>{error}</div>}
      {notice && <div className="alert alert-success" style={{ marginTop: 6 }}>{notice}</div>}
      {post.status === "approved" && (
        <form className="flex" style={{ gap: 6, marginTop: 8 }} onSubmit={submit}>
          <input
            className="input"
            value={text}
            maxLength={300}
            placeholder="写下你的评论…"
            onChange={(e) => setText(e.target.value)}
          />
          <button className="btn btn-sm btn-primary" disabled={sending || !text.trim()}>
            {sending ? "提交中…" : "评论"}
          </button>
        </form>
      )}
    </div>
  );
}

/** 论坛式列表行：标题 + 摘要 + 元信息；点标题展开完整内容和评论 */
function MomentRow({
  post,
  isMine,
  expanded,
  onToggle,
  onChanged,
  onDeleted,
}: {
  post: MomentPost;
  isMine: boolean;
  expanded: boolean;
  onToggle: () => void;
  onChanged: (p: MomentPost) => void;
  onDeleted: (id: string) => void;
}) {
  const [commentCount, setCommentCount] = useState(post.commentCount);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => setCommentCount(post.commentCount), [post.commentCount]);

  const title = titleOfPost(post);
  const excerpt = excerptOfPost(post);

  const toggleLike = async () => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const r = await apiPost<{ liked: boolean; likes: number }>(`/moments/posts/${post.id}/like`);
      onChanged({ ...post, liked: r.liked, likeCount: r.likes });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    if (!confirm("删除这条动态？")) return;
    try {
      await del(`/moments/posts/${post.id}`);
      onDeleted(post.id);
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const report = async () => {
    const reason = window.prompt("举报这条动态的原因");
    if (!reason?.trim()) return;
    try {
      await apiPost(`/moments/posts/${post.id}/report`, { reason: reason.trim() });
      setError("");
      alert("已提交举报");
    } catch (e) {
      setError((e as Error).message);
    }
  };

  return (
    <div
      style={{ padding: "14px 16px", borderBottom: "1px solid var(--border)" }}
      data-testid={`moment-post-${post.id}`}
    >
      <div
        role="button"
        tabIndex={0}
        onClick={onToggle}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            onToggle();
          }
        }}
        style={{ cursor: "pointer", outline: "none" }}
      >
        <div className="flex wrap" style={{ gap: 8, alignItems: "center" }}>
          <span style={{ fontSize: 16, fontWeight: 700, overflowWrap: "anywhere" }}>{title}</span>
          {statusBadge(post)}
        </div>
        {excerpt && !expanded && (
          <div
            className="small muted"
            style={{ marginTop: 6, overflowWrap: "anywhere", lineHeight: 1.55 }}
          >
            {excerpt}
          </div>
        )}
        {!expanded && post.images.length > 0 && (
          <div className="flex" style={{ gap: 6, marginTop: 8, alignItems: "center" }}>
            {post.images.slice(0, 3).map((url) => (
              <img
                key={url}
                src={imgSrc(url)}
                alt=""
                loading="lazy"
                style={{ width: 52, height: 52, objectFit: "cover", borderRadius: 5, background: "#0001", display: "block" }}
              />
            ))}
            {post.images.length > 3 && <span className="muted small">+{post.images.length - 3}</span>}
          </div>
        )}
      </div>

      <div className="flex wrap" style={{ gap: 10, marginTop: 8, alignItems: "center" }}>
        <span className="small muted">
          {post.author.name} · {fmtTime(post.createdAt)}
        </span>
        {post.status === "approved" && (
          <>
            <button
              type="button"
              className="btn btn-sm btn-ghost"
              disabled={busy}
              onClick={() => void toggleLike()}
            >
              {post.liked ? "已赞" : "赞"}
              {post.likeCount > 0 ? ` ${post.likeCount}` : ""}
            </button>
            <button type="button" className="btn btn-sm btn-ghost" onClick={onToggle}>
              评论{commentCount > 0 ? ` ${commentCount}` : ""}
            </button>
          </>
        )}
        <span style={{ marginLeft: "auto" }} className="flex">
          {isMine && (
            <button type="button" className="btn btn-sm btn-ghost" onClick={() => void remove()}>
              删除
            </button>
          )}
          {!isMine && post.status === "approved" && (
            <button type="button" className="btn btn-sm btn-ghost" onClick={() => void report()}>
              举报
            </button>
          )}
        </span>
      </div>

      {error && <div className="alert alert-error" style={{ marginTop: 8 }}>{error}</div>}

      {expanded && (
        <div style={{ marginTop: 12 }}>
          {post.content && (
            <div style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere", lineHeight: 1.7 }}>
              {post.content}
            </div>
          )}
          {post.images.length > 0 && (
            <div
              style={{
                display: "grid",
                gridTemplateColumns: post.images.length === 1 ? "minmax(0, 360px)" : "repeat(3, minmax(0, 1fr))",
                gap: 6,
                marginTop: 10,
              }}
            >
              {post.images.map((url) => (
                <a key={url} href={url} target="_blank" rel="noopener noreferrer">
                  <img
                    src={imgSrc(url)}
                    alt=""
                    loading="lazy"
                    style={{
                      width: "100%",
                      aspectRatio: post.images.length === 1 ? undefined : "1 / 1",
                      maxHeight: post.images.length === 1 ? 420 : undefined,
                      objectFit: post.images.length === 1 ? "contain" : "cover",
                      borderRadius: 6,
                      background: "#0001",
                      display: "block",
                    }}
                  />
                </a>
              ))}
            </div>
          )}
          {post.status === "approved" && (
            <CommentBox
              post={post}
              onCountChange={(d) => setCommentCount((c) => Math.max(0, c + d))}
            />
          )}
        </div>
      )}
    </div>
  );
}

export default function Moments() {
  const { user } = useAuth();
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [tab, setTab] = useState<"feed" | "mine">("feed");
  const [feed, setFeed] = useState<MomentPost[]>([]);
  const [feedPage, setFeedPage] = useState(1);
  const [feedMore, setFeedMore] = useState(false);
  const [mine, setMine] = useState<MomentPost[]>([]);
  const [minePage, setMinePage] = useState(1);
  const [mineMore, setMineMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [expandedId, setExpandedId] = useState("");

  const [title, setTitle] = useState("");
  const [content, setContent] = useState("");
  const [images, setImages] = useState<string[]>([]);
  const [uploading, setUploading] = useState(false);
  const [posting, setPosting] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    get<{ momentsEnabled?: boolean }>("/system/features")
      .then((f) => setEnabled(f?.momentsEnabled !== false))
      .catch(() => setEnabled(true));
  }, []);

  const loadFeed = useCallback(async (page: number, append: boolean) => {
    setLoading(true);
    setError("");
    try {
      const r = await get<PostPage>(`/moments/feed?page=${page}&pageSize=20`);
      const items = Array.isArray(r.items) ? r.items : [];
      setFeed((prev) => (append ? [...prev, ...items] : items));
      setFeedPage(r.page || page);
      setFeedMore(!!r.hasMore);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }, []);

  const loadMine = useCallback(async (page: number, append: boolean) => {
    setLoading(true);
    setError("");
    try {
      const r = await get<PostPage>(`/moments/mine?page=${page}&pageSize=20`);
      const items = Array.isArray(r.items) ? r.items : [];
      setMine((prev) => (append ? [...prev, ...items] : items));
      setMinePage(r.page || page);
      setMineMore(!!r.hasMore);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!user || enabled !== true) return;
    if (tab === "feed") void loadFeed(1, false);
    else void loadMine(1, false);
  }, [tab, user, enabled, loadFeed, loadMine]);

  const uploadImages = async (files: File[]) => {
    if (files.length === 0) return;
    const remain = MAX_IMAGES - images.length;
    if (remain <= 0) {
      setError(`最多上传 ${MAX_IMAGES} 张图片`);
      return;
    }
    if (files.length > remain) setError(`最多上传 ${MAX_IMAGES} 张图片，已只取前 ${remain} 张`);
    setUploading(true);
    setError("");
    const added: string[] = [];
    try {
      for (const f of files.slice(0, remain)) {
        if (f.size > 8 * 1024 * 1024) {
          setError(`${f.name} 超过 8MB，已跳过`);
          continue;
        }
        const form = new FormData();
        form.append("file", f);
        const r = await postForm<{ url: string }>("/moments/images", form);
        if (r?.url) added.push(r.url);
      }
    } catch (e) {
      setError((e as Error).message);
    } finally {
      if (added.length > 0) setImages((prev) => [...prev, ...added].slice(0, MAX_IMAGES));
      setUploading(false);
      if (fileRef.current) fileRef.current.value = "";
    }
  };

  const publish = async () => {
    if (posting) return;
    if (!title.trim()) {
      setError("请填写标题");
      return;
    }
    if (!content.trim() && images.length === 0) {
      setError("写点正文或上传图片再发布吧");
      return;
    }
    setPosting(true);
    setError("");
    setNotice("");
    try {
      await apiPost("/moments/posts", {
        title: title.trim(),
        content: content.trim(),
        images,
      });
      setTitle("");
      setContent("");
      setImages([]);
      setNotice("已提交");
      setTab("mine");
      void loadMine(1, false);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setPosting(false);
    }
  };

  if (enabled === null) {
    return (
      <div className="container">
        <div className="empty">加载中…</div>
      </div>
    );
  }

  if (enabled === false) {
    return (
      <div className="status-page">
        <h2>瓜友圈暂未开放</h2>
        <p className="muted">该功能暂未开放，请稍后再来看看</p>
        <Link className="btn btn-primary" to="/">
          返回首页
        </Link>
      </div>
    );
  }

  if (!user) {
    return (
      <div className="status-page">
        <h2>登录后逛瓜友圈</h2>
        <p className="muted">发布文字和图片动态，与大家分享交流</p>
        <Link className="btn btn-primary" to="/login?redirect=%2Fmoments">
          去登录
        </Link>
      </div>
    );
  }

  const list = tab === "feed" ? feed : mine;
  const loadMore = () => {
    if (tab === "feed") void loadFeed(feedPage + 1, true);
    else void loadMine(minePage + 1, true);
  };
  const hasMore = tab === "feed" ? feedMore : mineMore;

  return (
    <div className="container" style={{ maxWidth: 860 }}>
      <div className="flex between wrap" style={{ margin: "12px 0 14px", gap: 10 }}>
        <h2 style={{ margin: 0 }}>瓜友圈</h2>
        <div className="flex" style={{ gap: 6 }}>
          <button
            className={`btn btn-sm ${tab === "feed" ? "btn-primary" : ""}`}
            onClick={() => {
              setTab("feed");
              setExpandedId("");
            }}
          >
            全部
          </button>
          <button
            className={`btn btn-sm ${tab === "mine" ? "btn-primary" : ""}`}
            onClick={() => {
              setTab("mine");
              setExpandedId("");
            }}
          >
            我的动态
          </button>
          <button
            className="btn btn-sm"
            onClick={() => (tab === "feed" ? void loadFeed(1, false) : void loadMine(1, false))}
          >
            刷新
          </button>
        </div>
      </div>

      {error && <div className="alert alert-error">{error}</div>}
      {notice && <div className="alert alert-success">{notice}</div>}

      <div className="card" style={{ marginBottom: 14, padding: 14 }}>
        <div style={{ display: "grid", gap: 8 }}>
          <input
            className="input"
            maxLength={MAX_TITLE_LEN}
            placeholder="标题"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            data-testid="moment-title"
          />
          <textarea
            className="input"
            rows={3}
            maxLength={2000}
            placeholder="正文内容…"
            value={content}
            onChange={(e) => setContent(e.target.value)}
            data-testid="moment-content"
          />
          {images.length > 0 && (
            <div style={{ display: "grid", gridTemplateColumns: "repeat(6, minmax(0, 1fr))", gap: 6 }}>
              {images.map((url) => (
                <div key={url} style={{ position: "relative" }}>
                  <img
                    src={imgSrc(url)}
                    alt=""
                    style={{ width: "100%", aspectRatio: "1 / 1", objectFit: "cover", borderRadius: 5, display: "block" }}
                  />
                  <button
                    type="button"
                    className="btn btn-sm"
                    style={{ position: "absolute", top: 2, right: 2, padding: "1px 5px", fontSize: 11 }}
                    onClick={() => setImages((list) => list.filter((x) => x !== url))}
                    aria-label="移除图片"
                  >
                    ✕
                  </button>
                </div>
              ))}
            </div>
          )}
          <div className="flex between wrap" style={{ gap: 8 }}>
            <div className="flex" style={{ gap: 6 }}>
              <input
                ref={fileRef}
                type="file"
                accept="image/png,image/jpeg,image/webp,image/gif"
                multiple
                style={{ display: "none" }}
                onChange={(e) => void uploadImages(Array.from(e.target.files ?? []))}
              />
              <button
                type="button"
                className="btn btn-sm"
                disabled={uploading || images.length >= MAX_IMAGES}
                onClick={() => fileRef.current?.click()}
                data-testid="moment-add-images"
              >
                {uploading ? "上传中…" : images.length > 0 ? `添加图片（${images.length}/${MAX_IMAGES}）` : "添加图片"}
              </button>
            </div>
            <button
              className="btn btn-primary"
              disabled={posting || uploading || !title.trim() || (!content.trim() && images.length === 0)}
              onClick={() => void publish()}
              data-testid="moment-publish"
            >
              {posting ? "发布中…" : "发布"}
            </button>
          </div>
        </div>
      </div>

      <div className="card" style={{ padding: 0, overflow: "hidden" }} data-testid="moment-list">
        {loading && list.length === 0 ? (
          <div className="empty" style={{ padding: "36px 0" }}>加载中…</div>
        ) : list.length === 0 ? (
          <div className="empty" style={{ padding: "36px 0" }}>
            {tab === "feed" ? "还没有动态，来发第一条吧" : "你还没有发过动态"}
          </div>
        ) : (
          list.map((p) => (
            <MomentRow
              key={p.id}
              post={p}
              isMine={p.author.id === user.id}
              expanded={expandedId === p.id}
              onToggle={() => setExpandedId((cur) => (cur === p.id ? "" : p.id))}
              onChanged={(next) => {
                const apply = (arr: MomentPost[]) => arr.map((x) => (x.id === next.id ? next : x));
                setFeed(apply);
                setMine(apply);
              }}
              onDeleted={(id) => {
                setFeed((arr) => arr.filter((x) => x.id !== id));
                setMine((arr) => arr.filter((x) => x.id !== id));
                setExpandedId((cur) => (cur === id ? "" : cur));
              }}
            />
          ))
        )}
      </div>

      {hasMore && (
        <div style={{ textAlign: "center", margin: "14px 0" }}>
          <button className="btn" disabled={loading} onClick={loadMore}>
            {loading ? "加载中…" : "加载更多"}
          </button>
        </div>
      )}
    </div>
  );
}
