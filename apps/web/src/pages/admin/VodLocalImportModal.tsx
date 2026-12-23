import { useCallback, useEffect, useState } from "react";
import Modal from "../../components/Modal";
import { ApiError, get, post } from "../../lib/api";
import { formatSize, type VodUploadSettings } from "../../lib/vod-uploader";

interface ImportEntry {
  name: string;
  path: string;
  isDir: boolean;
  size: number | null;
  ext: string;
  allowed: boolean;
  mtimeMs: number;
}

interface ListResp {
  root: string;
  path: string;
  entries: ImportEntry[];
}

interface ImportResp {
  queued: Array<{ id: string; path: string; fileName: string }>;
  skipped: Array<{ path: string; reason: string }>;
}

function friendlyError(e: unknown): string {
  if (e instanceof ApiError) {
    if (e.code === 401) return "登录态已过期，请重新登录";
    if (e.code === 403) return "暂无权限从服务器导入（需要「上传视频 / 视频库」权限）";
    if (e.code === 404) return e.message || "导入目录或文件不存在";
    if (e.code === 500 || e.code === 5000 || e.message === "internal_error") return "服务端错误，请查看后端日志排查";
    if (e.message === "网络错误") return "网络异常，请稍后重试";
    return e.message;
  }
  if (e instanceof Error && e.message) return e.message;
  return "操作失败，请稍后重试";
}

/**
 * 从服务器 import/ 目录导入视频：目录浏览 + 手填相对路径 + 批量勾选文件/整个子目录。
 * 只读浏览导入根；默认复制，勾选「导入后删除源文件」时仅在处理成功入库后删除源文件。
 */
export default function VodLocalImportModal({
  settings,
  category,
  tagIds,
  onClose,
  onDone,
}: {
  settings: VodUploadSettings;
  category: string;
  tagIds: string[];
  onClose: () => void;
  onDone: () => void;
}) {
  const [root, setRoot] = useState("/app/import");
  const [currentPath, setCurrentPath] = useState("");
  const [manualPath, setManualPath] = useState("");
  const [entries, setEntries] = useState<ImportEntry[]>([]);
  const [selected, setSelected] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState("");
  const [importing, setImporting] = useState(false);
  const [deleteSource, setDeleteSource] = useState(false);
  const [result, setResult] = useState<ImportResp | null>(null);

  const loadDir = useCallback(async (rel: string) => {
    setLoading(true);
    setErr("");
    try {
      const r = await get<ListResp>(
        `/admin/vod-upload/local/list?path=${encodeURIComponent(rel || "")}`,
      );
      setRoot(r.root || "/app/import");
      setCurrentPath(r.path || "");
      setManualPath(r.path || "");
      setEntries(Array.isArray(r.entries) ? r.entries : []);
      setSelected([]);
    } catch (e) {
      setErr(friendlyError(e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadDir("");
  }, [loadDir]);

  const toggle = (path: string) => {
    setSelected((prev) => (prev.includes(path) ? prev.filter((x) => x !== path) : [...prev, path]));
  };

  const selectAll = () => {
    setSelected(entries.filter((e) => e.isDir || e.allowed).map((e) => e.path));
  };

  const runImport = async (paths: string[]) => {
    const list = [...new Set(paths.map((p) => p.trim()).filter(Boolean))];
    if (list.length === 0 || importing) return;
    setImporting(true);
    setErr("");
    setResult(null);
    try {
      const r = await post<ImportResp>("/admin/vod-upload/local/import", {
        paths: list,
        category: category.trim() || "电影",
        tagIds,
        deleteSource,
      });
      const resp: ImportResp = {
        queued: Array.isArray(r?.queued) ? r.queued : [],
        skipped: Array.isArray(r?.skipped) ? r.skipped : [],
      };
      setResult(resp);
      if (resp.queued.length > 0) onDone();
      await loadDir(currentPath);
    } catch (e) {
      setErr(friendlyError(e));
    } finally {
      setImporting(false);
    }
  };

  const segments = currentPath ? currentPath.split("/").filter(Boolean) : [];
  const canDirectImport = !!manualPath.trim() && !importing;

  return (
    <Modal title="从服务器导入视频" onClose={onClose} width={860}>
      <p className="small muted" style={{ marginTop: 0, lineHeight: 1.8 }}>
        把视频文件放到服务器的项目目录 <code>import/</code> 下（容器内显示为 <code>{root}</code>）。
        这里只读取导入目录内的真实文件；可以点开目录勾选文件 / 整个子目录，也可以直接填写 import 下的相对路径。
        导入的视频沿用上传区当前的分类「{category.trim() || "电影"}」和已选标签（{tagIds.length} 个）。
      </p>

      {err && <div className="alert alert-error">{err}</div>}

      {/* 面包屑 */}
      <div className="flex wrap" style={{ gap: 6, alignItems: "center", marginBottom: 10 }}>
        <button
          className="btn btn-sm"
          onClick={() => void loadDir("")}
          disabled={loading || importing}
          data-testid="vod-local-root"
        >
          import/
        </button>
        {segments.map((seg, i) => {
          const rel = segments.slice(0, i + 1).join("/");
          return (
            <span key={rel} className="flex" style={{ gap: 6, alignItems: "center" }}>
              <span className="muted">/</span>
              <button
                className="btn btn-sm"
                onClick={() => void loadDir(rel)}
                disabled={loading || importing}
              >
                {seg}
              </button>
            </span>
          );
        })}
        <span className="muted small" style={{ marginLeft: 6 }}>
          {entries.length} 项
        </span>
        <button
          className="btn btn-sm"
          style={{ marginLeft: "auto" }}
          onClick={() => void loadDir(currentPath)}
          disabled={loading || importing}
        >
          刷新
        </button>
      </div>

      {/* 手填相对路径：可打开目录，也可直接导入文件或目录 */}
      <div className="flex wrap" style={{ gap: 8, alignItems: "flex-end", marginBottom: 10 }}>
        <div className="field" style={{ flex: 1, minWidth: 260, margin: 0 }}>
          <label>相对 import/ 的路径（文件或目录都可以）</label>
          <input
            className="input"
            value={manualPath}
            placeholder="例如：电影/2026 或 电影/2026/a.mp4"
            aria-label="import 下的相对路径"
            data-testid="vod-local-path-input"
            disabled={importing}
            onChange={(e) => setManualPath(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !loading) {
                e.preventDefault();
                void loadDir(manualPath.trim());
              }
            }}
          />
        </div>
        <button
          className="btn btn-sm"
          disabled={loading || importing}
          onClick={() => void loadDir(manualPath.trim())}
          data-testid="vod-local-open-path"
        >
          打开目录
        </button>
        <button
          className="btn btn-sm btn-primary"
          disabled={!canDirectImport}
          onClick={() => void runImport([manualPath])}
          data-testid="vod-local-import-path"
          title="按填写的相对路径导入（文件直接导入；目录会递归扫描支持的视频）"
        >
          {importing ? "导入中…" : "直接导入此路径"}
        </button>
      </div>

      {/* 目录内容 */}
      <div
        className="card"
        style={{ padding: 0, overflow: "hidden", maxHeight: "38vh", overflowY: "auto" }}
      >
        {loading ? (
          <div className="empty" style={{ padding: "28px 0" }}>
            正在读取导入目录…
          </div>
        ) : entries.length === 0 ? (
          <div className="empty" style={{ padding: "28px 0" }}>
            当前目录为空：把视频文件放到服务器的 import/ 目录后点「刷新」。
          </div>
        ) : (
          <div>
            <div
              className="flex wrap between"
              style={{
                gap: 8,
                padding: "8px 12px",
                borderBottom: "1px solid var(--border)",
                alignItems: "center",
              }}
            >
              <span className="small muted">
                勾选文件或整个子目录（目录会递归扫描支持的视频格式，不支持的格式会跳过）
              </span>
              <span className="flex" style={{ gap: 6 }}>
                <button className="btn btn-sm" onClick={selectAll} disabled={importing}>
                  全选本目录
                </button>
                <button
                  className="btn btn-sm"
                  onClick={() => setSelected([])}
                  disabled={importing || selected.length === 0}
                >
                  取消选择
                </button>
              </span>
            </div>
            {entries.map((e) => {
              const checked = selected.includes(e.path);
              const disabled = !e.isDir && !e.allowed;
              return (
                <div
                  key={e.path}
                  className="flex wrap"
                  style={{
                    gap: 10,
                    alignItems: "center",
                    padding: "8px 12px",
                    borderBottom: "1px solid var(--border)",
                    opacity: disabled ? 0.55 : 1,
                  }}
                  data-testid="vod-local-entry"
                  data-dir={e.isDir ? "1" : "0"}
                >
                  <input
                    type="checkbox"
                    aria-label={`勾选 ${e.name}`}
                    checked={checked}
                    disabled={disabled || importing}
                    onChange={() => toggle(e.path)}
                  />
                  {e.isDir ? (
                    <button
                      className="btn btn-sm"
                      style={{ textAlign: "left", wordBreak: "break-all" }}
                      disabled={importing}
                      onClick={() => void loadDir(e.path)}
                    >
                      {e.name}/
                    </button>
                  ) : (
                    <span className="small" style={{ wordBreak: "break-all", flex: 1, minWidth: 160 }}>
                      {e.name}
                    </span>
                  )}
                  <span className="muted small" style={{ marginLeft: "auto" }}>
                    {e.isDir ? "目录" : `.${e.ext || "?"}`}
                    {!e.isDir ? ` · ${formatSize(e.size ?? 0)}` : ""}
                    {!e.isDir && !e.allowed ? " · 不支持的格式" : ""}
                  </span>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* 导入选项 */}
      <div className="flex wrap" style={{ gap: 10, alignItems: "center", marginTop: 12 }}>
        <label className="flex small" style={{ gap: 6, alignItems: "center", cursor: "pointer" }}>
          <input
            type="checkbox"
            checked={deleteSource}
            disabled={importing}
            data-testid="vod-local-delete-source"
            onChange={(e) => setDeleteSource(e.target.checked)}
          />
          导入后删除源文件
        </label>
        <span className="muted small">
          默认复制一份到视频库（保留原文件）；勾选后仅在处理成功入库时删除源文件，重复跳过或处理失败的不删。
        </span>
      </div>
      <div className="muted small" style={{ marginTop: 6 }}>
        支持格式：{settings.allowExts.join(" / ")}；单个最大 {formatSize(settings.maxBytes)}。
        一次最多导入 200 个视频；重复内容会按 SHA-256 跳过。
      </div>

      {/* 导入结果 */}
      {result && (
        <div
          className={result.queued.length > 0 ? "alert alert-success" : "alert"}
          style={{ marginTop: 12 }}
          data-testid="vod-local-result"
        >
          {result.queued.length > 0 && (
            <div>
              已加入处理队列 <b>{result.queued.length}</b> 个视频，后台会按顺序复制、探测、转码并入库，
              完成后在视频列表查看。
            </div>
          )}
          {result.queued.length === 0 && result.skipped.length === 0 && (
            <div>没有找到可导入的视频文件（目录为空或没有支持的视频格式）。</div>
          )}
          {result.skipped.length > 0 && (
            <div style={{ marginTop: result.queued.length > 0 ? 8 : 0 }}>
              <div>
                跳过 <b>{result.skipped.length}</b> 个：
              </div>
              <div style={{ display: "grid", gap: 3, marginTop: 4, maxHeight: 130, overflowY: "auto" }}>
                {result.skipped.map((s, i) => (
                  <div key={`${s.path}_${i}`} className="small" style={{ wordBreak: "break-all" }}>
                    {s.path} — {s.reason}
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      <div className="flex wrap" style={{ gap: 8, marginTop: 14, alignItems: "center" }}>
        <span className="muted small">
          已选 {selected.length} 项
          {selected.length > 0 ? `：${selected.slice(0, 3).join("、")}${selected.length > 3 ? "…" : ""}` : ""}
        </span>
        <span className="flex" style={{ gap: 8, marginLeft: "auto" }}>
          <button className="btn" onClick={onClose} disabled={importing}>
            {result ? "完成" : "关闭"}
          </button>
          <button
            className="btn btn-primary"
            disabled={selected.length === 0 || importing}
            onClick={() => void runImport(selected)}
            data-testid="vod-local-import-selected"
          >
            {importing ? "导入中…" : `导入所选（${selected.length}）`}
          </button>
        </span>
      </div>
    </Modal>
  );
}
