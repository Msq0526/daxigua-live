import { useCallback, useEffect, useState } from "react";
import { get, post } from "../../lib/api";

interface AdminAuthor {
  id: string;
  name: string;
  username?: string;
  avatarUrl?: string;
}

interface AdminPost {
  id: string;
  title: string;
  content: string;
  images: string[];
  status: string;
  rejectReason?: string;
  createdAt: number;
  reviewsAt?: number | null;
  reviewedBy?: string | null;
  author: AdminAuthor;
  likeCount: number;
  commentCount: number;
}

interface AdminComment {
  id: string;
  postId: string;
  content: string;
  status: string;
  rejectReason?: string;
  createdAt: number;
  author: AdminAuthor;
  postContent?: string;
}

interface AdminReport {
  id: string;
  reason: string;
  status: string;
  createdAt: number;
  reporter: AdminAuthor;
  postId: string;
  commentId: string;
  targetKind: string;
  targetContent: string;
  targetImages: string[];
  targetAuthor: string;
  targetStatus: string;
  postContent: string;
}

interface Paged<T> {
  items: T[];
  page: number;
  total: number;
  hasMore: boolean;
}

const fmt = (ts: number) => (ts ? new Date(ts).toLocaleString("zh-CN", { hour12: false }) : "—");
const messageOf = (e: unknown) => (e instanceof Error ? e.message : "操作失败");

const STATUS_LABELS: Record<string, string> = {
  pending: "待审核",
  approved: "已通过",
  rejected: "已拒绝",
  resolved: "已处理",
  dismissed: "已驳回",
};

export default function AdminMoments() {
  const [tab, setTab] = useState<"posts" | "comments" | "reports">("posts");
  const [status, setStatus] = useState("pending");
  const [page, setPage] = useState(1);
  const [posts, setPosts] = useState<Paged<AdminPost>>({ items: [], page: 1, total: 0, hasMore: false });
  const [comments, setComments] = useState<Paged<AdminComment>>({
    items: [],
    page: 1,
    total: 0,
    hasMore: false,
  });
  const [reports, setReports] = useState<AdminReport[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busyId, setBusyId] = useState("");

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      if (tab === "posts") {
        const q = new URLSearchParams({ page: String(page), pageSize: "20" });
        if (status !== "all") q.set("status", status);
        setPosts(await get<Paged<AdminPost>>(`/admin/moments/posts?${q.toString()}`));
      } else if (tab === "comments") {
        const q = new URLSearchParams({ page: String(page), pageSize: "20" });
        if (status !== "all") q.set("status", status);
        setComments(await get<Paged<AdminComment>>(`/admin/moments/comments?${q.toString()}`));
      } else {
        const q = status === "all" ? "" : `?status=${encodeURIComponent(status)}`;
        const r = await get<AdminReport[]>(`/admin/moments/reports${q}`);
        setReports(Array.isArray(r) ? r : []);
      }
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setLoading(false);
    }
  }, [tab, status, page]);

  useEffect(() => {
    void load();
  }, [load]);

  const run = async (id: string, fn: () => Promise<unknown>, okMsg: string) => {
    if (busyId) return;
    setBusyId(id);
    setError("");
    setNotice("");
    try {
      await fn();
      setNotice(okMsg);
      await load();
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setBusyId("");
    }
  };

  const reviewPost = (p: AdminPost, action: "approve" | "reject") => {
    let reason = "";
    if (action === "reject") {
      const r = window.prompt("拒绝原因（会展示给发布者）", "内容不符合社区规范");
      if (r === null) return;
      reason = r.trim();
    }
    void run(
      p.id,
      () => post("/admin/moments/post-review", { id: p.id, action, reason }),
      action === "approve" ? "动态已通过审核" : "动态已拒绝",
    );
  };

  const reviewComment = (c: AdminComment, action: "approve" | "reject") => {
    let reason = "";
    if (action === "reject") {
      const r = window.prompt("拒绝原因（会展示给发布者）", "评论不符合社区规范");
      if (r === null) return;
      reason = r.trim();
    }
    void run(
      c.id,
      () => post("/admin/moments/comment-review", { id: c.id, action, reason }),
      action === "approve" ? "评论已通过审核" : "评论已拒绝",
    );
  };

  const deletePost = (p: AdminPost) => {
    if (!confirm("删除这条动态（包含图片、评论、点赞）？")) return;
    void run(p.id, () => post("/admin/moments/post-delete", { id: p.id }), "动态已删除");
  };

  const deleteComment = (c: AdminComment) => {
    if (!confirm("删除这条评论？")) return;
    void run(c.id, () => post("/admin/moments/comment-delete", { id: c.id }), "评论已删除");
  };

  const processReport = (r: AdminReport, action: "resolve" | "dismiss", deleteContent = false) => {
    const label = action === "dismiss" ? "驳回该举报" : deleteContent ? "标记已处理并删除被举报内容" : "仅标记已处理";
    if (!confirm(`确认${label}？`)) return;
    void run(
      r.id,
      () => post("/admin/moments/report-process", { id: r.id, action, deleteContent }),
      "举报已处理",
    );
  };

  const currentTotal = tab === "posts" ? posts.total : tab === "comments" ? comments.total : reports.length;
  const hasMore = tab === "posts" ? posts.hasMore : tab === "comments" ? comments.hasMore : false;

  return (
    <div className="card" style={{ gridColumn: "1 / -1", marginTop: 16 }} data-testid="admin-moments">
      <div className="flex between wrap" style={{ marginBottom: 10 }}>
        <h3 style={{ margin: 0 }}>瓜友圈审核</h3>
        <div className="flex">
          <button
            className={`btn btn-sm ${tab === "posts" ? "btn-primary" : ""}`}
            onClick={() => {
              setTab("posts");
              setStatus("pending");
              setPage(1);
            }}
          >
            动态审核
          </button>
          <button
            className={`btn btn-sm ${tab === "comments" ? "btn-primary" : ""}`}
            onClick={() => {
              setTab("comments");
              setStatus("pending");
              setPage(1);
            }}
          >
            评论审核
          </button>
          <button
            className={`btn btn-sm ${tab === "reports" ? "btn-primary" : ""}`}
            onClick={() => {
              setTab("reports");
              setStatus("pending");
              setPage(1);
            }}
          >
            举报处理
          </button>
        </div>
      </div>
      <div className="flex between wrap" style={{ marginBottom: 10 }}>
        <div className="flex">
          <select
            className="select"
            style={{ width: 150 }}
            value={status}
            onChange={(e) => {
              setStatus(e.target.value);
              setPage(1);
            }}
          >
            {tab === "reports" ? (
              <>
                <option value="pending">待处理</option>
                <option value="resolved">已处理</option>
                <option value="dismissed">已驳回</option>
                <option value="all">全部</option>
              </>
            ) : (
              <>
                <option value="pending">待审核</option>
                <option value="approved">已通过</option>
                <option value="rejected">已拒绝</option>
                <option value="all">全部</option>
              </>
            )}
          </select>
          <button className="btn btn-sm" onClick={() => void load()} disabled={loading}>
            ↻ 刷新
          </button>
        </div>
        <span className="muted small">
          {tab === "reports" ? `共 ${currentTotal} 条举报` : `共 ${currentTotal} 条 · 第 ${page} 页`}
        </span>
      </div>
      {error && <div className="alert alert-error">{error}</div>}
      {notice && <div className="alert alert-success">{notice}</div>}
      {loading && <div className="muted small" style={{ padding: "10px 0" }}>加载中…</div>}

      {!loading && tab === "posts" && (
        <>
          {posts.items.length === 0 && <div className="empty" style={{ padding: "28px 0" }}>没有符合条件的动态</div>}
          {posts.items.map((p) => (
            <div key={p.id} className="card" style={{ marginBottom: 10 }} data-testid={`admin-moment-${p.id}`}>
              <div className="flex between wrap" style={{ gap: 8 }}>
                <div className="small">
                  <b>{p.author.name}</b>
                  {p.author.username && <span className="muted"> @{p.author.username}</span>}
                  <span className="muted"> · {fmt(p.createdAt)}</span>{" "}
                  <span className={`badge ${p.status === "approved" ? "badge-ok" : p.status === "rejected" ? "badge-danger" : "badge-warn"}`}>
                    {STATUS_LABELS[p.status] || p.status}
                  </span>
                  {p.rejectReason && <span className="muted small">（{p.rejectReason}）</span>}
                </div>
                <div className="flex">
                  {p.status !== "approved" && (
                    <button
                      className="btn btn-sm btn-primary"
                      disabled={busyId === p.id}
                      onClick={() => reviewPost(p, "approve")}
                    >
                      通过
                    </button>
                  )}
                  {p.status !== "rejected" && (
                    <button
                      className="btn btn-sm btn-danger"
                      disabled={busyId === p.id}
                      onClick={() => reviewPost(p, "reject")}
                    >
                      拒绝
                    </button>
                  )}
                  <button className="btn btn-sm" disabled={busyId === p.id} onClick={() => deletePost(p)}>
                    删除
                  </button>
                </div>
              </div>
              {p.title && <div style={{ fontWeight: 600, marginTop: 8 }}>{p.title}</div>}
              {p.content && (
                <div className="small" style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere", margin: "4px 0 8px" }}>
                  {p.content}
                </div>
              )}
              {p.images.length > 0 && (
                <div className="flex wrap" style={{ gap: 6, marginTop: 6 }}>
                  {p.images.map((url) => (
                    <a key={url} href={url} target="_blank" rel="noopener noreferrer">
                      <img
                        src={url}
                        alt=""
                        style={{ width: 88, height: 88, objectFit: "cover", borderRadius: 6, display: "block" }}
                      />
                    </a>
                  ))}
                </div>
              )}
              <div className="muted small" style={{ marginTop: 6 }}>
                赞 {p.likeCount} · 评论 {p.commentCount}
              </div>
            </div>
          ))}
          <div className="flex" style={{ gap: 8, marginTop: 8 }}>
            <button className="btn btn-sm" disabled={page <= 1 || loading} onClick={() => setPage((p) => Math.max(1, p - 1))}>
              上一页
            </button>
            <button className="btn btn-sm" disabled={!hasMore || loading} onClick={() => setPage((p) => p + 1)}>
              下一页
            </button>
          </div>
        </>
      )}

      {!loading && tab === "comments" && (
        <>
          {comments.items.length === 0 && <div className="empty" style={{ padding: "28px 0" }}>没有符合条件的评论</div>}
          {comments.items.map((c) => (
            <div key={c.id} className="card" style={{ marginBottom: 10 }}>
              <div className="flex between wrap" style={{ gap: 8 }}>
                <div className="small">
                  <b>{c.author.name}</b>
                  {c.author.username && <span className="muted"> @{c.author.username}</span>}
                  <span className="muted"> · {fmt(c.createdAt)}</span>{" "}
                  <span className={`badge ${c.status === "approved" ? "badge-ok" : c.status === "rejected" ? "badge-danger" : "badge-warn"}`}>
                    {STATUS_LABELS[c.status] || c.status}
                  </span>
                </div>
                <div className="flex">
                  {c.status !== "approved" && (
                    <button
                      className="btn btn-sm btn-primary"
                      disabled={busyId === c.id}
                      onClick={() => reviewComment(c, "approve")}
                    >
                      通过
                    </button>
                  )}
                  {c.status !== "rejected" && (
                    <button
                      className="btn btn-sm btn-danger"
                      disabled={busyId === c.id}
                      onClick={() => reviewComment(c, "reject")}
                    >
                      拒绝
                    </button>
                  )}
                  <button className="btn btn-sm" disabled={busyId === c.id} onClick={() => deleteComment(c)}>
                    删除
                  </button>
                </div>
              </div>
              <div className="small" style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere", margin: "8px 0" }}>
                {c.content}
              </div>
              {c.postContent && <div className="muted small">所属动态：{c.postContent.slice(0, 120)}</div>}
            </div>
          ))}
          <div className="flex" style={{ gap: 8, marginTop: 8 }}>
            <button className="btn btn-sm" disabled={page <= 1 || loading} onClick={() => setPage((p) => Math.max(1, p - 1))}>
              上一页
            </button>
            <button className="btn btn-sm" disabled={!hasMore || loading} onClick={() => setPage((p) => p + 1)}>
              下一页
            </button>
          </div>
        </>
      )}

      {!loading && tab === "reports" && (
        <>
          {reports.length === 0 && <div className="empty" style={{ padding: "28px 0" }}>没有符合条件的举报</div>}
          {reports.map((r) => (
            <div key={r.id} className="card" style={{ marginBottom: 10 }}>
              <div className="flex between wrap" style={{ gap: 8 }}>
                <div className="small">
                  <b>{r.reporter.name}</b>
                  {r.reporter.username && <span className="muted"> @{r.reporter.username}</span>}
                  <span className="muted"> 举报 · {fmt(r.createdAt)}</span>{" "}
                  <span className={`badge ${r.status === "pending" ? "badge-warn" : "badge"}`}>
                    {STATUS_LABELS[r.status] || r.status}
                  </span>
                </div>
                {r.status === "pending" && (
                  <div className="flex">
                    <button
                      className="btn btn-sm btn-danger"
                      disabled={busyId === r.id}
                      onClick={() => processReport(r, "resolve", true)}
                    >
                      处理并删除内容
                    </button>
                    <button
                      className="btn btn-sm btn-primary"
                      disabled={busyId === r.id}
                      onClick={() => processReport(r, "resolve")}
                    >
                      仅标记已处理
                    </button>
                    <button className="btn btn-sm" disabled={busyId === r.id} onClick={() => processReport(r, "dismiss")}>
                      驳回
                    </button>
                  </div>
                )}
              </div>
              <div className="small" style={{ margin: "6px 0" }}>举报原因：{r.reason}</div>
              <div className="small muted">
                被举报{r.targetKind === "comment" ? "评论" : r.targetKind === "post" ? "动态" : "内容"}（{r.targetAuthor || "已删除"}）：
              </div>
              <div className="small" style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere", margin: "4px 0" }}>
                {r.targetContent || "（内容已被删除）"}
              </div>
              {r.postContent && r.targetKind === "comment" && (
                <div className="muted small">所属动态：{r.postContent.slice(0, 120)}</div>
              )}
              {r.targetImages.length > 0 && (
                <div className="flex wrap" style={{ gap: 6, marginTop: 6 }}>
                  {r.targetImages.map((url) => (
                    <a key={url} href={url} target="_blank" rel="noopener noreferrer">
                      <img
                        src={url}
                        alt=""
                        style={{ width: 88, height: 88, objectFit: "cover", borderRadius: 6, display: "block" }}
                      />
                    </a>
                  ))}
                </div>
              )}
            </div>
          ))}
        </>
      )}
    </div>
  );
}
