import { useCallback, useEffect, useState } from "react";
import Modal from "../../components/Modal";
import { ApiError, get, post } from "../../lib/api";

interface DedupItem {
  id: string;
  title: string;
  fileName: string;
  category: string;
  size: number;
  fileSize: number | null;
  durationMs: number | null;
  status: string;
  vodId: string | null;
  cover: string | null;
  playCount: number;
  createdAt: number;
  sha256: string;
}

interface DedupGroup {
  sha256: string;
  keepId: string;
  items: DedupItem[];
}

interface ScanResult {
  scanned: number;
  groups: DedupGroup[];
}

const fmtSize = (bytes: number) => {
  if (!bytes || bytes <= 0) return "0B";
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024 / 1024).toFixed(1)}GB`;
  if (bytes >= 1024 * 1024) return `${Math.round(bytes / 1024 / 1024)}MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)}KB`;
  return `${bytes}B`;
};
const fmtDuration = (ms: number | null) => {
  if (!ms || ms <= 0) return "";
  const s = Math.round(ms / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
};
const fmtTime = (ts: number) => (ts ? new Date(ts).toLocaleString("zh-CN", { hour12: false }) : "—");
const messageOf = (e: unknown) => (e instanceof ApiError || e instanceof Error ? e.message : "操作失败");

/**
 * 视频查重清理：按本地成品文件的 SHA-256 扫描重复视频（已入库的条目），
 * 每组默认保留一条（ready 优先、最早创建），管理员可切换保留项；删除的是其余重复项（文件+库记录）。
 */
export default function VodDedupModal({
  onClose,
  onDone,
}: {
  onClose: () => void;
  onDone: () => void;
}) {
  const [loading, setLoading] = useState(true);
  const [scan, setScan] = useState<ScanResult | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [keepByGroup, setKeepByGroup] = useState<Record<string, string>>({});
  const [busySha, setBusySha] = useState("");

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const r = await get<ScanResult>("/admin/vod-upload/duplicates");
      const groups = Array.isArray(r.groups) ? r.groups : [];
      setScan({ scanned: Number(r.scanned ?? 0), groups });
      setKeepByGroup((prev) => {
        const next: Record<string, string> = {};
        for (const g of groups) {
          const cur = prev[g.sha256];
          next[g.sha256] = g.items.some((x) => x.id === cur) ? cur : g.keepId;
        }
        return next;
      });
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const cleanup = async (g: DedupGroup) => {
    if (busySha) return;
    const keepId = keepByGroup[g.sha256] || g.keepId;
    const items = g.items.filter((x) => x.id !== keepId);
    if (items.length === 0) return;
    const keep = g.items.find((x) => x.id === keepId);
    if (
      !window.confirm(
        `确认清理这组重复视频？\n\n保留：${keep?.title || keepId}\n删除 ${items.length} 个：${items
          .map((x) => `「${x.title}」`)
          .join("、")}\n\n删除会连服务器上的视频文件和影视库条目一起移除，不可恢复。`,
      )
    ) {
      return;
    }
    setBusySha(g.sha256);
    setError("");
    setNotice("");
    try {
      const r = await post<{ removed: number; skipped: Array<{ id: string; reason: string }> }>(
        "/admin/vod-upload/dedup-cleanup",
        { deleteIds: items.map((x) => x.id) },
      );
      const skipped = r.skipped ?? [];
      setNotice(
        `已删除 ${r.removed} 个重复视频${skipped.length ? `，跳过 ${skipped.length} 个（${skipped
          .map((x) => x.reason)
          .join("；")}）` : ""}`,
      );
      onDone();
      await load();
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setBusySha("");
    }
  };

  return (
    <Modal title="🔍 视频查重清理" onClose={onClose} width={760}>
      <p className="muted small" style={{ marginTop: 0 }}>
        按本地视频成品文件的 SHA-256 内容哈希比对已入库视频（以及处理中的视频）：
        同一组里保留一条，其余重复项可一键清理（连文件和影视条目一起删除）。
        当前上传流程本身会按哈希拦截重复视频，这个工具用于清理历史遗留的重复视频。
      </p>
      {error && <div className="alert alert-error">{error}</div>}
      {notice && <div className="alert alert-success">{notice}</div>}
      {loading ? (
        <div className="empty" style={{ padding: "28px 0" }}>正在扫描本地视频哈希…</div>
      ) : !scan ? null : (
        <>
          <div className="muted small" style={{ marginBottom: 10 }}>
            已扫描 {scan.scanned} 个视频，发现 {scan.groups.length} 组重复
          </div>
          {scan.groups.length === 0 ? (
            <div className="empty" style={{ padding: "28px 0" }}>
              没有发现重复视频 🎉
            </div>
          ) : (
            <div style={{ display: "grid", gap: 12, maxHeight: "60vh", overflowY: "auto" }}>
              {scan.groups.map((g, gi) => {
                const keepId = keepByGroup[g.sha256] || g.keepId;
                const deleteCount = g.items.filter((x) => x.id !== keepId).length;
                return (
                  <div key={g.sha256} className="card" style={{ padding: "12px 14px", margin: 0 }}>
                    <div className="flex between wrap" style={{ gap: 8, marginBottom: 8 }}>
                      <div className="small">
                        <b>重复组 {gi + 1}</b>{" "}
                        <span className="muted">
                          {g.items.length} 条 · SHA-256 {g.sha256.slice(0, 12)}…
                        </span>
                      </div>
                      <button
                        className="btn btn-sm btn-danger"
                        disabled={!!busySha || deleteCount === 0}
                        onClick={() => void cleanup(g)}
                      >
                        {busySha === g.sha256 ? "清理中…" : `删除其余 ${deleteCount} 个副本`}
                      </button>
                    </div>
                    <div style={{ display: "grid", gap: 8 }}>
                      {g.items.map((it) => {
                        const isKeep = keepId === it.id;
                        return (
                          <div
                            key={it.id}
                            className="flex wrap"
                            style={{
                              gap: 10,
                              alignItems: "center",
                              padding: "8px 10px",
                              borderRadius: 8,
                              border: `1px solid ${isKeep ? "var(--accent)" : "var(--border)"}`,
                              background: isKeep ? "rgba(10,132,255,.06)" : "transparent",
                            }}
                          >
                            <label className="flex" style={{ gap: 6, alignItems: "center", cursor: "pointer" }}>
                              <input
                                type="radio"
                                name={`keep-${g.sha256}`}
                                checked={isKeep}
                                onChange={() =>
                                  setKeepByGroup((prev) => ({ ...prev, [g.sha256]: it.id }))
                                }
                              />
                              <span className="small">{isKeep ? "保留" : "设为保留"}</span>
                            </label>
                            <div
                              style={{
                                width: 72,
                                aspectRatio: "16 / 9",
                                borderRadius: 6,
                                overflow: "hidden",
                                background: "#111827",
                                flexShrink: 0,
                                display: "flex",
                                alignItems: "center",
                                justifyContent: "center",
                              }}
                            >
                              {it.cover ? (
                                <img src={it.cover} alt="" style={{ width: "100%", height: "100%", objectFit: "cover" }} />
                              ) : (
                                <span>🎞️</span>
                              )}
                            </div>
                            <div style={{ flex: 1, minWidth: 180 }}>
                              <div className="flex wrap" style={{ gap: 6, alignItems: "center" }}>
                                <b className="small" style={{ wordBreak: "break-all" }}>{it.title}</b>
                                <span className={`badge ${it.status === "ready" ? "badge-ok" : ""}`}>
                                  {it.status === "ready" ? "可播放" : "处理中"}
                                </span>
                              </div>
                              <div className="muted small" style={{ wordBreak: "break-all" }}>
                                {it.fileName} · {fmtSize(it.fileSize || it.size)}
                                {it.durationMs ? ` · ${fmtDuration(it.durationMs)}` : ""}
                                {it.category ? ` · ${it.category}` : ""}
                                {" · "}
                                {fmtTime(it.createdAt)}
                              </div>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </>
      )}
      <div className="flex" style={{ gap: 8, marginTop: 14 }}>
        <button className="btn" onClick={() => void load()} disabled={loading || !!busySha}>
          ↻ 重新扫描
        </button>
        <button className="btn btn-primary" style={{ marginLeft: "auto" }} onClick={onClose}>
          关闭
        </button>
      </div>
    </Modal>
  );
}
