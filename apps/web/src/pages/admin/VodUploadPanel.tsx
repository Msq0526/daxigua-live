import { useCallback, useEffect, useRef, useState } from "react";
import Modal from "../../components/Modal";
import TagPicker, { tagNamesOf, type TagRow } from "../../components/TagPicker";
import { ApiError, get, post } from "../../lib/api";
import VodAuditEventView from "./VodAuditEventView";
import VodDedupModal from "./VodDedupModal";
import VodLocalImportModal from "./VodLocalImportModal";
import type { VodAuditItem } from "./vod-audit-labels";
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
 * 视频库（独立页面 /admin/videos 的视频列表）：把本地视频传到本站，后台处理完成后进影视库（会员专享，按标签筛选）。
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
  updatedAt: number;
  uploadedBy: string | null;
  uploaderName: string;
  uploaderUsername: string;
  sourceType: "web" | "local_import";
  sourcePath: string | null;
  sha256: string | null;
  ext: string;
  mime: string | null;
  vcodec: string | null;
  acodec: string | null;
}

/** 上传队列里的一行（刷新后 file 会变成 null，等用户重新选择同一个文件继续） */
interface QueueItem {
  key: string;
  file: File | null;
  fileName: string;
  fileSize: number;
  lastModified: number;
  title: string;
  state:
    | "queued"
    | "preparing"
    | "uploading"
    | "completing"
    | "paused"
    | "failed"
    | "done"
    /** 页面刷新后恢复的未完成任务：等待重新选择本地文件继续 */
    | "needs_file";
  /** 0-100 */
  progress: number;
  error: string;
  uploadId: string;
  /** 这次是接着上回传的（服务端已有部分分片） */
  resumed: boolean;
  /** 校验没过（格式 / 大小）的不给重试：再试也是一样的结果 */
  retryable: boolean;
  /** 刷新后恢复、且服务端已有 uploadId：重新选文件后直接按会话续传，不重新算哈希 */
  pendingResume: boolean;
}

/** 正在传的状态：按钮显示「暂停」 */
const ACTIVE = new Set<QueueItem["state"]>(["queued", "preparing", "uploading", "completing"]);

const QUEUE_KEY = "dxg.vodUploadQueue.v1";
const BATCH_KEY = "dxg.vodUploadBatch.v1";

function loadSavedQueue(): QueueItem[] {
  try {
    const raw = localStorage.getItem(QUEUE_KEY);
    if (!raw) return [];
    const arr = JSON.parse(raw) as Array<Record<string, unknown>>;
    if (!Array.isArray(arr)) return [];
    return arr
      .filter((x) => x && typeof x === "object")
      .map((x, i) => {
        const uploadId = String(x.uploadId ?? "");
        return {
          key: String(x.key ?? `restored_${i}`),
          file: null,
          fileName: String(x.fileName ?? ""),
          fileSize: Number(x.fileSize ?? 0) || 0,
          lastModified: Number(x.lastModified ?? 0) || 0,
          title: String(x.title ?? ""),
          state: "needs_file" as const,
          progress: Number(x.progress ?? 0) || 0,
          error: "",
          uploadId,
          resumed: !!x.resumed,
          retryable: true,
          pendingResume: !!uploadId,
        };
      })
      .filter((x) => x.fileName && x.fileSize > 0);
  } catch {
    return [];
  }
}

function loadSavedBatch(): { category: string; tagIds: string[] } {
  try {
    const raw = localStorage.getItem(BATCH_KEY);
    if (!raw) return { category: "电影", tagIds: [] };
    const b = JSON.parse(raw) as { category?: unknown; tagIds?: unknown };
    return {
      category: typeof b.category === "string" && b.category.trim() ? b.category : "电影",
      tagIds: Array.isArray(b.tagIds) ? b.tagIds.map(String).filter(Boolean) : [],
    };
  } catch {
    return { category: "电影", tagIds: [] };
  }
}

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

const fmtTime = (ts: number) => (ts ? new Date(ts).toLocaleString("zh-CN", { hour12: false }) : "—");
const sourceText = (t: UploadItem["sourceType"]) => (t === "local_import" ? "服务器导入" : "网页上传");
const uploaderText = (it: UploadItem) =>
  it.uploaderName || it.uploaderUsername || it.uploadedBy || "—";
const statusLabel = (s: UploadStatus) => STATUS_OPTIONS.find((o) => o.value === s)?.label ?? s;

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
  const initialQueueRef = useRef<QueueItem[] | null>(null);
  if (initialQueueRef.current === null) initialQueueRef.current = loadSavedQueue();
  const queueRef = useRef<QueueItem[]>(initialQueueRef.current);
  const [queue, setQueue] = useState<QueueItem[]>(initialQueueRef.current);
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

  // 本批次的分类 / 标签：每个文件开始传的时候取当时的值（刷新后从本地存储恢复）
  const savedBatchRef = useRef<{ category: string; tagIds: string[] } | null>(null);
  if (savedBatchRef.current === null) savedBatchRef.current = loadSavedBatch();
  const [category, setCategory] = useState(savedBatchRef.current.category);
  const [tagIds, setTagIds] = useState<string[]>(savedBatchRef.current.tagIds);
  const batchRef = useRef({ category, tagIds });
  batchRef.current = { category: category.trim() || "电影", tagIds };
  useEffect(() => {
    try {
      localStorage.setItem(
        BATCH_KEY,
        JSON.stringify({ category: category.trim() || "电影", tagIds }),
      );
    } catch {
      /* 本地存储不可用时忽略 */
    }
  }, [category, tagIds]);

  const persistQueue = useCallback((list: QueueItem[]) => {
    try {
      const saved = list
        .filter((it) => it.state !== "done" && it.state !== "failed")
        .map((it) => ({
          key: it.key,
          title: it.title,
          fileName: it.fileName,
          fileSize: it.fileSize,
          lastModified: it.lastModified,
          state: it.state,
          progress: it.progress,
          uploadId: it.uploadId,
          resumed: it.resumed,
        }));
      if (saved.length > 0) localStorage.setItem(QUEUE_KEY, JSON.stringify(saved));
      else localStorage.removeItem(QUEUE_KEY);
    } catch {
      /* 本地存储不可用时忽略 */
    }
  }, []);

  const commit = useCallback(
    (next: QueueItem[], persist = true) => {
      queueRef.current = next;
      setQueue(next);
      if (persist) persistQueue(next);
    },
    [persistQueue],
  );
  const patch = useCallback(
    (key: string, p: Partial<QueueItem>, persist = true) => {
      commit(
        queueRef.current.map((it) => (it.key === key ? { ...it, ...p } : it)),
        persist,
      );
    },
    [commit],
  );
  // 列表的刷新函数（下面才定义）：上传完一个就刷一次列表
  const reloadRef = useRef<(opts?: { silent?: boolean }) => Promise<void>>(async () => undefined);

  const startAllRef = useRef<() => Promise<void>>(async () => undefined);

  const addFiles = (files: FileList | File[]) => {
    if (!settings) return;
    const picked = Array.from(files);
    if (picked.length === 0) return;
    const next = [...queueRef.current];
    const added: QueueItem[] = [];
    let matched = 0;
    for (const file of picked) {
      // 先尝试匹配「刷新后等待重新选择」的条目：同名同大小（lastModified 相同优先）
      let idx = next.findIndex(
        (it) =>
          it.state === "needs_file" &&
          it.fileName === file.name &&
          it.fileSize === file.size &&
          (it.lastModified === file.lastModified || it.lastModified === 0),
      );
      if (idx < 0) {
        const sameNameSize = next
          .map((it, i) => ({ it, i }))
          .filter(
            (x) =>
              x.it.state === "needs_file" &&
              x.it.fileName === file.name &&
              x.it.fileSize === file.size,
          );
        // 同名同大小只有一个待续传条目时才按它续传，避免选错
        if (sameNameSize.length === 1) idx = sameNameSize[0]!.i;
      }
      if (idx >= 0) {
        const old = next[idx]!;
        next[idx] = {
          ...old,
          file,
          state: "queued",
          error: "",
          retryable: true,
          progress: old.uploadId ? old.progress : 0,
        };
        matched += 1;
        continue;
      }
      const problem = validatePick(file, settings);
      added.push({
        key: `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`,
        file,
        fileName: file.name,
        fileSize: file.size,
        lastModified: file.lastModified,
        title: titleOfFile(file.name),
        state: problem ? "failed" : "queued",
        progress: 0,
        error: problem,
        uploadId: "",
        resumed: false,
        retryable: !problem,
        pendingResume: false,
      });
    }
    commit([...next, ...added]);
    if (matched > 0) {
      flash(`已重新选中 ${matched} 个未完成文件，接着上次进度继续`);
      window.setTimeout(() => void startAllRef.current(), 50);
    }
    const bad = added.filter((it) => it.error).length;
    if (bad > 0) flash(`已添加 ${added.length} 个文件，其中 ${bad} 个不能上传（见列表里的原因）`);
  };

  const uploadOne = useCallback(
    async (it: QueueItem) => {
      const settings = settingsRef.current;
      if (!settings) return;
      const file = it.file;
      const displayName = it.title.trim() || titleOfFile(it.fileName || file?.name || "视频");
      if (!file) {
        patch(it.key, { state: "failed", error: "刷新后需要重新选择原来的本地文件才能继续" });
        return;
      }
      const batch = batchRef.current;
      const uploader = new VodUploader(
        file,
        { title: displayName, category: batch.category, tagIds: batch.tagIds },
        {
          onStage: (s) =>
            patch(it.key, { state: s, error: "", ...(s === "uploading" ? { progress: 0 } : {}) }),
          onHashProgress: (done, total) => {
            const pct = total > 0 ? Math.floor((done / total) * 100) : 100;
            const cur = queueRef.current.find((x) => x.key === it.key);
            if (cur && cur.progress !== pct) patch(it.key, { progress: pct }, false);
          },
          onProgress: (sent, total) => {
            const pct = total > 0 ? Math.floor((sent / total) * 100) : 100;
            const cur = queueRef.current.find((x) => x.key === it.key);
            if (cur && cur.progress !== pct) patch(it.key, { progress: pct }, false);
          },
          onInit: (info) =>
            patch(it.key, { uploadId: info.uploadId, resumed: info.resumed, progress: 0 }),
        },
      );
      uploaders.current.set(it.key, uploader);
      try {
        if (it.pendingResume && it.uploadId) {
          try {
            await uploader.resume(it.uploadId, settings);
          } catch (e) {
            if (e instanceof UploadPaused) throw e;
            if (e instanceof ApiError && e.code === 404) {
              // 服务端会话已不在（过期清理 / 被删除）：按新上传走一遍（会重新算哈希查重）
              await uploader.start(settings);
            } else if (e instanceof ApiError && e.code === 409 && e.message.includes("视频库")) {
              // 其实已经在后台处理或完成了，不需要再传
              patch(it.key, { state: "done", progress: 100 });
              flash(`「${displayName}」已在后台处理或完成，可在下方视频库查看`);
              void reloadRef.current({ silent: true });
              return;
            } else {
              throw e;
            }
          }
        } else {
          await uploader.start(settings);
        }
        patch(it.key, { state: "done", progress: 100 });
        flash(`「${displayName}」已上传，后台开始处理`);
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
  startAllRef.current = startAll;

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
  const [categoryFilter, setCategoryFilter] = useState("");
  const [uploaderFilter, setUploaderFilter] = useState("");
  const [sourceFilter, setSourceFilter] = useState<"" | "web" | "local_import">("");
  const [categories, setCategories] = useState<string[]>([]);
  const [uploaderOptions, setUploaderOptions] = useState<Array<{ id: string; name: string; username: string }>>([]);
  const [dedupOpen, setDedupOpen] = useState(false);
  const [localImportOpen, setLocalImportOpen] = useState(false);
  const [detailItem, setDetailItem] = useState<UploadItem | null>(null);
  const [detailEvents, setDetailEvents] = useState<VodAuditItem[]>([]);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailErr, setDetailErr] = useState("");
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
      if (categoryFilter) qs.set("category", categoryFilter);
      if (uploaderFilter) qs.set("uploader", uploaderFilter);
      if (sourceFilter) qs.set("source", sourceFilter);
      if (kw) qs.set("kw", kw);
      qs.set("page", String(page));
      qs.set("pageSize", String(PAGE_SIZE));
      try {
        const r = await get<{
          total: number;
          items: UploadItem[];
          categories?: string[];
          uploaders?: Array<{ id: string; name: string; username: string }>;
        }>(`/admin/vod-upload/list?${qs.toString()}`);
        setItems(r.items);
        setTotal(r.total);
        if (Array.isArray(r.categories)) setCategories(r.categories);
        if (Array.isArray(r.uploaders)) setUploaderOptions(r.uploaders);
        setErr("");
        // 当前页被删空了就往前翻一页
        if (r.items.length === 0 && r.total > 0 && page > 1) setPage(Math.ceil(r.total / PAGE_SIZE));
      } catch (e) {
        if (!opts?.silent) setErr(friendlyError(e));
      } finally {
        setLoading(false);
      }
    },
    [statusFilter, tagFilter, categoryFilter, uploaderFilter, sourceFilter, kw, page],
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

  const openDetail = async (it: UploadItem) => {
    setDetailItem(it);
    setDetailEvents([]);
    setDetailErr("");
    setDetailLoading(true);
    try {
      const r = await get<{ items: VodAuditItem[] }>(
        `/admin/vod-upload/audit?uploadId=${encodeURIComponent(it.id)}&pageSize=100`,
      );
      setDetailEvents(Array.isArray(r.items) ? r.items : []);
    } catch (e) {
      setDetailErr(friendlyError(e));
    } finally {
      setDetailLoading(false);
    }
  };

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
  const needsFileCount = queue.filter((it) => it.state === "needs_file").length;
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
        <div className="flex wrap between" style={{ gap: 8, alignItems: "center", marginBottom: 10 }}>
          <h3 style={{ margin: 0 }}>上传视频</h3>
          <button
            className="btn btn-sm"
            disabled={!settings}
            data-testid="vod-local-import-open"
            title="从服务器项目目录 import/ 中选择文件或目录导入视频库"
            onClick={() => setLocalImportOpen(true)}
          >
            从服务器导入
          </button>
        </div>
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

            {needsFileCount > 0 && (
              <div
                className="alert"
                style={{ marginTop: 14, display: "flex", flexWrap: "wrap", gap: 10, alignItems: "center", justifyContent: "space-between" }}
                data-testid="vod-restore-banner"
              >
                <span className="small">
                  🔄 页面刷新后，浏览器不能直接读取上次选中的本地文件：点右侧按钮
                  <b>重新选择原来的文件</b>即可接着传（服务器已收到的分片不会重传，也不用重新校验整个文件；已完成的上传仍在下方视频库）。
                </span>
                <button className="btn btn-sm btn-primary" onClick={() => fileRef.current?.click()}>
                  重新选择文件继续（{needsFileCount}）
                </button>
              </div>
            )}

            {queue.length > 0 && (
              <>
                <div className="flex wrap between" style={{ gap: 8, marginTop: 16, alignItems: "center" }}>
                  <span className="badge">
                    {queue.length} 个文件 · 待传 {queuedCount}
                    {needsFileCount > 0 ? ` · 待续传 ${needsFileCount}` : ""} · 已提交{" "}
                    {queue.filter((it) => it.state === "done").length}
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
                              {it.file?.name ?? it.fileName} · {formatSize(it.fileSize || it.file?.size || 0)}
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
                              {it.state === "needs_file" &&
                                (it.uploadId
                                  ? `刷新后待继续${it.progress > 0 ? `（已传 ${it.progress}%）` : ""}`
                                  : "刷新后待重新选择文件")}
                              {it.state === "done" && "✓ 已提交，后台处理中（见下方视频库）"}
                              {it.state === "failed" && "✕ 上传失败"}
                            </div>
                            {(active || it.state === "paused" || (it.state === "needs_file" && it.progress > 0)) && (
                              <ProgressBar pct={it.progress} />
                            )}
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
          <h3 style={{ margin: 0 }}>视频列表</h3>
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
            <select
              className="select"
              style={{ width: 130 }}
              value={categoryFilter}
              aria-label="按分类筛选"
              data-testid="vod-filter-category"
              onChange={(e) => {
                setCategoryFilter(e.target.value);
                setPage(1);
              }}
            >
              <option value="">全部分类</option>
              {categories.map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </select>
            <select
              className="select"
              style={{ width: 140 }}
              value={uploaderFilter}
              aria-label="按上传人筛选"
              data-testid="vod-filter-uploader"
              onChange={(e) => {
                setUploaderFilter(e.target.value);
                setPage(1);
              }}
            >
              <option value="">全部上传人</option>
              {uploaderOptions.map((u) => (
                <option key={u.id} value={u.id}>
                  {u.name || u.username || u.id}
                  {u.username && u.name && u.name !== u.username ? `（@${u.username}）` : ""}
                </option>
              ))}
            </select>
            <select
              className="select"
              style={{ width: 120 }}
              value={sourceFilter}
              aria-label="按上传来源筛选"
              data-testid="vod-filter-source"
              onChange={(e) => {
                setSourceFilter(e.target.value as "" | "web" | "local_import");
                setPage(1);
              }}
            >
              <option value="">全部来源</option>
              <option value="web">网页上传</option>
              <option value="local_import">服务器导入</option>
            </select>
            <input
              className="input"
              style={{ width: 190 }}
              value={kwDraft}
              maxLength={64}
              placeholder="搜索标题 / 文件名 / 分类"
              aria-label="搜索"
              data-testid="vod-search"
              onChange={(e) => setKwDraft(e.target.value)}
            />
            <button
              className="btn btn-sm"
              onClick={() => setDedupOpen(true)}
              data-testid="vod-dedup-open"
              title="按本地文件 SHA-256 扫描并清理重复视频"
            >
              🔍 查重清理
            </button>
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
            {statusFilter || tagFilter || categoryFilter || uploaderFilter || sourceFilter || kw
              ? "没有符合条件的视频"
              : "还没有上传过视频：在上面选文件开始，或点「从服务器导入」"}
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
                        <div className="small muted" style={{ marginTop: 2, wordBreak: "break-all" }}>
                          上传者：{uploaderText(it)}
                          {it.uploaderName && it.uploaderUsername && it.uploaderName !== it.uploaderUsername
                            ? `（@${it.uploaderUsername}）`
                            : ""}
                          {" · "}来源：{sourceText(it.sourceType)}
                          {" · "}上传于 {fmtTime(it.createdAt)}
                          {it.updatedAt && it.updatedAt !== it.createdAt
                            ? ` · 更新于 ${fmtTime(it.updatedAt)}`
                            : ""}
                          {it.sourceType === "local_import" && it.sourcePath
                            ? ` · 路径：${it.sourcePath}`
                            : ""}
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
                        <button className="btn btn-sm" onClick={() => void openDetail(it)} data-testid="vod-detail-open">
                          详情
                        </button>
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

      {dedupOpen && (
        <VodDedupModal
          onClose={() => setDedupOpen(false)}
          onDone={() => void reload({ silent: true })}
        />
      )}

      {localImportOpen && settings && (
        <VodLocalImportModal
          settings={settings}
          category={category.trim() || "电影"}
          tagIds={tagIds}
          onClose={() => setLocalImportOpen(false)}
          onDone={() => {
            flash("已提交服务器导入任务，后台处理中");
            if (page !== 1) setPage(1);
            else void reload({ silent: true });
          }}
        />
      )}

      {detailItem && (
        <Modal title="视频详情" onClose={() => setDetailItem(null)} width={760}>
          <div
            className="small"
            style={{ display: "grid", gridTemplateColumns: "110px minmax(0, 1fr)", gap: "7px 12px" }}
            data-testid="vod-detail-info"
          >
            {(
              [
                ["标题", detailItem.title],
                [
                  "状态",
                  statusLabel(detailItem.status) + (detailItem.error ? `（${detailItem.error}）` : ""),
                ],
                ["分类", detailItem.category || "—"],
                ["标签", tagNamesOf(tags, detailItem.tagIds) || "未设置"],
                [
                  "上传者",
                  `${uploaderText(detailItem)}${
                    detailItem.uploaderName &&
                    detailItem.uploaderUsername &&
                    detailItem.uploaderName !== detailItem.uploaderUsername
                      ? `（@${detailItem.uploaderUsername}）`
                      : ""
                  }${detailItem.uploadedBy ? ` · ID：${detailItem.uploadedBy}` : ""}`,
                ],
                [
                  "来源",
                  sourceText(detailItem.sourceType) +
                    (detailItem.sourceType === "local_import" && detailItem.sourcePath
                      ? ` · ${detailItem.sourcePath}`
                      : ""),
                ],
                ["上传时间", fmtTime(detailItem.createdAt)],
                ["最近更新", fmtTime(detailItem.updatedAt)],
                ["原文件", `${detailItem.fileName} · ${formatSize(detailItem.size)}`],
                ["成品", detailItem.fileSize ? formatSize(detailItem.fileSize) : "—"],
                ["时长", formatDuration(detailItem.durationMs) || "—"],
                [
                  "分辨率",
                  detailItem.width && detailItem.height
                    ? `${detailItem.width}×${detailItem.height}`
                    : "—",
                ],
                [
                  "编码",
                  [detailItem.vcodec, detailItem.acodec].filter(Boolean).join(" / ") || "—",
                ],
                ["是否转码", detailItem.transcoded ? "是" : "否"],
                ["播放次数", String(detailItem.playCount ?? 0)],
                ["SHA-256", detailItem.sha256 || "—"],
                ["上传 ID", detailItem.id],
                ["影视 ID", detailItem.vodId || "—"],
              ] as Array<[string, string]>
            ).map(([label, value]) => (
              <div key={label} style={{ display: "contents" }}>
                <div className="muted">{label}</div>
                <div style={{ wordBreak: "break-all" }}>{value}</div>
              </div>
            ))}
          </div>

          <h4 style={{ margin: "16px 0 8px" }}>审计时间线</h4>
          {detailLoading ? (
            <div className="empty" style={{ padding: "16px 0" }}>
              正在读取审计记录…
            </div>
          ) : detailErr ? (
            <div className="alert alert-error">{detailErr}</div>
          ) : detailEvents.length === 0 ? (
            <div className="muted small">暂无审计记录</div>
          ) : (
            <div style={{ display: "grid", gap: 8 }} data-testid="vod-detail-timeline">
              {detailEvents.map((ev) => (
                <VodAuditEventView key={ev.id} event={ev} compact />
              ))}
            </div>
          )}
          <div className="flex" style={{ gap: 8, marginTop: 14 }}>
            <button className="btn btn-primary" style={{ marginLeft: "auto" }} onClick={() => setDetailItem(null)}>
              关闭
            </button>
          </div>
        </Modal>
      )}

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
