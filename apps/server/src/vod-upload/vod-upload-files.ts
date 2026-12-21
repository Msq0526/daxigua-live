import { createHash } from "crypto";
import { createReadStream, createWriteStream } from "fs";
import fs from "fs";
import path from "path";
import { Readable, Transform } from "stream";
import { pipeline } from "stream/promises";
import { ErrorCode } from "@starlive/shared";
import { config } from "../config/config";
import { BizException } from "../common/errors";
import { chunkCount, chunkExpectedSize } from "./vod-upload.util";

/**
 * 后台上传视频的文件层（只管磁盘，不碰数据库）。
 *
 * 目录（根目录 = VOD_DIR，Docker 部署挂在数据卷 videos 上）：
 *   tmp/<上传id>/<序号>.part      分片（合并后整个目录删除）
 *   files/<上传id>/source.<ext>   合并出来的原片（产出成品后删除；成品就是原片本身时改名成 video.*）
 *   files/<上传id>/video.mp4|webm 成品
 *   covers/<上传id>.jpg           封面
 *
 * 文件名只由服务端生成的上传 id 决定，客户端给的文件名只存库、不落盘。
 */

/** 上传 id 的形态（genId("vu_") = 前缀 + 8 位时间 + 8 位随机）：不合规的一律拒绝，杜绝拼路径 */
export const UPLOAD_ID_RE = /^vu_[A-Za-z0-9]{8,32}$/;

export function vodRoot(): string {
  return path.resolve(config.vodDir);
}
export function partDir(id: string): string {
  return path.join(vodRoot(), "tmp", id);
}
export function partPath(id: string, index: number): string {
  return path.join(partDir(id), `${index}.part`);
}
export function fileDir(id: string): string {
  return path.join(vodRoot(), "files", id);
}
export function sourcePath(id: string, ext: string): string {
  return path.join(fileDir(id), `source.${ext}`);
}
export function outputPath(id: string, ext: ".mp4" | ".webm"): string {
  return path.join(fileDir(id), `video${ext}`);
}
export function coverPath(id: string): string {
  return path.join(vodRoot(), "covers", `${id}.jpg`);
}
/**
 * ffmpeg 的中间产物名：扩展名必须留在最后（ffmpeg 靠扩展名判断输出格式，写成 xxx.tmp 会直接报错），
 * 所以把 .tmp 插在扩展名前面：video.mp4 → video.tmp.mp4。合并分片的临时文件不经过 ffmpeg，仍是 source.mp4.tmp。
 */
export function tmpPathOf(p: string): string {
  return p.replace(/(\.[A-Za-z0-9]{1,5})$/, ".tmp$1");
}

export function assertUploadId(id: string): string {
  const v = String(id ?? "").trim();
  if (!UPLOAD_ID_RE.test(v)) throw new BizException(ErrorCode.NOT_FOUND, "上传任务不存在", 404);
  return v;
}

export async function ensureVodDirs(): Promise<void> {
  for (const d of [vodRoot(), path.join(vodRoot(), "tmp"), path.join(vodRoot(), "files"), path.join(vodRoot(), "covers")]) {
    await fs.promises.mkdir(d, { recursive: true });
  }
}

/** 分片比应有的大小还大（客户端切片切错了） */
export class ChunkTooLargeError extends Error {
  constructor() {
    super("chunk too large");
  }
}

/**
 * 把一片写到磁盘：先写 .part.tmp，写完再改名成 .part —— 目录里只会出现「完整写完的分片」，
 * 中途断开的分片不算数（续传时会重传）。
 */
export async function writePart(id: string, index: number, source: Readable, expectedBytes: number): Promise<number> {
  await fs.promises.mkdir(partDir(id), { recursive: true });
  const final = partPath(id, index);
  const tmp = `${final}.tmp`;
  let bytes = 0;
  let tooLarge = false;
  const counter = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      bytes += chunk.length;
      if (bytes > expectedBytes) {
        tooLarge = true;
        cb(new Error("chunk larger than expected"));
        return;
      }
      cb(null, chunk);
    },
  });
  try {
    await pipeline(source, counter, createWriteStream(tmp, { flags: "w" }));
  } catch (e) {
    await fs.promises.rm(tmp, { force: true });
    if (tooLarge) throw new ChunkTooLargeError();
    throw e;
  }
  await fs.promises.rename(tmp, final);
  return bytes;
}

/** 已落盘、且大小正确的分片序号（升序） */
export async function listParts(id: string, size: number, chunkSize: number): Promise<number[]> {
  let names: string[];
  try {
    names = await fs.promises.readdir(partDir(id));
  } catch {
    return [];
  }
  const out: number[] = [];
  for (const name of names) {
    const m = /^(\d+)\.part$/.exec(name);
    if (!m) continue;
    const idx = Number(m[1]);
    const expected = chunkExpectedSize(size, idx, chunkSize);
    if (expected < 0) continue;
    const st = await fs.promises.stat(partPath(id, idx)).catch(() => null);
    if (st?.isFile() && st.size === expected) out.push(idx);
  }
  return out.sort((a, b) => a - b);
}

/**
 * 把分片按序号拼成原片；大小核对无误后改名，并删掉分片目录。shouldAbort 返回真时立即中止（任务被取消）。
 * 边合并边算原片的 SHA-256（不额外读一遍大文件），返回给调用方核对 / 查重。
 */
export async function mergeParts(
  id: string,
  size: number,
  chunkSize: number,
  ext: string,
  shouldAbort?: () => boolean,
): Promise<{ dest: string; sha256: string }> {
  const dest = sourcePath(id, ext);
  await fs.promises.mkdir(fileDir(id), { recursive: true });
  const tmp = `${dest}.tmp`;
  await fs.promises.rm(tmp, { force: true });
  const out = createWriteStream(tmp, { flags: "w" });
  const hash = createHash("sha256");
  let writeError: Error | null = null;
  out.on("error", (e: Error) => {
    writeError = e;
  });
  try {
    for (let i = 0; i < chunkCount(size, chunkSize); i++) {
      if (writeError) throw writeError;
      if (shouldAbort?.()) throw new Error("已取消");
      // 逐片写入同一个输出流（pipe 自带背压）；end:false 让输出流在片与片之间保持打开
      await new Promise<void>((resolve, reject) => {
        const r = createReadStream(partPath(id, i));
        r.on("data", (chunk) => hash.update(chunk));
        r.on("error", reject);
        r.on("end", resolve);
        r.pipe(out, { end: false });
      });
    }
    out.end();
    await new Promise<void>((resolve, reject) => {
      out.on("finish", resolve);
      out.on("error", reject);
    });
    const st = await fs.promises.stat(tmp);
    if (st.size !== size) throw new Error(`合并后的大小与上传声明的不一致（${st.size} ≠ ${size}）`);
    await fs.promises.rename(tmp, dest);
  } catch (e) {
    out.destroy();
    await fs.promises.rm(tmp, { force: true });
    throw e;
  }
  await fs.promises.rm(partDir(id), { recursive: true, force: true });
  return { dest, sha256: hash.digest("hex") };
}

/** 流式计算一个文件的 SHA-256（小写十六进制）；shouldAbort 返回真时中止 */
export async function hashFileSha256(filePath: string, shouldAbort?: () => boolean): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(filePath)) {
    if (shouldAbort?.()) throw new Error("已取消");
    hash.update(chunk as Buffer);
  }
  return hash.digest("hex");
}

/** 成品（files/<id>/video.mp4 或 video.webm）；还没有返回 null */
export async function findOutput(id: string): Promise<string | null> {
  for (const ext of [".mp4", ".webm"] as const) {
    const p = outputPath(id, ext);
    if (await fileExists(p)) return p;
  }
  return null;
}

/** 删除一次上传的全部文件（分片、原片、成品、封面）；已经在库里的影视条目由调用方删 */
export async function removeUploadFiles(id: string): Promise<void> {
  await fs.promises.rm(partDir(id), { recursive: true, force: true });
  await fs.promises.rm(fileDir(id), { recursive: true, force: true });
  await fs.promises.rm(coverPath(id), { force: true });
}

export async function fileExists(p: string): Promise<boolean> {
  try {
    await fs.promises.access(p);
    return true;
  } catch {
    return false;
  }
}

/** 目录所在磁盘的可用空间（字节）；取不到返回 null（不拦） */
export async function freeBytes(dir: string): Promise<number | null> {
  try {
    const s = await fs.promises.statfs(dir);
    const free = Number(s.bavail) * Number(s.bsize);
    return Number.isFinite(free) ? free : null;
  } catch {
    return null;
  }
}

/** 读文件开头一段（判断 MP4 索引是否在前） */
export async function readHead(p: string, bytes = 64 * 1024): Promise<Buffer> {
  const fh = await fs.promises.open(p, "r");
  try {
    const buf = Buffer.alloc(bytes);
    const { bytesRead } = await fh.read(buf, 0, bytes, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
}
