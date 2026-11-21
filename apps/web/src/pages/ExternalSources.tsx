import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { useAuth } from "../context/AuthContext";
import { get, post, uploadMultipart } from "../lib/api";
import Modal from "../components/Modal";
import BiliImportPanel from "../components/BiliImportPanel";
import ContentImportDialog from "../components/ContentImportDialog";

interface RoomItem {
  id: string;
  title: string;
}

/** 单条 TXT 批量导入结果（后端 /external/import-txt results[] 逐条回传） */
interface TxtImportRow {
  name: string;
  url: string;
  ok: boolean;
  roomId?: string;
  error?: string;
}

interface TxtImportResult {
  results?: TxtImportRow[];
  imported?: number;
  failed?: number;
}

interface ExternalSource {
  id: string;
  roomId: string;
  sourceUrl: string;
  status: "pulling" | "stopped" | "error";
  createdAt: number;
  playbackUrl: string;
  whepUrl?: string;
}

const STATUS_TEXT: Record<ExternalSource["status"], string> = {
  pulling: "拉流中",
  stopped: "已停止",
  error: "异常",
};

export default function ExternalSources() {
  const { user, isAdmin, hasUserPerm } = useAuth();
  const [rooms, setRooms] = useState<RoomItem[]>([]);
  const [roomId, setRoomId] = useState("");
  const [sourceUrl, setSourceUrl] = useState("");
  const [consent, setConsent] = useState(false);
  const [sources, setSources] = useState<ExternalSource[]>([]);
  const [error, setError] = useState("");
  const [msg, setMsg] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [resolved, setResolved] = useState<{
    sourceUrl: string;
    platform?: string;
    roomId?: string;
    reachable?: boolean;
    message?: string;
  } | null>(null);
  const [resolving, setResolving] = useState(false);

  // ---- 📤 统一上传导入（ContentImportDialog）----
  const [importOpen, setImportOpen] = useState(false);
  // ---- 📤 TXT 批量导入（服务端解析+探活，逐条建源建房推流，单次 ≤50 条） ----
  const [txtOpen, setTxtOpen] = useState(false);
  const [txtFiles, setTxtFiles] = useState<File[]>([]);
  const [txtBusy, setTxtBusy] = useState(false);
  const [txtErr, setTxtErr] = useState("");
  const [txtRows, setTxtRows] = useState<TxtImportRow[] | null>(null);
  const [txtSummary, setTxtSummary] = useState("");
  const [txtDragging, setTxtDragging] = useState(false);
  const txtInputRef = useRef<HTMLInputElement>(null);

  const openTxtModal = () => {
    setTxtFiles([]);
    setTxtErr("");
    setTxtRows(null);
    setTxtSummary("");
    setTxtOpen(true);
  };

  /** 选 TXT 文件（可多选，单文件 ≤20MB，后端解析上限 50 条/次） */
  const onPickTxtFiles = (files: FileList | undefined | null) => {
    setTxtErr("");
    if (!files || files.length === 0) return;
    const incoming = Array.from(files);
    const tooBig = incoming.filter((f) => f.size > 20 * 1024 * 1024);
    const usable = incoming.filter((f) => f.size <= 20 * 1024 * 1024);
    if (tooBig.length > 0) {
      setTxtErr(`已跳过超过 20MB 的文件：${tooBig.map((f) => f.name).join("、")}`);
    }
    if (usable.length > 0) {
      setTxtFiles((prev) => {
        const merged = prev.slice();
        for (const f of usable) {
          if (merged.some((m) => m.name === f.name)) continue;
          merged.push(f);
        }
        return merged;
      });
    }
  };

  /** 提交 TXT 批量导入：multipart file+…→ /external/import-txt，逐条展示 ✓/✗ */
  const submitTxtImport = async () => {
    if (txtBusy || txtFiles.length === 0) {
      if (txtFiles.length === 0) setTxtErr("请先选择 TXT 文件（TVBox txt / m3u / 纯 URL 清单）");
      return;
    }
    setTxtBusy(true);
    setTxtErr("");
    setTxtRows(null);
    setTxtSummary("");
    try {
      const fd = new FormData();
      for (const f of txtFiles) fd.append("file", f);
      const r = await uploadMultipart<TxtImportResult>("/external/import-txt", fd);
      const rows = Array.isArray(r.results) ? r.results : [];
      setTxtRows(rows);
      const imported = typeof r.imported === "number" ? r.imported : rows.filter((x) => x.ok).length;
      const failed = typeof r.failed === "number" ? r.failed : rows.filter((x) => !x.ok).length;
      setTxtSummary(`导入成功 ${imported} 条，失败 ${failed} 条`);
      // 有成功导入的源时刷新列表
      if (imported > 0) loadSources(roomId);
    } catch (e) {
      setTxtErr((e as Error).message || "导入失败，请重试");
    } finally {
      setTxtBusy(false);
    }
  };

  useEffect(() => {
    get<RoomItem[]>("/room/list?mine=true")
      .then((list) => {
        setRooms(list);
        if (list.length > 0) setRoomId((cur) => cur || list[0].id);
      })
      .catch((e) => setError((e as Error).message));
  }, []);

  const loadSources = (rid: string) => {
    if (!rid) {
      setSources([]);
      return;
    }
    get<ExternalSource[]>(`/external/sources?roomId=${encodeURIComponent(rid)}`)
      .then(setSources)
      .catch((e) => setError((e as Error).message));
  };

  useEffect(() => {
    loadSources(roomId);
  }, [roomId]);

  const resolve = async () => {
    setError("");
    setMsg("");
    setResolved(null);
    if (!sourceUrl.trim()) {
      setError("请输入源地址");
      return;
    }
    setResolving(true);
    try {
      const r = await post<{
        sourceUrl: string;
        platform?: string;
        roomId?: string;
        reachable?: boolean;
        message?: string;
      }>("/external/resolve", { sourceUrl: sourceUrl.trim() });
      setResolved(r);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setResolving(false);
    }
  };

  const submit = async () => {
    setError("");
    setMsg("");
    if (!roomId) {
      setError("请先选择房间");
      return;
    }
    if (!consent) {
      setError("必须勾选「本人自愿上传自己的直播源」");
      return;
    }
    setSubmitting(true);
    try {
      await post("/external/sources", { roomId, sourceUrl: sourceUrl.trim(), consent: true });
      setMsg("已开始拉流");
      setSourceUrl("");
      setConsent(false);
      loadSources(roomId);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSubmitting(false);
    }
  };

  const stop = async (id: string) => {
    setError("");
    try {
      await post("/external/sources/stop", { id });
      loadSources(roomId);
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const copyText = (text: string) => {
    navigator.clipboard?.writeText(text).catch(() => undefined);
    setMsg("已复制播放地址");
  };

  // ---- 一键遍历B站直播（共享组件 BiliImportPanel，admin 内容源管理页同用） ----

  // 权限收口：仅管理员或持有 external_source 权限者可进入；其他人显示 403 卡片
  if (user && !isAdmin && !hasUserPerm("external_source")) {
    return (
      <div className="container" style={{ padding: "24px 16px" }}>
        <h2 style={{ marginBottom: 16 }}>免费直播</h2>
        <div className="status-page">
          <span className="status-icon">🚫</span>
          <h2>暂无添加免费直播源权限</h2>
          <p className="muted">该功能需管理员授权，如有需要请联系管理员开通</p>
          <Link className="btn btn-primary" to="/">
            返回首页
          </Link>
        </div>
      </div>
    );
  }

  return (
    <div className="container" style={{ padding: "24px 16px" }}>
      <div className="flex between" style={{ marginBottom: 16, alignItems: "center", flexWrap: "wrap", gap: 8 }}>
        <h2 style={{ margin: 0 }}>免费直播</h2>
        <span className="flex" style={{ gap: 8 }}>
          <button className="btn btn-primary" onClick={() => setImportOpen(true)}>
            📤 上传导入
          </button>
          <button className="btn" onClick={openTxtModal}>
            📄 TXT 批量导入
          </button>
        </span>
      </div>
      <p className="small" style={{ color: "var(--text-2)", marginBottom: 20 }}>
        把其他平台正在直播的视频源地址填到下面，平台会自动拉流转推到你自己的房间。
        <br />
        <b style={{ color: "var(--accent)" }}>B站</b>：可直接填直播间房间号（如 5050）或
        live.bilibili.com/5050 链接，平台自动解析成可播流。
      </p>

      {/* 一键遍历B站直播（共享组件；完成后刷新源列表） */}
      <div style={{ marginBottom: 20 }}>
        <BiliImportPanel platform="bili" label="哔哩哔哩" emoji="📺" onChanged={() => loadSources(roomId)} />
      </div>

      {error && <div className="card" style={{ color: "var(--danger, #e5484d)" }}>{error}</div>}
      {msg && <div className="card">{msg}</div>}

      <div className="card" style={{ marginBottom: 20 }}>
        <div style={{ display: "grid", gap: 12 }}>
          <label>
            <div className="small" style={{ marginBottom: 6 }}>我的房间</div>
            {rooms.length === 0 ? (
              <div className="small">你还没有房间，请先到「我的房间」创建。</div>
            ) : (
              <select
                className="input"
                value={roomId}
                onChange={(e) => setRoomId(e.target.value)}
              >
                {rooms.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.title}（{r.id}）
                  </option>
                ))}
              </select>
            )}
          </label>
          <label>
            <div className="small" style={{ marginBottom: 6 }}>源地址（http/https 或 rtmp 拉流地址）</div>
            <input
              className="input"
              placeholder="例如 B站房间号 5050、https://.../live.m3u8 或 rtmp://..."
              value={sourceUrl}
              onChange={(e) => setSourceUrl(e.target.value)}
            />
          </label>
          <div className="flex" style={{ gap: 8 }}>
            <button className="btn btn-sm" onClick={resolve} disabled={resolving || !sourceUrl.trim()}>
              {resolving ? "解析中…" : "解析预览"}
            </button>
            <button
              className="btn btn-sm btn-primary"
              onClick={submit}
              disabled={submitting || !consent || !roomId || !sourceUrl.trim()}
            >
              {submitting ? "提交中…" : "开始拉流"}
            </button>
          </div>
          {resolved && (
            <div
              className="small"
              style={{
                padding: "8px 10px",
                borderRadius: 8,
                background: resolved.reachable ? "rgba(46,160,67,0.08)" : "rgba(229,72,77,0.08)",
                color: resolved.reachable ? "var(--green, #2ea043)" : "var(--danger, #e5484d)",
                border: `1px solid ${resolved.reachable ? "rgba(46,160,67,0.3)" : "rgba(229,72,77,0.3)"}`,
              }}
            >
              <div>
                {resolved.platform === "bilibili" ? (
                  <>
                    B站房间 <b>{resolved.roomId}</b> 解析成功
                  </>
                ) : (
                  <>普通源地址</>
                )}
                ：{resolved.reachable ? "可达 ✅" : "不可达 ❌"} — {resolved.message}
              </div>
              <div style={{ wordBreak: "break-all", marginTop: 4, opacity: 0.75 }}>
                {resolved.sourceUrl.slice(0, 90)}…
              </div>
            </div>
          )}
          <label className="small" style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <input
              type="checkbox"
              checked={consent}
              onChange={(e) => setConsent(e.target.checked)}
            />
            本人自愿上传自己的直播源
          </label>
        </div>
      </div>

      <h3 style={{ marginBottom: 12 }}>我的源</h3>
      {sources.length === 0 ? (
        <div className="card empty">还没有添加过免费直播源</div>
      ) : (
        <div style={{ display: "grid", gap: 12 }}>
          {sources.map((s) => (
            <div key={s.id} className="card">
              <div style={{ display: "flex", justifyContent: "space-between", gap: 12, flexWrap: "wrap" }}>
                <div style={{ minWidth: 0 }}>
                  <div className="small" style={{ wordBreak: "break-all" }}>
                    源：{s.sourceUrl}
                  </div>
                  <div className="small" style={{ color: "var(--text-2)", marginTop: 4 }}>
                    状态：{STATUS_TEXT[s.status] ?? s.status}
                  </div>
                  <div className="small" style={{ color: "var(--text-2)", wordBreak: "break-all" }}>
                    播放地址：{s.playbackUrl}
                    {s.whepUrl ? ` ｜ WHEP：${s.whepUrl}` : ""}
                  </div>
                </div>
                <div style={{ display: "flex", gap: 8, alignItems: "flex-start" }}>
                  <button className="btn btn-sm" onClick={() => copyText(s.playbackUrl)}>
                    复制播放地址
                  </button>
                  {s.status === "pulling" && (
                    <button className="btn btn-sm btn-danger" onClick={() => stop(s.id)}>
                      停止
                    </button>
                  )}
                </div>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* 📤 TXT 批量导入弹窗：文件多选 → 服务端解析+探活 → 逐条 ✓/✗ 结果 */}
      {txtOpen && (
        <Modal title="📤 TXT 批量导入免费直播源" onClose={() => !txtBusy && setTxtOpen(false)} width={520}>
          {txtErr && <div className="alert alert-error">{txtErr}</div>}
          <p className="muted small" style={{ margin: "0 0 12px", lineHeight: 1.8 }}>
            每行一条：<code>名称,url</code> 或纯 URL；TVBox txt 与 m3u 格式自动识别；
            服务端自动探活，只导入可播源（单次≤50条）。导入成功的源会自动建房间并开始拉流。
          </p>

          <div
            style={{
              border: `1px dashed ${txtDragging ? "var(--accent)" : "var(--border)"}`,
              borderRadius: 10,
              padding: "18px 14px",
              textAlign: "center",
              background: txtDragging ? "rgba(127,127,127,.12)" : "transparent",
              cursor: txtBusy ? "not-allowed" : "pointer",
              marginBottom: 12,
            }}
            onClick={() => {
              if (!txtBusy) txtInputRef.current?.click();
            }}
            onDragOver={(e) => {
              e.preventDefault();
              if (!txtBusy) setTxtDragging(true);
            }}
            onDragLeave={() => setTxtDragging(false)}
            onDrop={(e) => {
              e.preventDefault();
              setTxtDragging(false);
              if (e.dataTransfer.files && e.dataTransfer.files.length > 0) onPickTxtFiles(e.dataTransfer.files);
            }}
          >
            {txtFiles.length > 0 ? (
              <div style={{ display: "grid", gap: 8 }}>
                {txtFiles.map((f, i) => (
                  <div
                    key={`${f.name}_${i}`}
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: 10,
                      padding: "10px 12px",
                      borderRadius: 12,
                      border: "1px solid rgba(var(--fg-rgb),0.12)",
                      background: "rgba(var(--fg-rgb),0.04)",
                      textAlign: "left",
                    }}
                  >
                    <span style={{ fontSize: 20, flexShrink: 0 }}>📄</span>
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <b style={{ fontSize: 13 }}>{f.name}</b>
                      <span className="muted small" style={{ marginLeft: 8 }}>
                        {(f.size / 1024).toFixed(0)} KB
                      </span>
                    </div>
                    <button
                      className="btn btn-sm"
                      aria-label={`移除 ${f.name}`}
                      title="移除此文件"
                      disabled={txtBusy}
                      onClick={() => setTxtFiles((prev) => prev.filter((_, j) => j !== i))}
                      style={{ flexShrink: 0, width: 28, height: 28, padding: 0, borderRadius: 8 }}
                    >
                      🗑
                    </button>
                  </div>
                ))}
                <div
                  className="muted small"
                  style={{ textAlign: "center", cursor: txtBusy ? "not-allowed" : "pointer", padding: "6px 0" }}
                  onClick={() => {
                    if (!txtBusy) txtInputRef.current?.click();
                  }}
                >
                  ＋ 继续添加文件
                </div>
              </div>
            ) : (
              <>
                <div style={{ fontSize: 22 }}>📄</div>
                <div className="small" style={{ marginTop: 4 }}>
                  点击选择或拖拽 TXT 文件到此处（可多选）
                </div>
                <div className="muted small" style={{ marginTop: 2 }}>
                  支持 TVBox txt / m3u / 纯 URL 清单
                </div>
              </>
            )}
          </div>
          <input
            ref={txtInputRef}
            type="file"
            accept=".txt,.m3u,.m3u8,text/plain"
            multiple
            style={{ display: "none" }}
            disabled={txtBusy}
            onChange={(e) => {
              onPickTxtFiles(e.target.files);
              e.target.value = "";
            }}
          />

          {txtBusy && (
            <div className="muted small" style={{ marginBottom: 12 }}>
              正在解析并逐条探活（每条 5 秒超时），单次最多 50 条，请勿关闭…
            </div>
          )}

          {txtSummary && (
            <div className="small" style={{ marginBottom: 10, fontWeight: 600 }}>
              {txtSummary}
            </div>
          )}

          {/* 逐条结果列表：✓ 成功（含 roomId）/ ✗ 失败（含原因） */}
          {txtRows && txtRows.length > 0 && (
            <div
              style={{
                maxHeight: 240,
                overflowY: "auto",
                display: "grid",
                gap: 6,
                marginBottom: 12,
                paddingRight: 2,
              }}
            >
              {txtRows.map((row, i) => (
                <div
                  key={`${row.name}_${i}`}
                  className="small"
                  style={{
                    display: "flex",
                    alignItems: "flex-start",
                    gap: 8,
                    padding: "8px 10px",
                    borderRadius: 8,
                    border: `1px solid ${row.ok ? "rgba(46,160,67,0.3)" : "rgba(229,72,77,0.3)"}`,
                    background: row.ok ? "rgba(46,160,67,0.08)" : "rgba(229,72,77,0.08)",
                  }}
                >
                  <span style={{ flexShrink: 0 }}>{row.ok ? "✓" : "✗"}</span>
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <b>{row.name || "未命名"}</b>
                    <span className="muted" style={{ marginLeft: 8 }}>
                      {row.ok ? (row.roomId ? `已导入（房间 ${row.roomId}）` : "已导入") : row.error || "导入失败"}
                    </span>
                    <div className="muted small" style={{ wordBreak: "break-all", marginTop: 2, opacity: 0.75 }}>
                      {row.url.slice(0, 90)}
                      {row.url.length > 90 ? "…" : ""}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}

          <div className="flex" style={{ gap: 10 }}>
            <button
              className="btn btn-primary"
              disabled={txtBusy || txtFiles.length === 0}
              onClick={() => void submitTxtImport()}
            >
              {txtBusy ? "解析探活中…" : "开始导入"}
            </button>
            <button className="btn" disabled={txtBusy} onClick={() => setTxtOpen(false)}>
              关闭
            </button>
          </div>
        </Modal>
      )}

      {/* 📤 统一上传导入弹窗：txt/json 文件统一走 /api/content/import（复用同一共享组件） */}
      {importOpen && (
        <ContentImportDialog
          tags={[]}
          onClose={() => setImportOpen(false)}
          onImported={() => {
            setImportOpen(false);
            loadSources(roomId);
          }}
        />
      )}
    </div>
  );
}
