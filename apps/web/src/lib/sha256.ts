/**
 * 浏览器端的增量 SHA-256：分片读文件、边读边算，不把整个大视频读进内存。
 * 上传前校验优先放到 Web Worker 里跑（避免几 GB 文件把页面卡死），
 * 环境不支持 Worker（单测 / 老浏览器）时回落到主线程分片计算。
 */
import { Sha256 } from "./sha256-core";

export { Sha256 } from "./sha256-core";

/** 分片读取文件并计算 SHA-256（小写十六进制）；signal 中止时抛 AbortError */
export async function sha256File(
  file: Blob,
  opts: {
    chunkSize?: number;
    onProgress?: (doneBytes: number, totalBytes: number) => void;
    signal?: AbortSignal;
  } = {},
): Promise<string> {
  const size = file.size;
  const step = Math.max(1, Math.floor(opts.chunkSize ?? 4 * 1024 * 1024));
  const hash = new Sha256();
  let off = 0;
  while (off < size) {
    if (opts.signal?.aborted) throw Object.assign(new Error("已取消"), { name: "AbortError" });
    const end = Math.min(size, off + step);
    const buf = await file.slice(off, end).arrayBuffer();
    if (opts.signal?.aborted) throw Object.assign(new Error("已取消"), { name: "AbortError" });
    hash.update(new Uint8Array(buf));
    off = end;
    opts.onProgress?.(off, size);
  }
  return hash.hex();
}

/**
 * 在 Web Worker 里计算文件 SHA-256：进度照常回报，主线程不再被纯 JS 哈希卡住。
 * 没有 Worker 环境时自动回落到 sha256File（同结果、同进度回调）。
 */
export async function sha256FileInWorker(
  file: Blob,
  opts: {
    chunkSize?: number;
    onProgress?: (doneBytes: number, totalBytes: number) => void;
    signal?: AbortSignal;
  } = {},
): Promise<string> {
  const step = Math.max(1, Math.floor(opts.chunkSize ?? 4 * 1024 * 1024));
  if (opts.signal?.aborted) {
    throw Object.assign(new Error("已取消"), { name: "AbortError" });
  }
  if (typeof Worker === "undefined") return sha256File(file, opts);
  return new Promise<string>((resolve, reject) => {
    let worker: Worker;
    try {
      worker = new Worker(new URL("./sha256-worker.ts", import.meta.url), { type: "module" });
    } catch {
      void sha256File(file, opts).then(resolve, reject);
      return;
    }
    let settled = false;
    const onAbort = () => {
      finish(() => reject(Object.assign(new Error("已取消"), { name: "AbortError" })));
    };
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      opts.signal?.removeEventListener("abort", onAbort);
      worker.terminate();
      fn();
    };
    if (opts.signal?.aborted) {
      finish(() => reject(Object.assign(new Error("已取消"), { name: "AbortError" })));
      return;
    }
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    worker.onmessage = (ev: MessageEvent) => {
      const msg = ev.data as {
        type?: string;
        done?: number;
        total?: number;
        hash?: string;
        message?: string;
      };
      if (msg?.type === "progress") {
        opts.onProgress?.(Number(msg.done ?? 0), Number(msg.total ?? file.size));
      } else if (msg?.type === "done") {
        finish(() => resolve(String(msg.hash ?? "")));
      } else if (msg?.type === "error") {
        finish(() => reject(new Error(msg.message || "计算文件校验值失败")));
      }
    };
    worker.onerror = (ev) => {
      finish(() => reject(new Error(ev.message || "计算文件校验值失败")));
    };
    try {
      worker.postMessage({ file, chunkSize: step });
    } catch {
      finish(() => reject(new Error("计算文件校验值失败")));
    }
  });
}
