import { Sha256 } from "./sha256-core";

type InMsg = { file: Blob; chunkSize: number };
type Ctx = {
  onmessage: ((ev: MessageEvent<InMsg>) => void) | null;
  postMessage: (msg: unknown) => void;
};
const ctx = globalThis as unknown as Ctx;

ctx.onmessage = async (ev: MessageEvent<InMsg>) => {
  try {
    const file = ev.data?.file;
    const step = Math.max(1, Math.floor(Number(ev.data?.chunkSize) || 4 * 1024 * 1024));
    if (!file) throw new Error("没有文件");
    const total = file.size;
    const hash = new Sha256();
    let off = 0;
    while (off < total) {
      const end = Math.min(total, off + step);
      const buf = await file.slice(off, end).arrayBuffer();
      hash.update(new Uint8Array(buf));
      off = end;
      ctx.postMessage({ type: "progress", done: off, total });
    }
    ctx.postMessage({ type: "done", hash: hash.hex() });
  } catch (e) {
    ctx.postMessage({ type: "error", message: e instanceof Error ? e.message : "计算文件校验值失败" });
  }
};
