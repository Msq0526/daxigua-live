import { API_BASE, ApiError, get, post } from "./api";
import { sha256FileInWorker } from "./sha256";

/**
 * 后台上传视频（视频库）的浏览器端：把本地文件切片逐个传给服务端。
 * 一片 8MB，远低于反向代理的请求体上限；中断后重选同一个文件，服务端回报已收到的分片，只补缺的。
 * 开始传之前先边读边算 SHA-256（不占内存），把哈希随 init 报给服务端查重——已经上传过的视频
 * 会在 init 直接被拒（409），一个分片都不会发出去。
 */

/** 服务端配置（GET /admin/vod-upload/config） */
export interface VodUploadSettings {
  maxBytes: number;
  chunkSize: number;
  allowExts: string[];
  policy: "auto" | "off";
  freeBytes: number | null;
}

export type UploadStage = "preparing" | "uploading" | "completing" | "done" | "paused" | "failed";

export interface VodUploaderCallbacks {
  onStage?: (stage: UploadStage) => void;
  /** 上传前算哈希的进度（已读字节 / 文件总字节） */
  onHashProgress?: (doneBytes: number, totalBytes: number) => void;
  /** 已确认收到的字节数 / 文件总字节 */
  onProgress?: (sentBytes: number, totalBytes: number) => void;
  /** 上传会话已建立（续传时 resumed = true） */
  onInit?: (info: { uploadId: string; resumed: boolean }) => void;
}

/** 用户点了暂停（不是出错） */
export class UploadPaused extends Error {
  constructor() {
    super("已暂停");
    this.name = "UploadPaused";
  }
}

export async function fetchVodUploadSettings(): Promise<VodUploadSettings> {
  return get<VodUploadSettings>("/admin/vod-upload/config");
}

/* ---------------- 纯函数（配单测） ---------------- */

/** 一片在文件里的起止（end 不含），按 8MB 依次排；空文件返回空 */
export function planChunks(fileSize: number, chunkSize: number): { index: number; start: number; end: number }[] {
  const size = Math.max(1, Math.floor(chunkSize));
  const total = Math.ceil(Math.max(0, fileSize) / size);
  const out: { index: number; start: number; end: number }[] = [];
  for (let index = 0; index < total; index++) {
    const start = index * size;
    out.push({ index, start, end: Math.min(fileSize, start + size) });
  }
  return out;
}

/** 还缺哪些片（升序）：服务端回报已收到的序号，越界的序号忽略 */
export function missingIndexes(received: number[], totalChunks: number): number[] {
  const have = new Set(received);
  const out: number[] = [];
  for (let i = 0; i < totalChunks; i++) if (!have.has(i)) out.push(i);
  return out;
}

/** 扩展名（小写、不带点）；没有扩展名返回空串 */
export function extOf(fileName: string): string {
  const name = fileName.split(/[\\/]/).pop() ?? "";
  const dot = name.lastIndexOf(".");
  return dot <= 0 || dot === name.length - 1 ? "" : name.slice(dot + 1).toLowerCase();
}

export function isAllowedVideo(fileName: string, allowExts: string[]): boolean {
  const ext = extOf(fileName);
  return !!ext && allowExts.map((e) => e.toLowerCase()).includes(ext);
}

export function formatSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0B";
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024 / 1024).toFixed(1)}GB`;
  if (bytes >= 1024 * 1024) return `${Math.round(bytes / 1024 / 1024)}MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)}KB`;
  return `${bytes}B`;
}

/** 选文件时就拦下不能传的：返回原因，能传返回空串 */
export function validatePick(
  file: { name: string; size: number },
  settings: Pick<VodUploadSettings, "maxBytes" | "allowExts">,
): string {
  const ext = extOf(file.name);
  if (!isAllowedVideo(file.name, settings.allowExts)) {
    return `不支持的格式${ext ? ` .${ext}` : ""}（可上传 ${settings.allowExts.join(" / ")}）`;
  }
  if (!Number.isFinite(file.size) || file.size <= 0) return "文件是空的";
  if (file.size > settings.maxBytes) {
    return `超过单个上限 ${formatSize(settings.maxBytes)}（这个文件 ${formatSize(file.size)}）`;
  }
  return "";
}

/** 这次的失败值不值得再试：网络中断、限流、服务端临时故障可以；参数不对 / 任务没了不行 */
export function shouldRetry(err: unknown): boolean {
  if (!(err instanceof ApiError)) return false;
  // 业务错误码（2002 参数不对、1001 封禁…）虽然数值也在 500 以上，但重试没有意义
  return err.code === 0 || err.code === 408 || err.code === 429 || err.code === 4001 || err.code === 5000 || (err.code >= 500 && err.code < 600);
}

/* ---------------- 传输 ---------------- */

/** 传一片：请求体就是这一片的二进制。中断（暂停）与网络错误分开报 */
function putChunk(
  uploadId: string,
  index: number,
  blob: Blob,
  signal: AbortSignal,
  onLoaded: (bytes: number) => void,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    const onAbort = () => xhr.abort();
    signal.addEventListener("abort", onAbort, { once: true });
    const done = () => signal.removeEventListener("abort", onAbort);
    xhr.open(
      "PUT",
      `${API_BASE}/api/admin/vod-upload/chunk?uploadId=${encodeURIComponent(uploadId)}&index=${index}`,
    );
    xhr.withCredentials = true;
    xhr.setRequestHeader("Content-Type", "application/octet-stream");
    // 一片最多给 5 分钟（弱网 8MB 也要几分钟），卡死不至于一直挂着
    xhr.timeout = 300_000;
    xhr.upload.onprogress = (ev) => {
      if (ev.lengthComputable) onLoaded(ev.loaded);
    };
    xhr.onload = () => {
      done();
      let body: { code?: number; message?: string };
      try {
        body = JSON.parse(xhr.responseText) as { code?: number; message?: string };
      } catch {
        reject(new ApiError(xhr.status || 0, "网络错误"));
        return;
      }
      const ok = xhr.status >= 200 && xhr.status < 300 && (body.code === undefined || body.code === 0);
      if (ok) resolve();
      else reject(new ApiError(body.code || xhr.status, body.message ?? "请求失败"));
    };
    xhr.onerror = () => {
      done();
      if (signal.aborted) reject(new UploadPaused());
      else reject(new ApiError(0, "网络错误"));
    };
    xhr.ontimeout = () => {
      done();
      reject(new ApiError(0, "网络超时"));
    };
    xhr.onabort = () => {
      done();
      reject(new UploadPaused());
    };
    xhr.send(blob);
  });
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export class VodUploader {
  private ctrl: AbortController | null = null;
  private uploadId = "";
  private ackBytes = 0;
  private inflight = new Map<number, number>();
  private stage: UploadStage = "preparing";

  constructor(
    private readonly file: File,
    private readonly meta: { title: string; category: string; tagIds: string[] },
    private readonly cb: VodUploaderCallbacks = {},
    private readonly opts: { concurrency?: number; retries?: number } = {},
  ) {}

  get id(): string {
    return this.uploadId;
  }

  private setStage(stage: UploadStage) {
    this.stage = stage;
    this.cb.onStage?.(stage);
  }

  private report() {
    let inflight = 0;
    for (const n of this.inflight.values()) inflight += n;
    this.cb.onProgress?.(Math.min(this.file.size, this.ackBytes + inflight), this.file.size);
  }

  /** 暂停：掐掉在传的片；之后可以再 start() 续传 */
  pause() {
    if (this.stage === "done") return;
    this.ctrl?.abort();
    this.setStage("paused");
  }

  /** 传完并交给后台处理；resolve 时上传 id 可用于查状态。暂停 reject(UploadPaused) */
  async start(settings: VodUploadSettings): Promise<{ uploadId: string }> {
    const ctrl = new AbortController();
    this.ctrl = ctrl;
    try {
      this.setStage("preparing");
      // 上传前先算哈希：服务端按哈希查重，重复的直接拒绝（还没有传任何分片）
      const sha256 = await sha256FileInWorker(this.file, {
        onProgress: (done, total) => this.cb.onHashProgress?.(done, total),
        signal: ctrl.signal,
      });
      if (ctrl.signal.aborted) throw new UploadPaused();
      const init = await post<{ id: string; chunkSize: number; received: number[]; resumed: boolean }>(
        "/admin/vod-upload/init",
        {
          fileName: this.file.name,
          size: this.file.size,
          sha256,
          mime: this.file.type,
          title: this.meta.title,
          category: this.meta.category,
          tagIds: this.meta.tagIds,
        },
      );
      this.uploadId = init.id;
      this.cb.onInit?.({ uploadId: init.id, resumed: !!init.resumed });
      await this.uploadRemaining(init.id, init.received, init.chunkSize || settings.chunkSize, ctrl);
      return { uploadId: init.id };
    } catch (e) {
      throw this.failStage(e);
    }
  }

  /**
   * 刷新页面后重新选中同一个文件时续传：直接复用服务端已有的上传会话（uploadId），
   * 跳过重新算 SHA-256 和 init 查重，只补传服务端还缺的分片。找不到会话时抛 404，由调用方回落到 start()。
   */
  async resume(uploadId: string, settings: VodUploadSettings): Promise<{ uploadId: string }> {
    const ctrl = new AbortController();
    this.ctrl = ctrl;
    try {
      this.setStage("preparing");
      this.uploadId = uploadId;
      const st = await get<{
        id: string;
        status: string;
        received: number[];
        chunkSize?: number;
        total?: number;
      }>(`/admin/vod-upload/status?uploadId=${encodeURIComponent(uploadId)}`);
      if (st.status !== "uploading") {
        throw new ApiError(
          409,
          st.status === "ready" || st.status === "processing"
            ? "该视频已经在后台处理或已完成，请在下方视频库查看"
            : "这个上传任务已结束，请重新选择文件上传",
        );
      }
      if (st.total && st.total > 0 && st.total !== this.file.size) {
        throw new ApiError(409, "重新选择的文件大小与原上传不一致，请选择原文件");
      }
      const received = Array.isArray(st.received) ? st.received : [];
      this.cb.onInit?.({ uploadId, resumed: received.length > 0 });
      await this.uploadRemaining(
        uploadId,
        received,
        Number(st.chunkSize) || settings.chunkSize,
        ctrl,
      );
      return { uploadId };
    } catch (e) {
      throw this.failStage(e);
    }
  }

  /** 统一处理暂停 / 失败状态（分片出错会 abort 其它分片，只有 UploadPaused / AbortError 算暂停） */
  private failStage(e: unknown): never {
    const paused = e instanceof UploadPaused || (e instanceof Error && e.name === "AbortError");
    this.setStage(paused ? "paused" : "failed");
    if (paused && !(e instanceof UploadPaused)) throw new UploadPaused();
    throw e;
  }

  /** 只补传缺的分片，然后调 complete 交给后台处理 */
  private async uploadRemaining(
    uploadId: string,
    received: number[],
    chunkSize: number,
    ctrl: AbortController,
  ): Promise<void> {
    const plan = planChunks(this.file.size, chunkSize);
    const todo = missingIndexes(received, plan.length);
    this.ackBytes = this.file.size;
    for (const i of todo) this.ackBytes -= plan[i]!.end - plan[i]!.start;
    this.inflight.clear();

    this.setStage("uploading");
    const workers = Math.max(1, Math.min(this.opts.concurrency ?? 4, todo.length));
    let next = 0;
    const runWorker = async () => {
      while (next < todo.length && !ctrl.signal.aborted) {
        const index = todo[next++]!;
        await this.sendWithRetry(plan[index]!, ctrl.signal);
      }
    };
    try {
      await Promise.all(Array.from({ length: workers }, () => runWorker()));
    } catch (e) {
      // 任一个出错就整体停：掐掉其它的片，再把原因抛出去
      ctrl.abort();
      throw e;
    }
    if (ctrl.signal.aborted) throw new UploadPaused();

    this.setStage("completing");
    await post("/admin/vod-upload/complete", { id: uploadId });
    this.setStage("done");
  }

  /** 一片：失败按「值得重试」的规则重来几次；在传的进度累加给回调 */
  private async sendWithRetry(range: { index: number; start: number; end: number }, signal: AbortSignal) {
    const { index, start, end } = range;
    const blob = this.file.slice(start, end);
    const attempts = (this.opts.retries ?? 3) + 1;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      if (signal.aborted) throw new UploadPaused();
      this.inflight.set(index, 0);
      try {
        await putChunk(this.uploadId, index, blob, signal, (n) => {
          if (signal.aborted) return;
          this.inflight.set(index, n);
          this.report();
        });
        if (signal.aborted) throw new UploadPaused();
        this.inflight.delete(index);
        this.ackBytes += end - start;
        this.report();
        return;
      } catch (e) {
        if (signal.aborted || e instanceof UploadPaused) {
          this.inflight.delete(index);
          throw new UploadPaused();
        }
        this.inflight.delete(index);
        this.report();
        if (attempt >= attempts || !shouldRetry(e)) throw e;
        await sleep(1000 * 2 ** (attempt - 1));
      }
    }
  }
}

/** 放弃一个还没传完的任务（删掉服务端已收到的分片）；失败不打断页面 */
export async function abortUpload(uploadId: string): Promise<void> {
  if (!uploadId) return;
  try {
    await post("/admin/vod-upload/abort", { id: uploadId });
  } catch {
    // 会话可能已被服务端清理；页面上照常移除
  }
}
