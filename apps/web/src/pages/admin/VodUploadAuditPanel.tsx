import { useCallback, useEffect, useState } from "react";
import { ApiError, get } from "../../lib/api";
import VodAuditEventView from "./VodAuditEventView";
import {
  VOD_AUDIT_ACTION_OPTIONS,
  vodAuditActionLabel,
  type VodAuditItem,
} from "./vod-audit-labels";

const PAGE_SIZE = 50;

function friendlyError(e: unknown): string {
  if (e instanceof ApiError) {
    if (e.code === 401) return "登录态已过期，请重新登录";
    if (e.code === 403) return "暂无权限查看上传历史（需要「视频库上传历史 / 审计」权限）";
    if (e.code === 404) return "记录不存在或已被删除";
    if (e.code === 500 || e.code === 5000 || e.message === "internal_error") return "服务端错误，请查看后端日志排查";
    if (e.message === "网络错误") return "网络异常，请稍后重试";
    return e.message;
  }
  if (e instanceof Error && e.message) return e.message;
  return "操作失败，请稍后重试";
}

function dayStartMs(date: string): number | null {
  if (!date) return null;
  const t = new Date(`${date}T00:00:00`).getTime();
  return Number.isFinite(t) ? t : null;
}

function dayEndMs(date: string): number | null {
  if (!date) return null;
  const t = new Date(`${date}T23:59:59.999`).getTime();
  return Number.isFinite(t) ? t : null;
}

/** 视频库上传历史 / 审计事件（全局列表，可按动作、关键词、日期筛选） */
export default function VodUploadAuditPanel() {
  const [items, setItems] = useState<VodAuditItem[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [action, setAction] = useState("");
  const [fromDate, setFromDate] = useState("");
  const [toDate, setToDate] = useState("");
  const [kwDraft, setKwDraft] = useState("");
  const [kw, setKw] = useState("");
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState("");

  // 关键词停下 300ms 再查
  useEffect(() => {
    const t = window.setTimeout(() => {
      setKw(kwDraft.trim());
      setPage(1);
    }, 300);
    return () => window.clearTimeout(t);
  }, [kwDraft]);

  const reload = useCallback(
    async (opts?: { silent?: boolean }) => {
      const qs = new URLSearchParams();
      if (action) qs.set("action", action);
      if (kw) qs.set("kw", kw);
      const from = dayStartMs(fromDate);
      const to = dayEndMs(toDate);
      if (from !== null) qs.set("from", String(from));
      if (to !== null) qs.set("to", String(to));
      qs.set("page", String(page));
      qs.set("pageSize", String(PAGE_SIZE));
      try {
        const r = await get<{ total: number; items: VodAuditItem[] }>(
          `/admin/vod-upload/audit?${qs.toString()}`,
        );
        const list = Array.isArray(r.items) ? r.items : [];
        setItems(list);
        setTotal(Number(r.total ?? list.length));
        setErr("");
        if (list.length === 0 && Number(r.total ?? 0) > 0 && page > 1) {
          setPage(Math.max(1, Math.ceil(Number(r.total) / PAGE_SIZE)));
        }
      } catch (e) {
        if (!opts?.silent) setErr(friendlyError(e));
      } finally {
        setLoading(false);
      }
    },
    [action, kw, fromDate, toDate, page],
  );

  useEffect(() => {
    void reload();
  }, [reload]);

  const reset = () => {
    setAction("");
    setKwDraft("");
    setKw("");
    setFromDate("");
    setToDate("");
    setPage(1);
  };

  const pageCount = Math.max(1, Math.ceil(total / PAGE_SIZE));

  return (
    <div className="card" data-testid="vod-audit-panel">
      <div className="flex wrap between" style={{ gap: 10, alignItems: "center", marginBottom: 12 }}>
        <div>
          <h3 style={{ margin: 0 }}>上传历史</h3>
          <div className="muted small" style={{ marginTop: 4 }}>
            记录上传、服务器导入、处理、编辑、删除等操作；视频删除后记录仍保留。
          </div>
        </div>
        <div className="flex wrap" style={{ gap: 8, alignItems: "center" }}>
          <select
            className="select"
            style={{ width: 170 }}
            value={action}
            aria-label="按动作筛选"
            data-testid="vod-audit-filter-action"
            onChange={(e) => {
              setAction(e.target.value);
              setPage(1);
            }}
          >
            <option value="">全部动作</option>
            {VOD_AUDIT_ACTION_OPTIONS.map((a) => (
              <option key={a} value={a}>
                {vodAuditActionLabel(a)}
              </option>
            ))}
          </select>
          <input
            className="input"
            style={{ width: 190 }}
            value={kwDraft}
            maxLength={100}
            placeholder="搜索视频 / 文件 / 操作人"
            aria-label="搜索上传历史"
            data-testid="vod-audit-search"
            onChange={(e) => setKwDraft(e.target.value)}
          />
          <label className="small muted flex" style={{ gap: 4, alignItems: "center" }}>
            从
            <input
              className="input"
              type="date"
              style={{ width: 135 }}
              value={fromDate}
              aria-label="开始日期"
              onChange={(e) => {
                setFromDate(e.target.value);
                setPage(1);
              }}
            />
          </label>
          <label className="small muted flex" style={{ gap: 4, alignItems: "center" }}>
            到
            <input
              className="input"
              type="date"
              style={{ width: 135 }}
              value={toDate}
              aria-label="结束日期"
              onChange={(e) => {
                setToDate(e.target.value);
                setPage(1);
              }}
            />
          </label>
          <button className="btn btn-sm" onClick={reset}>
            重置
          </button>
          <button className="btn btn-sm" onClick={() => void reload()} disabled={loading}>
            刷新
          </button>
        </div>
      </div>

      {err && <div className="alert alert-error">{err}</div>}

      {loading ? (
        <div className="empty" style={{ padding: "36px 0" }}>
          加载中…
        </div>
      ) : items.length === 0 ? (
        <div className="empty" style={{ padding: "36px 0" }}>
          {action || kw || fromDate || toDate ? "没有符合条件的上传记录" : "还没有上传历史记录"}
        </div>
      ) : (
        <>
          <div style={{ display: "grid", gap: 10 }} data-testid="vod-audit-list">
            {items.map((ev) => {
              const title = ev.title || ev.fileName || "（无标题）";
              return (
                <div
                  key={ev.id}
                  className="card"
                  style={{ padding: "11px 14px", margin: 0 }}
                  data-testid="vod-audit-item"
                  data-action={ev.action}
                >
                  <div className="flex wrap between" style={{ gap: 8, alignItems: "center", marginBottom: 8 }}>
                    <div style={{ minWidth: 0 }}>
                      <b className="small" style={{ wordBreak: "break-all" }}>{title}</b>
                      {ev.fileName && ev.fileName !== title && (
                        <span className="muted small" style={{ marginLeft: 8, wordBreak: "break-all" }}>
                          {ev.fileName}
                        </span>
                      )}
                    </div>
                    <span className="muted small" style={{ wordBreak: "break-all" }}>
                      {ev.uploadId ? `上传 ID：${ev.uploadId}` : ""}
                      {ev.vodId ? ` · 影视 ID：${ev.vodId}` : ""}
                    </span>
                  </div>
                  <VodAuditEventView event={ev} />
                </div>
              );
            })}
          </div>
          <div className="flex wrap between" style={{ gap: 8, marginTop: 12, alignItems: "center" }}>
            <span className="muted small">
              共 {total} 条 · 第 {page} / {pageCount} 页
            </span>
            <span className="flex" style={{ gap: 8 }}>
              <button
                className="btn btn-sm"
                disabled={page <= 1}
                onClick={() => setPage((p) => Math.max(1, p - 1))}
              >
                上一页
              </button>
              <button
                className="btn btn-sm"
                disabled={page >= pageCount}
                onClick={() => setPage((p) => p + 1)}
              >
                下一页
              </button>
            </span>
          </div>
        </>
      )}
    </div>
  );
}
