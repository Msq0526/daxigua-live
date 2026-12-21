import { useCallback, useEffect, useRef, useState } from "react";
import Modal from "../../components/Modal";
import TagPicker, { tagNamesOf, type TagRow } from "../../components/TagPicker";
import { ApiError, get, post } from "../../lib/api";
import {
  abortUpload,
  fetchVodUploadSettings,
  formatSize,
  UploadPaused,
  VodUploader,
  validatePick,
  type VodUploadSettings,
} from "../../lib/vod-uploader";

/**
 * 🎬 视频库（内容源管理的标签页）：把本地视频传到本站，后台处理完成后进影视库（会员专享，按标签筛选）。
 *   - 上传：点选 / 拖拽，选多个就是批量；文件排队逐个传，每个文件内部分片并发，中断后重选同一文件能续传
 *   - 列表：传过的所有视频和状态（上传中 / 合并中 / 处理中 / 可播放 / 失败），有任务在跑时自动刷新
 */

type UploadStatus = "uploading" | "merging" | "processing" | "ready" | "failed";

/** 视频库条目（后端 VodUploadItem 投影） */
interface UploadItem {
  id: string;
  vodId: string | null;
  title: string;
  category: string;
  sort: number;
  tagIds: string[];
  fileName: string;
  size: number;
  fileSize: number | null;
  status: UploadStatus;
  error: string | null;
  durationMs: number | null;
  width: number | null;
  height: number | null;
  transcoded: boolean;
  cover: string | null;
  playCount: number;
  progress: number | null;
  createdAt: number;
}

/** 上传队列里的一行 */
interface QueueItem {
  key: string;
  file: File;
  title: string;
  state: "queued" | "preparing" | "uploading" | "completing" | "paused" | "failed" | "done";
  /** 0-100 */
  progress: number;
  error: string;
  uploadId: string;
  /** 这次是接着上回传的（服务端已有部分分片） */
  resumed: boolean;
  /** 校验没过（格式 / 大小）的不给重试：再试也是一样的结果 */
  retryable: boolean;
}

/** 正在传的状态：按钮显示「暂停」 */
const ACTIVE = new Set<QueueItem["state"]>(["queued", "preparing", "uploading", "completing"]);

const PAGE_SIZE = 20;
/** 有任务在跑时列表自动刷新的间隔 */
const POLL_MS = 3000;

const STATUS_OPTIONS: { value: UploadStatus | ""; label: string }[] = [
  { value: "", label: "全部状态" },
  { value: "ready", label: "可播放" },
  { value: "processing", label: "处理中" },
  { value: "merging", label: "合并中" },
  { value: "uploading", label: "上传中" },
  { value: "failed", label: "失败" },
];

/** 接口错误 → 友好中文 */
function friendlyError(e: unknown): string {
  if (e instanceof ApiError) {
    if (e.code === 401) return "登录态已过期，请重新登录";
    if (e.code === 403) return "暂无权限执行该操作（需管理员）";
    if (e.code === 404) return "数据不存在或已被删除";
    if (e.code === 500 || e.code === 5000 || e.message === "internal_error") return "服务端错误，请查看后端日志排查";
    if (e.message === "网络错误") return "网络异常，请稍后重试";
    return e.message;
  }
  if (e instanceof Error && e.message) return e.message;
  return "操作失败，请稍后重试";
}

export function formatDuration(ms: number | null | undefined): string {
  if (!ms || ms <= 0) return "";
  const s = Math.round(ms / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}` : `${m}:${String(sec).padStart(2, "0")}`;
}

function statusText(it: UploadItem): string {
  switch (it.status) {
    case "uploading":
      return `上传中 ${it.progress ?? 0}%`;
    case "merging":
      return "合并中…";
    case "processing":
      return it.progress === null ? "处理中…" : `处理中 ${it.progress}%`;
    case "ready":
      return "可播放";
    case "failed":
      return "失败";
  }
}

function ProgressBar({ pct, color }: { pct: number; color?: string }) {
  return (
    <div style={{ height: 6, borderRadius: 999, background: "rgba(127,127,127,.28)", overflow: "hidden", minWidth: 90 }}>
      <div
        style={{
          width: `${Math.max(0, Math.min(100, pct))}%`,
          height: "100%",
          background: color ?? "var(--accent)",
          transition: "width .2s",
        }}
      />
    </div>
  );
}

/** 文件名去掉扩展名当默认标题 */
const titleOfFile = (name: string) => name.replace(/\.[^.]+$/, "").slice(0, 128);

export default function VodUploadPanel({ tags, onTagsChanged }: { tags: TagRow[]; onTagsChanged?: (tags: TagRow[]) => void }) {
  /* ---------------- 上传配置 ---------------- */
  const [settings, setSettings] = useState<VodUploadSettings | null>(null);
  const [settingsErr, setSettingsErr] = useState("");
  const settingsRef = useRef<VodUploadSettings | null>(null);

  useEffect(() => {
    fetchVodUploadSettings()
      .then((s) => {
        settingsRef.current = s;
        setSettings(s);
        setSettingsErr("");
      })
      .catch((e: unknown) => setSettingsErr(friendlyError(e)));
  }, []);

  /* ---------------- 上传队列 ---------------- */
  const queueRef = useRef<QueueItem[]>([]);
  const [queue, setQueue] = useState<QueueItem[]>([]);
  const uploaders = useRef(new Map<string, VodUploader>());
  const runningRef = useRef(false);
  const [running, setRunning] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const [dragOver, setDragOver] = useState(false);
  const [flashMsg, setFlashMsg] = useState("");
  const flash = useCallback((t: string) => {
    setFlashMsg(t);
    window.setTimeout(() => setFlashMsg(""), 2500);
  }, []);

  // 本批次的分类 / 标签：每个文件开始传的时候取当时的值
  const [category, setCategory] = useState("电影");
  const [tagIds, setTagIds] = useState<string[]>([]);
  const batchRef = useRef({ category, tagIds });
  batchRef.current = { category: category.trim() || "电影", tagIds };

  const commit = useCallback((next: QueueItem[]) => {
    queueRef.current = next;
    setQueue(next);
  }, []);
  const patch = useCallback(
    (key: string, p: Partial<QueueItem>) => {
      commit(queueRef.current.map((it) => (it.key === key ? { ...it, ...p } : it)));
    },
    [commit],
  );
  // 列表的刷新函数（下面才定义）：上传完一个就刷一次列表
  const reloadRef = useRef<(opts?: { silent?: boolean }) => Promise<void>>(async () => undefined);

  const addFiles = (files: FileList | File[]) => {
    if (!settings) return;
    const picked = Array.from(files);
    if (picked.length === 0) return;
    const added: QueueItem[] = picked.map((file) => {
      const problem = validatePick(file, settings);
      return {
        key: `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`,
        file,
        title: titleOfFile(file.name),
        state: problem ? "failed" : "queued",
        progress: 0,
        error: problem,
        uploadId: "",
        resumed: false,
        retryable: !problem,
      };
    });
    commit([...queueRef.current, ...added]);
    const bad = added.filter((it) => it.error).length;
    if (bad > 0) flash(`已添加 ${added.length} 个文件，其中 ${bad} 个不能上传（见列表里的原因）`);
  };

  const uploadOne = useCallback(
    async (it: QueueItem) => {
      const settings = settingsRef.current;
      if (!settings) return;
      const batch = batchRef.current;
      const uploader = new VodUploader(
        it.file,
        { title: it.title.trim() || titleOfFile(it.file.name), category: batch.category, tagIds: batch.tagIds },
        {
          onStage: (s) =>
            patch(it.key, { state: s, error: "", ...(s === "uploading" ? { progress: 0 } : {}) }),
          onHashProgress: (done, total) => {
            const pct = total > 0 ? Math.floor((done / total) * 100) : 100;
            const cur = queueRef.current.find((x) => x.key === it.key);
            if (cur && cur.progress !== pct) patch(it.key, { progress: pct });
          },
          onProgress: (sent, total) => {
            const pct = total > 0 ? Math.floor((sent / total) * 100) : 100;
            const cur = queueRef.current.find((x) => x.key === it.key);
            if (cur && cur.progress !== pct) patch(it.key, { progress: pct });
          },
          onInit: (info) => patch(it.key, { uploadId: info.uploadId, resumed: info.resumed }),
        },
      );
      uploaders.current.set(it.key, uploader);
      try {
        await uploader.start(settings);
        patch(it.key, { state: "done", progress: 100 });
        flash(`「${it.title.trim() || it.file.name}」已上传，后台开始处理`);
        void reloadRef.current({ silent: true });
      } catch (e) {
        if (e instanceof UploadPaused) patch(it.key, { state: "paused" });
        else
          patch(it.key, {
            state: "failed",
            error: friendlyError(e),
            // 重复视频（409）重试也是同样的结果，不给「重试」按钮
            retryable: !(e instanceof ApiError && e.code === 409),
          });
      } finally {
        uploaders.current.delete(it.key);
      }
    },
    [patch, flash],
  );

  /** 把排队的逐个传完（中途可暂停；「继续」把暂停的重新排队后再调一次） */
  const startAll = useCallback(async () => {
    if (runningRef.current || !settingsRef.current) return;
    runningRef.current = true;
    setRunning(true);
    try {
      for (;;) {
        const it = queueRef.current.find((x) => x.state === "queued");
        if (!it) break;
        await uploadOne(it);
      }
    } finally {
      runningRef.current = false;
      setRunning(false);
    }
  }, [uploadOne]);

  const pauseOne = (key: string) => {
    uploaders.current.get(key)?.pause();
    const it = queueRef.current.find((x) => x.key === key);
    // 还没轮到（排队中）的：直接标成暂停，轮不到它
    if (it && it.state === "queued") patch(key, { state: "paused" });
  };

  const pauseAll = () => {
    for (const it of queueRef.current) if (it.state === "queued") pauseOne(it.key);
    for (const u of uploaders.current.values()) u.pause();
  };

  const resumeOne = (key: string) => {
    patch(key, { state: "queued", error: "" });
    void startAll();
  };

  const retryOne = (key: string) => {
    patch(key, { state: "queued", error: "", progress: 0 });
    void startAll();
  };

  const removeOne = async (key: string) => {
    const it = queueRef.current.find((x) => x.key === key);
    if (!it) return;
    if (ACTIVE.has(it.state)) pauseOne(key);
    // 已经传了一部分的：让服务端把分片和记录删掉（失败也不影响页面上移除）
    if (it.uploadId && it.state !== "done") await abortUpload(it.uploadId);
    commit(queueRef.current.filter((x) => x.key !== key));
  };

  const clearFinished = () => commit(queueRef.current.filter((it) => it.state !== "done" && it.state !== "failed"));

  // 上传中途关页面 / 刷新：提醒一句
  useEffect(() => {
    if (!running) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [running]);
  // 离开本页时停掉在传的（组件卸载后再回报进度也没有意义）
  useEffect(() => () => {
    for (const u of uploaders.current.values()) u.pause();
  }, []);

  /* ---------------- 视频库列表 ---------------- */
  const [items, setItems] = useState<UploadItem[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [statusFilter, setStatusFilter] = useState<UploadStatus | "">("");
  const [tagFilter, setTagFilter] = useState("");
  const [kwDraft, setKwDraft] = useState("");
  const [kw, setKw] = useState("");
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState("");
  const [selected, setSelected] = useState<string[]>([]);
  const [batchOpen, setBatchOpen] = useState(false);
  const [batchBusy, setBatchBusy] = useState(false);

  // 关键词停下 300 毫秒再查，免得每敲一个字都发请求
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
      if (statusFilter) qs.set("status", statusFilter);
      if (tagFilter) qs.set("tag", tagFilter);
      if (kw) qs.set("kw", kw);
      qs.set("page", String(page));
      qs.set("pageSize", String(PAGE_SIZE));
      try {
        const r = await get<{ total: number; items: UploadItem[] }>(`/admin/vod-upload/list?${qs.toString()}`);
        setItems(r.items);
        setTotal(r.total);
        setErr("");
        // 当前页被删空了就往前翻一页
        if (r.items.length === 0 && r.total > 0 && page > 1) setPage(Math.ceil(r.total / PAGE_SIZE));
      } catch (e) {
        if (!opts?.silent) setErr(friendlyError(e));
      } finally {
        setLoading(false);
      }
    },
    [statusFilter, tagFilter, kw, page],
  );
  reloadRef.current = reload;

  useEffect(() => {
    void reload();
  }, [reload]);

  const busy = items.some((i) => i.status === "uploading" || i.status === "merging" || i.status === "processing");
  useEffect(() => {
    if (!busy) return;
    const t = window.setInterval(() => void reload({ silent: true }), POLL_MS);
    return () => window.clearInterval(t);
  }, [busy, reload]);

  /* ---------------- 编辑弹窗 ---------------- */
  const [editing, setEditing] = useState<UploadItem | null>(null);
  const [form, setForm] = useState({ title: "", category: "", sort: "0", tagIds: [] as string[] });
  const [formErr, setFormErr] = useState("");
  const [formBusy, setFormBusy] = useState(false);

  const openEdit = (it: UploadItem) => {
    setEditing(it);
    setForm({ title: it.title, category: it.category, sort: String(it.sort), tagIds: it.tagIds });
    setFormErr("");
  };

  const submitEdit = async () => {
    if (!editing || formBusy) return;
    if (!form.title.trim()) {
      setFormErr("请填写标题");
      return;
    }
    setFormBusy(true);
    try {
      const updated = await post<UploadItem>("/admin/vod-upload/update", {
        id: editing.id,
        title: form.title.trim(),
        category: form.category.trim() || "电影",
        sort: Number(form.sort) || 0,
        tagIds: form.tagIds,
      });
      setItems((prev) => prev.map((x) => (x.id === updated.id ? updated : x)));
      setEditing(null);
      flash("已保存修改");
    } catch (e) {
      setFormErr(friendlyError(e));
    } finally {
      setFormBusy(false);
    }
  };

  const reprocess = async (it: UploadItem) => {
    try {
      await post("/admin/vod-upload/reprocess", { id: it.id });
      flash(`「${it.title}」已重新排队处理`);
      void reload({ silent: true });
    } catch (e) {
      setErr(friendlyError(e));
    }
  };

  const remove = async (it: UploadItem) => {
    if (!window.confirm(`确认删除「${it.title}」？服务器上的视频文件会一并删除，影视页不再显示，不可恢复。`)) return;
    try {
      await post("/admin/vod-upload/delete", { id: it.id });
      setSelected((prev) => prev.filter((x) => x !== it.id));
      flash("已删除");
      void reload({ silent: true });
    } catch (e) {
      setErr(friendlyError(e));
    }
  };

  const submitBatchDelete = async () => {
    if (batchBusy || selected.length === 0) return;
    setBatchBusy(true);
    try {
      const r = await post<{ removed: number }>("/admin/vod-upload/batch-delete", { ids: selected });
      flash(`已删除 ${r.removed} 个视频`);
      setSelected([]);
      setBatchOpen(false);
      void reload({ silent: true });
    } catch (e) {
      setErr(friendlyError(e));
      setBatchOpen(false);
    } finally {
      setBatchBusy(false);
    }
  };

  /* ---------------- 渲染 ---------------- */
  const queuedCount = queue.filter((it) => it.state === "queued").length;
  const selectedValid = selected.filter((id) => items.some((i) => i.id === id));
  const maxBytes = settings?.maxBytes ?? 0;
  const freeText =
    settings?.freeBytes === null || settings?.freeBytes === undefined
      ? ""
      : ` · 服务器剩余 ${formatSize(settings.freeBytes)}`;

  return (
    <div style={{ display: "grid", gap: 18 }}>
      {/* 说明条 */}
      <div
        className="card"
        style={{
          padding: "12px 18px",
          display: "flex",
          alignItems: "center",
          gap: 10,
          borderLeft: "3px solid var(--accent)",
        }}
      >
        <span style={{ fontSize: 18 }}>🎬</span>
        <span className="small">
          把本地视频传上来，后台自动处理成网页和 App 都能直接播放的格式，处理完成后出现在
          <strong>影视页</strong>（<strong>会员专享</strong>），用户按<strong>标签</strong>筛选观看。选多个文件就是批量上传；
          传到一半断了，重新选同一个文件会接着传。
        </span>
      </div>

      {settingsErr && <div className="alert alert-error">{settingsErr}</div>}
      {flashMsg && <div className="alert alert-success">{flashMsg}</div>}

      {/* 上传区 */}
      <div className="card" data-testid="vod-upload-card">
        <h3 style={{ marginTop: 0 }}>上传视频</h3>
        {!settings ? (
          <div className="muted small">{settingsErr ? "读取上传配置失败" : "读取上传配置…"}</div>
        ) : (
          <>
            <div
              role="button"
              tabIndex={0}
              aria-label="选择视频文件"
              onClick={() => fileRef.current?.click()}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  fileRef.current?.click();
                }
              }}
              onDragOver={(e) => {
                e.preventDefault();
                setDragOver(true);
              }}
              onDragLeave={() => setDragOver(false)}
              onDrop={(e) => {
                e.preventDefault();
                setDragOver(false);
                addFiles(e.dataTransfer.files);
              }}
              style={{
                border: `2px dashed ${dragOver ? "var(--accent)" : "var(--border)"}`,
                borderRadius: 12,
                background: dragOver ? "rgba(10,132,255,.08)" : "transparent",
                textAlign: "center",
                padding: "26px 16px",
                cursor: "pointer",
              }}
            >
              <div style={{ fontSize: 36 }}>⬆️</div>
              <p style={{ margin: "8px 0 4px", fontWeight: 600 }}>点击选择视频，或把文件拖到这里（可多选）</p>
              <p className="muted small" style={{ margin: 0 }}>
                支持 {settings.allowExts.join(" / ")}；单个最大 {formatSize(maxBytes)}
                {freeText}
              </p>
              <input
                ref={fileRef}
                type="file"
                multiple
                accept={[...settings.allowExts.map((e) => `.${e}`), "video/*"].join(",")}
                style={{ display: "none" }}
                data-testid="vod-file-input"
                onChange={(e) => {
                  if (e.target.files) addFiles(e.target.files);
                  e.target.value = "";
                }}
              />
            </div>

            {/* 本批次统一设置：每个文件开始传时取这里的值；入库后还能在列表里逐个改 */}
            <div style={{ display: "grid", gridTemplateColumns: "minmax(0, 1fr) 2fr", gap: 12, marginTop: 14 }}>
              <div className="field" style={{ margin: 0 }}>
                <label>分类（本批次统一，默认「电影」）</label>
                <input
                  className="input"
                  value={category}
                  maxLength={32}
                  placeholder="电影 / 电视剧 / 综艺…"
                  data-testid="vod-batch-category"
                  onChange={(e) => setCategory(e.target.value)}
                />
              </div>
              <div className="field" style={{ margin: 0 }}>
                <label>标签（本批次统一；用户在影视页按标签筛选，可不选）</label>
                <TagPicker
                  tags={tags}
                  selected={tagIds}
                  onChange={setTagIds}
                  onTagsChanged={onTagsChanged}
                />
              </div>
            </div>

            {queue.length > 0 && (
              <>
                <div className="flex wrap between" style={{ gap: 8, marginTop: 16, alignItems: "center" }}>
                  <span className="badge">
                    {queue.length} 个文件 · 待传 {queuedCount} · 已提交 {queue.filter((it) => it.state === "done").length}
                  </span>
                  <span className="flex" style={{ gap: 8 }}>
                    {running ? (
                      <button className="btn" onClick={pauseAll} data-testid="vod-pause-all">
                        ⏸ 全部暂停
                      </button>
                    ) : queuedCount > 0 ? (
                      <button className="btn btn-primary" onClick={() => void startAll()} data-testid="vod-start">
                        ▶ 开始上传（{queuedCount}）
                      </button>
                    ) : null}
                    {queue.some((it) => it.state === "done" || it.state === "failed") && (
                      <button className="btn" onClick={clearFinished}>
                        清空已完成 / 失败
                      </button>
                    )}
                  </span>
                </div>
                <div style={{ display: "grid", gap: 8, marginTop: 10 }} data-testid="vod-queue">
                  {queue.map((it) => {
                    const active = ACTIVE.has(it.state);
                    return (
                      <div
                        key={it.key}
                        className="card"
                        style={{ padding: "10px 14px" }}
                        data-testid="vod-queue-item"
                        data-state={it.state}
                      >
                        <div className="flex wrap" style={{ gap: 10, alignItems: "center" }}>
                          <div style={{ flex: 1, minWidth: 220 }}>
                            <input
                              className="input"
                              value={it.title}
                              maxLength={128}
                              placeholder="标题（默认文件名）"
                              aria-label="标题"
                              disabled={active}
                              onChange={(e) => patch(it.key, { title: e.target.value })}
                            />
                            <div className="small muted" style={{ marginTop: 4, wordBreak: "break-all" }}>
                              {it.file.name} · {formatSize(it.file.size)}
                              {it.resumed ? " · 接着上次续传" : ""}
                            </div>
                          </div>
                          <div style={{ width: 220, flexShrink: 0 }}>
                            <div className="small" style={{ marginBottom: it.progress > 0 && it.state !== "done" ? 4 : 0 }}>
                              {it.state === "queued" && "排队中"}
                              {it.state === "preparing" &&
                                (it.progress > 0 ? `正在校验文件 ${it.progress}%` : "正在校验文件…")}
                              {it.state === "uploading" && `上传中 ${it.progress}%`}
                              {it.state === "completing" && "正在提交…"}
                              {it.state === "paused" && `已暂停 ${it.progress}%`}
                              {it.state === "done" && "✓ 已提交，后台处理中（见下方视频库）"}
                              {it.state === "failed" && "✕ 上传失败"}
                            </div>
                            {(active || it.state === "paused") && <ProgressBar pct={it.progress} />}
                            {it.state === "failed" && (
                              <div className="small" style={{ color: "var(--danger, #e5484d)", wordBreak: "break-all" }}>
                                {it.error}
                              </div>
                            )}
                          </div>
                          <div className="flex" style={{ gap: 6, flexShrink: 0 }}>
                            {active && (
                              <button className="btn btn-sm" onClick={() => pauseOne(it.key)}>
                                暂停
                              </button>
                            )}
                            {it.state === "paused" && (
                              <button className="btn btn-sm btn-primary" onClick={() => resumeOne(it.key)}>
                                继续
                              </button>
                            )}
                            {it.state === "failed" && it.retryable && (
                              <button className="btn btn-sm btn-primary" onClick={() => retryOne(it.key)}>
                                重试
                              </button>
                            )}
                            <button className="btn btn-sm" onClick={() => void removeOne(it.key)}>
                              移除
                            </button>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </>
            )}
          </>
        )}
      </div>

      {/* 视频库 */}
      <div className="card">
        <div className="flex wrap between" style={{ gap: 10, alignItems: "center", marginBottom: 12 }}>
          <h3 style={{ margin: 0 }}>视频库</h3>
          <span className="flex wrap" style={{ gap: 8, alignItems: "center" }}>
            <select
              className="select"
              style={{ width: 130 }}
              value={statusFilter}
              aria-label="按状态筛选"
              data-testid="vod-filter-status"
              onChange={(e) => {
                setStatusFilter(e.target.value as UploadStatus | "");
                setPage(1);
              }}
            >
              {STATUS_OPTIONS.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </select>
            <select
              className="select"
              style={{ width: 130 }}
              value={tagFilter}
              aria-label="按标签筛选"
              data-testid="vod-filter-tag"
              onChange={(e) => {
                setTagFilter(e.target.value);
                setPage(1);
              }}
            >
              <option value="">全部标签</option>
              {tags.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.name}
                </option>
              ))}
            </select>
            <input
              className="input"
              style={{ width: 180 }}
              value={kwDraft}
              maxLength={64}
              placeholder="搜索标题 / 文件名"
              aria-label="搜索"
              onChange={(e) => setKwDraft(e.target.value)}
            />
            {busy && <span className="muted small">自动刷新中…</span>}
            <button className="btn btn-sm" onClick={() => void reload()}>
              刷新
            </button>
            {selectedValid.length > 0 && (
              <button className="btn btn-sm btn-danger" onClick={() => setBatchOpen(true)}>
                批量删除（{selectedValid.length}）
              </button>
            )}
          </span>
        </div>

        {err && <div className="alert alert-error">{err}</div>}

        {loading ? (
          <div className="empty">加载中…</div>
        ) : items.length === 0 ? (
          <div className="empty" style={{ padding: "36px 0" }}>
            {statusFilter || tagFilter || kw ? "没有符合条件的视频" : "还没有上传过视频：在上面选文件开始"}
          </div>
        ) : (
          <>
            <div style={{ display: "grid", gap: 10 }} data-testid="vod-library">
              {items.map((it) => {
                const meta = [
                  it.size > 0 ? formatSize(it.size) : "",
                  formatDuration(it.durationMs),
                  it.width && it.height ? `${it.width}×${it.height}` : "",
                  it.transcoded ? "已转码" : "",
                  it.category,
                  it.createdAt ? new Date(it.createdAt).toLocaleString("zh-CN", { hour12: false }) : "",
                  it.playCount > 0 ? `▶ ${it.playCount}` : "",
                ].filter(Boolean);
                const tagText = tagNamesOf(tags, it.tagIds);
                return (
                  <div key={it.id} className="card" style={{ padding: "10px 14px" }} data-testid="vod-item" data-status={it.status}>
                    <div className="flex wrap" style={{ gap: 10, alignItems: "center" }}>
                      <input
                        type="checkbox"
                        aria-label={`勾选 ${it.title}`}
                        style={{ flexShrink: 0 }}
                        checked={selected.includes(it.id)}
                        onChange={(e) =>
                          setSelected((prev) => (e.target.checked ? [...prev, it.id] : prev.filter((x) => x !== it.id)))
                        }
                      />
                      <div
                        style={{
                          width: 88,
                          aspectRatio: "16 / 9",
                          borderRadius: 6,
                          overflow: "hidden",
                          background: "#111827",
                          flexShrink: 0,
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "center",
                          fontSize: 20,
                        }}
                      >
                        {it.cover ? (
                          <img src={it.cover} alt="" style={{ width: "100%", height: "100%", objectFit: "cover" }} />
                        ) : (
                          <span>🎞️</span>
                        )}
                      </div>
                      <div style={{ flex: 1, minWidth: 200 }}>
                        <div className="flex wrap" style={{ gap: 8, alignItems: "center" }}>
                          <b style={{ fontSize: 14, wordBreak: "break-all" }}>{it.title}</b>
                          {tagText && <span className="muted small">🏷 {tagText}</span>}
                        </div>
                        <div className="small muted" style={{ marginTop: 4, wordBreak: "break-all" }}>
                          {it.fileName}
                          {meta.length > 0 ? ` · ${meta.join(" · ")}` : ""}
                        </div>
                      </div>
                      <div style={{ width: 220, flexShrink: 0 }}>
                        <span
                          className={
                            it.status === "ready" ? "badge badge-ok" : it.status === "failed" ? "badge badge-live" : "badge"
                          }
                        >
                          {statusText(it)}
                        </span>
                        {(it.status === "uploading" || it.status === "processing") && it.progress !== null && (
                          <div style={{ marginTop: 6 }}>
                            <ProgressBar pct={it.progress} />
                          </div>
                        )}
                        {it.status === "failed" && it.error && (
                          <div className="small" style={{ marginTop: 4, color: "var(--danger, #e5484d)", wordBreak: "break-all" }}>
                            {it.error}
                          </div>
                        )}
                      </div>
                      <div className="flex" style={{ gap: 6, flexShrink: 0 }}>
                        {it.status === "ready" && it.vodId && (
                          <a className="btn btn-sm" href={`/vod?play=${encodeURIComponent(it.vodId)}`} target="_blank" rel="noreferrer" title="在影视页打开（新标签页）">
                            预览
                          </a>
                        )}
                        {it.status === "failed" && (
                          <button className="btn btn-sm btn-primary" onClick={() => void reprocess(it)}>
                            重试
                          </button>
                        )}
                        <button className="btn btn-sm" onClick={() => openEdit(it)}>
                          编辑
                        </button>
                        <button className="btn btn-sm btn-danger" onClick={() => void remove(it)}>
                          删除
                        </button>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
            <div className="flex wrap between" style={{ gap: 8, marginTop: 12, alignItems: "center" }}>
              <span className="muted small">
                共 {total} 条 · 第 {page} / {Math.max(1, Math.ceil(total / PAGE_SIZE))} 页
              </span>
              <span className="flex" style={{ gap: 8 }}>
                <button className="btn btn-sm" disabled={page <= 1} onClick={() => setPage((p) => Math.max(1, p - 1))}>
                  上一页
                </button>
                <button
                  className="btn btn-sm"
                  disabled={page >= Math.ceil(total / PAGE_SIZE)}
                  onClick={() => setPage((p) => p + 1)}
                >
                  下一页
                </button>
              </span>
            </div>
          </>
        )}
      </div>

      {/* 编辑弹窗：标题 / 分类 / 排序 / 标签（入库前改上传记录，入库后改影视条目） */}
      {editing && (
        <Modal title="编辑视频" onClose={() => setEditing(null)} width={480}>
          {formErr && <div className="alert alert-error">{formErr}</div>}
          <div className="field">
            <label>标题 *</label>
            <input
              className="input"
              value={form.title}
              maxLength={128}
              data-testid="vod-edit-title"
              onChange={(e) => setForm({ ...form, title: e.target.value })}
            />
          </div>
          <div style={{ display: "flex", gap: 12 }}>
            <div className="field" style={{ flex: 1 }}>
              <label>分类</label>
              <input
                className="input"
                value={form.category}
                maxLength={32}
                placeholder="电影 / 电视剧 / 综艺…"
                onChange={(e) => setForm({ ...form, category: e.target.value })}
              />
            </div>
            <div className="field" style={{ width: 130 }}>
              <label>排序（小的在前）</label>
              <input
                className="input"
                type="number"
                value={form.sort}
                onChange={(e) => setForm({ ...form, sort: e.target.value })}
              />
            </div>
          </div>
          <div className="field">
            <label>所属标签（可多选，可不选）</label>
            <TagPicker
              tags={tags}
              selected={form.tagIds}
              onChange={(ids) => setForm({ ...form, tagIds: ids })}
              disabled={formBusy}
              onTagsChanged={onTagsChanged}
            />
          </div>
          <div className="flex" style={{ gap: 10, marginTop: 4 }}>
            <button className="btn btn-primary" disabled={formBusy} onClick={() => void submitEdit()}>
              {formBusy ? "保存中…" : "保存修改"}
            </button>
            <button className="btn" onClick={() => setEditing(null)}>
              取消
            </button>
          </div>
        </Modal>
      )}

      {/* 批量删除二次确认 */}
      {batchOpen && (
        <Modal title="确认批量删除" onClose={() => setBatchOpen(false)} width={420}>
          <p style={{ margin: "0 0 12px", lineHeight: 1.8 }}>
            确认删除已勾选的 <strong>{selectedValid.length} 个视频</strong>？
          </p>
          <p className="muted small" style={{ margin: "0 0 16px", lineHeight: 1.8 }}>
            服务器上的视频文件会一并删除，影视页不再显示；还在上传 / 处理中的会先停止。操作写入操作日志，不可恢复。
          </p>
          <div className="flex" style={{ gap: 10 }}>
            <button className="btn btn-danger" disabled={batchBusy} onClick={() => void submitBatchDelete()}>
              {batchBusy ? "删除中…" : `确认删除 ${selectedValid.length} 个`}
            </button>
            <button className="btn" onClick={() => setBatchOpen(false)}>
              取消
            </button>
          </div>
        </Modal>
      )}
    </div>
  );
}
