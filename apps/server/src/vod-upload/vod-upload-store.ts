import { exec, q, q1 } from "../common/mysql";

/**
 * 后台上传视频的数据访问（表 vod_uploads，见迁移 032）。
 * 纯函数，不做业务判断：业务在 vod-upload.service.ts，后台处理在 vod-upload-process.ts。
 */

export type UploadStatus = "uploading" | "merging" | "processing" | "ready" | "failed";
export type UploadSourceType = "web" | "local_import";

export interface VodUploadRow {
  id: string;
  /** 对应的影视条目 id（处理完成后才有） */
  vodId: string | null;
  fileName: string;
  title: string;
  category: string;
  sort: number;
  /** 入库前暂存的标签 id（入库后以 content_tags 为准） */
  tagIds: string[];
  ext: string;
  mime: string | null;
  /** 原文件大小（字节） */
  size: number;
  chunkSize: number;
  /** 原文件 SHA-256（小写十六进制）：上传前查重 + 合并时核对；老记录为 null */
  sha256: string | null;
  status: UploadStatus;
  error: string | null;
  /** 成品文件（相对 VOD_DIR） */
  filePath: string | null;
  fileSize: number | null;
  durationMs: number | null;
  width: number | null;
  height: number | null;
  vcodec: string | null;
  acodec: string | null;
  transcoded: boolean;
  uploadedBy: string | null;
  /** 来源：web 网页分片上传 / local_import 服务器本地目录导入 */
  sourceType: UploadSourceType;
  /** 本地导入的源文件相对路径（相对导入根目录） */
  sourcePath: string | null;
  /** 本地导入成功后是否删除服务器上的源文件 */
  deleteSource: boolean;
  createdAt: number;
  updatedAt: number;
}

interface RawUpload {
  id: string;
  vod_id: string | null;
  file_name: string;
  title: string;
  category: string;
  sort: string | number;
  tag_ids: string | null;
  ext: string;
  mime: string | null;
  size: string | number;
  chunk_size: string | number;
  sha256: string | null;
  status: UploadStatus | string;
  error: string | null;
  file_path: string | null;
  file_size: string | number | null;
  duration_ms: string | number | null;
  width: string | number | null;
  height: string | number | null;
  vcodec: string | null;
  acodec: string | null;
  transcoded: string | number | null;
  uploaded_by: string | null;
  source_type?: string | null;
  source_path?: string | null;
  delete_source?: string | number | null;
  created_at: string | number;
  updated_at: string | number;
}

export function mapUploadRow(r: RawUpload): VodUploadRow {
  const num = (v: string | number | null | undefined): number | null =>
    v === null || v === undefined ? null : Number(v);
  return {
    id: r.id,
    vodId: r.vod_id ?? null,
    fileName: r.file_name,
    title: r.title,
    category: r.category,
    sort: Number(r.sort ?? 0),
    tagIds: String(r.tag_ids ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
    ext: r.ext,
    mime: r.mime ?? null,
    size: Number(r.size ?? 0),
    chunkSize: Number(r.chunk_size ?? 0),
    sha256: r.sha256 ?? null,
    status: r.status as UploadStatus,
    error: r.error ?? null,
    filePath: r.file_path ?? null,
    fileSize: num(r.file_size),
    durationMs: num(r.duration_ms),
    width: num(r.width),
    height: num(r.height),
    vcodec: r.vcodec ?? null,
    acodec: r.acodec ?? null,
    transcoded: Number(r.transcoded ?? 0) === 1,
    uploadedBy: r.uploaded_by ?? null,
    sourceType: r.source_type === "local_import" ? "local_import" : "web",
    sourcePath: r.source_path ?? null,
    deleteSource: Number(r.delete_source ?? 0) === 1,
    createdAt: Number(r.created_at ?? 0),
    updatedAt: Number(r.updated_at ?? 0),
  };
}

const COLS =
  "id, vod_id, file_name, title, category, sort, tag_ids, ext, mime, size, chunk_size, sha256, status, error, " +
  "file_path, file_size, duration_ms, width, height, vcodec, acodec, transcoded, uploaded_by, " +
  "source_type, source_path, delete_source, created_at, updated_at";

export async function getUpload(id: string): Promise<VodUploadRow | null> {
  const row = await q1<RawUpload>(`SELECT ${COLS} FROM vod_uploads WHERE id = ? LIMIT 1`, [id]);
  return row ? mapUploadRow(row) : null;
}

export async function getUploadByVodId(vodId: string): Promise<VodUploadRow | null> {
  const row = await q1<RawUpload>(`SELECT ${COLS} FROM vod_uploads WHERE vod_id = ? LIMIT 1`, [vodId]);
  return row ? mapUploadRow(row) : null;
}

/** 允许被更新的列（防拼 SQL）：键 = 列名 */
const UPDATABLE = new Set([
  "vod_id",
  "title",
  "category",
  "sort",
  "tag_ids",
  "sha256",
  "status",
  "error",
  "file_path",
  "file_size",
  "duration_ms",
  "width",
  "height",
  "vcodec",
  "acodec",
  "transcoded",
  "source_path",
  "delete_source",
  "updated_at",
]);

/** 按列名更新（始终顺带刷新 updated_at） */
export async function updateUploadFields(id: string, fields: Record<string, unknown>): Promise<void> {
  const entries = Object.entries(fields).filter(([k]) => UPDATABLE.has(k));
  if (entries.length === 0) return;
  const sets = entries.map(([k]) => `${k} = ?`);
  const params = entries.map(([, v]) => v);
  if (!("updated_at" in fields)) {
    sets.push("updated_at = ?");
    params.push(Date.now());
  }
  params.push(id);
  await exec(`UPDATE vod_uploads SET ${sets.join(", ")} WHERE id = ?`, params);
}
