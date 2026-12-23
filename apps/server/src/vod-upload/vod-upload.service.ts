import fs from "fs";
import path from "path";
import type { Readable } from "stream";
import { Injectable } from "@nestjs/common";
import { ErrorCode } from "@starlive/shared";
import { genId } from "../common/audit";
import { getBizConfig } from "../common/config-store";
import { BizException } from "../common/errors";
import { signSharedJwt, verifyJwt } from "../common/jwt";
import { exec, q, q1 } from "../common/mysql";
import { getAppBaseUrl } from "../common/runtime-config";
import { listContentTagsBatch } from "../tags/tag-store";
import { deleteVodSource, getVodSource, updateVodSource } from "../vod/vod-store";
import * as F from "./vod-upload-files";
import * as Local from "./vod-upload-local";
import { VodUploadProcessor } from "./vod-upload-process";
import {
  getUpload,
  getUploadByVodId,
  updateUploadFields,
  type UploadStatus,
  type VodUploadRow,
} from "./vod-upload-store";
import {
  listUploadEvents,
  recordUploadEvent,
  type UploadActorContext,
  type UploadAuditItem,
  type UploadAuditQuery,
} from "./vod-upload-audit";
import * as U from "./vod-upload.util";

/**
 * 后台上传视频：上传会话（分片 → 合并 → 后台处理）+ 视频库管理 + 播放地址签发。
 * 文件读写在 vod-upload-files.ts，后台处理在 vod-upload-process.ts。
 */

/** 播放地址 token 的时间窗口（秒）：同一窗口内所有观众拿到同一个 URL，CDN 才能跨用户缓存 */
export const VOD_SHARED_TOKEN_WINDOW_S = 6 * 3600;

export interface InitUploadInput {
  fileName?: string;
  /** 文件总大小（字节） */
  size?: number;
  /** 文件内容的 SHA-256（64 位十六进制，浏览器上传前算好）：用来查重 */
  sha256?: string;
  mime?: string;
  /** 影视条目名称，留空 = 文件名去掉扩展名 */
  title?: string;
  category?: string;
  tagIds?: string[];
}

export interface VodUploadItem {
  /** 上传 id */
  id: string;
  vodId: string | null;
  title: string;
  category: string;
  sort: number;
  tagIds: string[];
  fileName: string;
  /** 原文件大小（字节） */
  size: number;
  /** 成品大小（字节，处理完成后才有） */
  fileSize: number | null;
  status: UploadStatus;
  error: string | null;
  durationMs: number | null;
  width: number | null;
  height: number | null;
  transcoded: boolean;
  /** 站内封面地址（/api/vod-cover/<id>）；没截到为 null */
  cover: string | null;
  playCount: number;
  /** 上传 / 转码进度 0-100；不适用为 null */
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

export interface LocalImportInput {
  paths?: string[];
  category?: string;
  tagIds?: string[];
  deleteSource?: boolean;
}

export interface LocalImportResult {
  queued: Array<{ id: string; path: string; fileName: string }>;
  skipped: Array<{ path: string; reason: string }>;
}

const STATUSES = new Set<UploadStatus>(["uploading", "merging", "processing", "ready", "failed"]);
/** 本地路径导入一次最多排队多少个视频 */
const MAX_LOCAL_IMPORT_FILES = 200;
/** 最多绑定的标签数（tag_ids 列是 VARCHAR(512)） */
const MAX_TAGS = 20;

/** 删除 / 放弃 / 修改事件里保存的视频快照（不含磁盘绝对路径） */
function snapshotOf(row: VodUploadRow): Record<string, unknown> {
  return {
    title: row.title,
    fileName: row.fileName,
    category: row.category,
    sort: row.sort,
    tagIds: row.tagIds,
    size: row.size,
    fileSize: row.fileSize,
    status: row.status,
    durationMs: row.durationMs,
    width: row.width,
    height: row.height,
    transcoded: row.transcoded,
    sourceType: row.sourceType,
    sourcePath: row.sourcePath,
    deleteSource: row.deleteSource,
    uploadedBy: row.uploadedBy,
    vodId: row.vodId,
    sha256: row.sha256,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function cleanTags(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const t of raw) {
    const s = String(t ?? "").trim();
    if (!/^[\w-]{1,64}$/.test(s) || out.includes(s)) continue;
    out.push(s);
    if (out.length >= MAX_TAGS) break;
  }
  return out;
}

@Injectable()
export class VodUploadService {
  constructor(private readonly processor: VodUploadProcessor) {}

  /** 后台页面用：大小上限、分片大小、允许的格式、转换策略、磁盘剩余 */
  async settings(): Promise<{
    maxBytes: number;
    chunkSize: number;
    allowExts: string[];
    policy: U.TranscodePolicy;
    freeBytes: number | null;
  }> {
    const cfg = await getBizConfig();
    return {
      maxBytes: await this.maxBytes(cfg.vod_upload_max_mb),
      chunkSize: U.CHUNK_SIZE,
      allowExts: [...U.ALLOWED_EXTS],
      policy: U.normalizeTranscodePolicy(cfg.vod_upload_transcode),
      freeBytes: await F.freeBytes(F.vodRoot()).catch(() => null),
    };
  }

  /**
   * 开始一次上传：建会话，返回分片大小和「已收到的分片」。
   * 先按文件 SHA-256 查重：
   *   - 平台上已有同内容的视频（上传中 / 处理中 / 已入库）→ 直接拒绝，提示「已经上传过」，一个分片都不让传；
   *   - 同一个管理员上传中断后重选同一个文件（同哈希、还停在上传中）→ 复用会话续传。
   * 缺 sha256 的请求一律拒绝（旧页面缓存的 JS 需要刷新；服务端不做「不查重直接放行」的后门）。
   */
  async init(
    input: InitUploadInput,
    adminId: string,
    ip?: string | null,
  ): Promise<{ id: string; chunkSize: number; received: number[]; resumed: boolean }> {
    const fileName = U.baseNameOf(input?.fileName ?? "");
    const ext = U.extOf(fileName);
    if (!fileName || fileName.length > 255) throw new BizException(ErrorCode.INVALID_AMOUNT, "文件名无效");
    if (!U.isAllowedExt(ext)) {
      throw new BizException(
        ErrorCode.INVALID_AMOUNT,
        `不支持的格式 .${ext || "?"}：可上传 ${[...U.ALLOWED_EXTS].join(" / ")}`,
      );
    }
    const size = Number(input?.size);
    if (!Number.isInteger(size) || size <= 0) throw new BizException(ErrorCode.INVALID_AMOUNT, "文件大小无效");
    const sha256 = String(input?.sha256 ?? "").trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(sha256)) {
      throw new BizException(ErrorCode.INVALID_AMOUNT, "缺少文件校验值（sha256），请刷新页面后重试");
    }
    const cfg = await getBizConfig();
    const maxBytes = await this.maxBytes(cfg.vod_upload_max_mb);
    if (size > maxBytes) {
      throw new BizException(
        ErrorCode.INVALID_AMOUNT,
        `单个视频不能超过 ${U.formatSize(maxBytes)}（这个文件 ${U.formatSize(size)}）`,
      );
    }

    // 同一个管理员、同一个文件、还停在上传中：复用会话接着传
    const existing = await q1<{ id: string; chunk_size: number }>(
      "SELECT id, chunk_size FROM vod_uploads WHERE status = 'uploading' AND uploaded_by = ? AND sha256 = ? ORDER BY created_at DESC LIMIT 1",
      [adminId, sha256],
    );
    if (existing && F.UPLOAD_ID_RE.test(existing.id)) {
      return {
        id: existing.id,
        chunkSize: Number(existing.chunk_size) || U.CHUNK_SIZE,
        received: await F.listParts(existing.id, size, Number(existing.chunk_size) || U.CHUNK_SIZE),
        resumed: true,
      };
    }
    // 升级前建的会话还没有 sha256：同名同大小且还停在上传中的，复用并补上哈希
    const legacy = await q1<{ id: string; chunk_size: number }>(
      "SELECT id, chunk_size FROM vod_uploads WHERE status = 'uploading' AND uploaded_by = ? AND file_name = ? AND size = ? AND sha256 IS NULL ORDER BY created_at DESC LIMIT 1",
      [adminId, fileName, size],
    );
    if (legacy && F.UPLOAD_ID_RE.test(legacy.id)) {
      await exec("UPDATE vod_uploads SET sha256 = ? WHERE id = ?", [sha256, legacy.id]);
      return {
        id: legacy.id,
        chunkSize: Number(legacy.chunk_size) || U.CHUNK_SIZE,
        received: await F.listParts(legacy.id, size, Number(legacy.chunk_size) || U.CHUNK_SIZE),
        resumed: true,
      };
    }

    // 查重：同哈希的视频只要还在上传 / 处理 / 已入库，就拒绝本次上传（失败的记录不算，允许重传）
    const dup = await q1<{ id: string; status: string }>(
      "SELECT id, status FROM vod_uploads WHERE sha256 = ? AND status IN ('uploading', 'merging', 'processing', 'ready') ORDER BY created_at DESC LIMIT 1",
      [sha256],
    );
    if (dup) {
      throw new BizException(
        ErrorCode.CONFLICT,
        dup.status === "ready" ? "该视频已经上传过，无需重复上传" : "该视频已经上传过（正在处理中），请勿重复上传",
        409,
      );
    }

    const open = await q1<{ n: number }>("SELECT COUNT(*) AS n FROM vod_uploads WHERE status = 'uploading' AND uploaded_by = ?", [adminId]);
    if (Number(open?.n ?? 0) >= U.MAX_OPEN_SESSIONS_PER_ADMIN) {
      throw new BizException(
        ErrorCode.INVALID_AMOUNT,
        `未完成的上传太多（同时最多 ${U.MAX_OPEN_SESSIONS_PER_ADMIN} 个），请先传完或删除`,
      );
    }
    await F.ensureVodDirs();
    const free = await F.freeBytes(F.vodRoot());
    if (free !== null && free < size + 1024 * U.MB) {
      throw new BizException(
        ErrorCode.INVALID_AMOUNT,
        `服务器磁盘空间不足（剩余 ${U.formatSize(free)}，这个文件 ${U.formatSize(size)}）`,
      );
    }

    const id = genId("vu_");
    const now = Date.now();
    const title = (String(input?.title ?? "").trim().slice(0, 128) || U.titleOf(fileName)).slice(0, 128);
    const category = String(input?.category ?? "").trim().slice(0, 32) || "电影";
    const tagIds = cleanTags(input?.tagIds);
    await exec(
      `INSERT INTO vod_uploads (id, file_name, title, category, sort, tag_ids, ext, mime, size, chunk_size, sha256, status, uploaded_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, 'uploading', ?, ?, ?)`,
      [
        id,
        fileName,
        title,
        category,
        tagIds.join(","),
        ext,
        String(input?.mime ?? "").slice(0, 64) || null,
        size,
        U.CHUNK_SIZE,
        sha256,
        adminId,
        now,
        now,
      ],
    );
    await fs.promises.mkdir(F.partDir(id), { recursive: true });
    await recordUploadEvent({
      uploadId: id,
      title,
      fileName,
      action: "upload_create",
      actorId: adminId,
      ip: ip ?? null,
      detail: { sourceType: "web", ext, size, sha256, category, tagIds },
    });
    return { id, chunkSize: U.CHUNK_SIZE, received: [], resumed: false };
  }

  /** 收一片：流式写盘（不进内存），写完改名；重复发同一片直接算成功 */
  async chunk(idRaw: string, indexRaw: unknown, body: Readable): Promise<{ id: string; index: number; bytes: number }> {
    const id = F.assertUploadId(idRaw);
    const row = await getUpload(id);
    if (!row || row.status !== "uploading") throw new BizException(ErrorCode.NOT_FOUND, "上传任务不存在或已结束", 404);
    const index = Number(indexRaw);
    const expected = U.chunkExpectedSize(row.size, index, row.chunkSize);
    if (expected < 0) throw new BizException(ErrorCode.INVALID_AMOUNT, "分片序号越界");

    const part = F.partPath(id, index);
    const already = (await fs.promises.stat(part).catch(() => null))?.size ?? -1;
    if (already === expected) return { id, index, bytes: expected };

    let bytes: number;
    try {
      bytes = await F.writePart(id, index, body, expected);
    } catch (e) {
      if (e instanceof F.ChunkTooLargeError) throw new BizException(ErrorCode.INVALID_AMOUNT, "分片比应有的大小还大，请刷新页面重试");
      throw e;
    }
    if (bytes !== expected) {
      // 客户端发来的内容不完整：这一片不算数，让它重传
      await fs.promises.rm(part, { force: true });
      throw new BizException(ErrorCode.INVALID_AMOUNT, `分片没有传完（收到 ${bytes} 字节，应为 ${expected}），请重试`);
    }
    await exec("UPDATE vod_uploads SET updated_at = ? WHERE id = ?", [Date.now(), id]);
    return { id, index, bytes };
  }

  async status(idRaw: string): Promise<{
    id: string;
    status: UploadStatus;
    received: number[];
    bytesReceived: number;
    total: number;
    progress: number | null;
    vodId: string | null;
    error: string | null;
    /** 这个上传会话的分片大小（刷新后续传用） */
    chunkSize: number;
    size: number;
  }> {
    const id = F.assertUploadId(idRaw);
    const row = await getUpload(id);
    if (!row) throw new BizException(ErrorCode.NOT_FOUND, "上传任务不存在", 404);
    const received = row.status === "uploading" ? await F.listParts(id, row.size, row.chunkSize) : [];
    const bytesReceived = received.reduce((n, i) => n + U.chunkExpectedSize(row.size, i, row.chunkSize), 0);
    const progress =
      row.status === "uploading"
        ? row.size > 0
          ? Math.floor((bytesReceived / row.size) * 100)
          : 0
        : row.status === "processing"
          ? (this.processor.progressOf(id) ?? null)
          : null;
    return {
      id,
      status: row.status,
      received,
      bytesReceived,
      total: row.size,
      progress,
      vodId: row.vodId,
      error: row.error,
      chunkSize: row.chunkSize,
      size: row.size,
    };
  }

  /** 分片传齐 → 核对 → 交给后台处理（接口立即返回，页面轮询状态） */
  async complete(
    idRaw: string,
    actor?: UploadActorContext,
  ): Promise<{ id: string; status: UploadStatus }> {
    const id = F.assertUploadId(idRaw);
    const row = await getUpload(id);
    if (!row) throw new BizException(ErrorCode.NOT_FOUND, "上传任务不存在", 404);
    if (row.status !== "uploading") return { id, status: row.status };
    const received = await F.listParts(id, row.size, row.chunkSize);
    const total = U.chunkCount(row.size, row.chunkSize);
    if (received.length !== total) {
      throw new BizException(ErrorCode.INVALID_AMOUNT, `分片不齐全（${received.length}/${total}），请继续上传`);
    }
    await updateUploadFields(id, { status: "merging" });
    await recordUploadEvent({
      uploadId: id,
      vodId: row.vodId,
      title: row.title,
      fileName: row.fileName,
      action: "upload_complete",
      actorId: actor?.actorId ?? null,
      ip: actor?.ip ?? null,
      detail: { size: row.size, sha256: row.sha256, sourceType: row.sourceType },
    });
    this.processor.enqueue(id);
    return { id, status: "merging" };
  }

  /** 放弃一次还在上传的任务：删分片和记录 */
  async abort(idRaw: string, actor?: UploadActorContext): Promise<{ ok: true }> {
    const id = F.assertUploadId(idRaw);
    const row = await getUpload(id);
    if (!row) throw new BizException(ErrorCode.NOT_FOUND, "上传任务不存在", 404);
    if (row.status !== "uploading") throw new BizException(ErrorCode.CONFLICT, "这个视频已在处理或已完成，请用「删除」");
    // 删除前先记一条审计事件（即使记录失败也不影响放弃上传本身）
    await recordUploadEvent({
      uploadId: id,
      vodId: row.vodId,
      title: row.title,
      fileName: row.fileName,
      action: "upload_abort",
      actorId: actor?.actorId ?? null,
      ip: actor?.ip ?? null,
      detail: { ...snapshotOf(row) },
    });
    await F.removeUploadFiles(id);
    await exec("DELETE FROM vod_uploads WHERE id = ?", [id]);
    return { ok: true };
  }

  /** 视频库列表：按状态 / 标签 / 分类 / 关键词 / 上传人 / 来源筛选，附带分类与上传人下拉数据 */
  async list(params: {
    status?: string;
    tag?: string;
    category?: string;
    kw?: string;
    uploader?: string;
    source?: string;
    page?: number;
    pageSize?: number;
  }): Promise<{
    total: number;
    items: VodUploadItem[];
    categories: string[];
    uploaders: Array<{ id: string; name: string; username: string }>;
  }> {
    const status = String(params.status ?? "").trim();
    if (status && !STATUSES.has(status as UploadStatus)) throw new BizException(ErrorCode.INVALID_AMOUNT, "状态参数不对");
    const kw = String(params.kw ?? "").trim().slice(0, 64);
    const tag = String(params.tag ?? "").trim();
    const category = String(params.category ?? "").trim().slice(0, 32);
    const uploader = String(params.uploader ?? "").trim().slice(0, 64);
    const source = String(params.source ?? "").trim();
    if (source && source !== "web" && source !== "local_import") {
      throw new BizException(ErrorCode.INVALID_AMOUNT, "来源参数不对");
    }
    const where: string[] = [];
    const args: unknown[] = [];
    if (status) {
      where.push("vu.status = ?");
      args.push(status);
    }
    if (category) {
      where.push("COALESCE(v.category, vu.category) = ?");
      args.push(category);
    }
    if (kw) {
      where.push(
        "(vu.title LIKE ? OR vu.file_name LIKE ? OR COALESCE(v.name, '') LIKE ? OR COALESCE(v.category, vu.category) LIKE ?)",
      );
      args.push(`%${kw}%`, `%${kw}%`, `%${kw}%`, `%${kw}%`);
    }
    if (tag) {
      // 入库前的标签存在 tag_ids 里，入库后在 content_tags 里
      where.push(
        "(FIND_IN_SET(?, vu.tag_ids) > 0 OR EXISTS (SELECT 1 FROM content_tags ct WHERE ct.content_type = 'vod' AND ct.content_id = vu.vod_id AND ct.tag_id = ?))",
      );
      args.push(tag, tag);
    }
    if (uploader) {
      where.push("vu.uploaded_by = ?");
      args.push(uploader);
    }
    if (source) {
      where.push("vu.source_type = ?");
      args.push(source);
    }
    const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    const total = Number(
      (
        await q1<{ n: number }>(
          `SELECT COUNT(*) AS n FROM vod_uploads vu LEFT JOIN vod_sources v ON v.id = vu.vod_id ${whereSql}`,
          args,
        )
      )?.n ?? 0,
    );
    const pageSize = Math.max(1, Math.min(100, Math.floor(Number(params.pageSize) || 20)));
    const page = Math.max(1, Math.floor(Number(params.page) || 1));
    const rows = await q<ListRow>(
      `SELECT vu.id, vu.vod_id, vu.title, vu.category, vu.sort, vu.tag_ids, vu.file_name, vu.size, vu.file_size, vu.chunk_size,
              vu.duration_ms, vu.width, vu.height, vu.transcoded, vu.status, vu.error, vu.created_at, vu.updated_at,
              vu.uploaded_by, vu.source_type, vu.source_path, vu.sha256, vu.ext, vu.mime, vu.vcodec, vu.acodec,
              v.name AS vod_name, v.category AS vod_category, v.sort AS vod_sort, v.cover, v.play_count,
              u.name AS uploader_name, u.username AS uploader_username
       FROM vod_uploads vu LEFT JOIN vod_sources v ON v.id = vu.vod_id
       LEFT JOIN users u ON u.id = vu.uploaded_by
       ${whereSql}
       ORDER BY vu.created_at DESC LIMIT ? OFFSET ?`,
      [...args, pageSize, (page - 1) * pageSize],
    );
    const catRows = await q<{ category: string | null }>(
      `SELECT DISTINCT COALESCE(v.category, vu.category) AS category
       FROM vod_uploads vu LEFT JOIN vod_sources v ON v.id = vu.vod_id
       WHERE COALESCE(v.category, vu.category) IS NOT NULL AND COALESCE(v.category, vu.category) <> ''
       ORDER BY category`,
    );
    const categories = [...new Set(catRows.map((r) => String(r.category ?? "").trim()).filter(Boolean))];
    const uploaderRows = await q<{ id: string | null; name: string | null; username: string | null }>(
      `SELECT DISTINCT vu.uploaded_by AS id, COALESCE(u.name, '') AS name, COALESCE(u.username, '') AS username
       FROM vod_uploads vu LEFT JOIN users u ON u.id = vu.uploaded_by
       WHERE vu.uploaded_by IS NOT NULL AND vu.uploaded_by <> ''
       ORDER BY username, id`,
    );
    const uploaders = uploaderRows
      .map((r) => ({
        id: String(r.id ?? "").trim(),
        name: String(r.name ?? "").trim(),
        username: String(r.username ?? "").trim(),
      }))
      .filter((r) => r.id);
    return { total, items: await this.toItems(rows), categories, uploaders };
  }

  /** 本地导入目录浏览（只读根；不暴露宿主真实路径） */
  async listLocal(pathRaw?: string): Promise<Local.ImportListResult> {
    return Local.listImportDir(pathRaw ?? "");
  }

  /**
   * 服务器本地路径导入：展开文件 / 目录 → 逐文件校验（路径安全 / 扩展名 / 大小 / 磁盘 / SHA-256 查重）
   * → 建 vod_uploads 记录（source_type='local_import'、status='merging'）→ 写 local_import 事件 → 入队处理。
   * 重复 / 不支持 / 超限 / 源不存在都进 skipped，不影响同批其它文件；任何被跳过的文件绝不删除源文件。
   */
  async importLocal(input: LocalImportInput, actor?: UploadActorContext): Promise<LocalImportResult> {
    const rawPaths = Array.isArray(input?.paths) ? input.paths.map((p) => String(p ?? "")) : [];
    if (rawPaths.length === 0 || rawPaths.every((p) => !p.trim())) {
      throw new BizException(ErrorCode.INVALID_AMOUNT, "请选择要导入的文件或目录");
    }
    const scan = await Local.scanImportSelection(rawPaths);
    const skipped: Array<{ path: string; reason: string }> = [...scan.skipped];
    const queued: Array<{ id: string; path: string; fileName: string }> = [];
    if (scan.files.length > MAX_LOCAL_IMPORT_FILES) {
      throw new BizException(
        ErrorCode.INVALID_AMOUNT,
        `一次最多导入 ${MAX_LOCAL_IMPORT_FILES} 个视频（本次选中了 ${scan.files.length} 个）`,
      );
    }
    if (scan.files.length === 0) return { queued, skipped };

    const cfg = await getBizConfig();
    const maxBytes = await this.maxBytes(cfg.vod_upload_max_mb);
    const category = String(input?.category ?? "").trim().slice(0, 32) || "电影";
    const tagIds = cleanTags(input?.tagIds);
    const ds = input?.deleteSource as unknown;
    const deleteSource = ds === true || ds === 1 || ds === "1" || ds === "true";
    const uploadedBy = actor?.actorId ? String(actor.actorId) : null;
    const ip = actor?.ip ?? null;

    await F.ensureVodDirs();
    const free = await F.freeBytes(F.vodRoot()).catch(() => null);
    let plannedBytes = 0;
    const seenHashes = new Map<string, string>();

    for (const file of scan.files) {
      let resolved: Awaited<ReturnType<typeof Local.resolveImportPath>>;
      try {
        resolved = await Local.resolveImportPath(file.rel, "read", "file");
      } catch (e) {
        skipped.push({ path: file.rel, reason: errText(e) });
        continue;
      }
      const fileName = resolved.rel.split("/").pop() ?? "";
      if (!fileName || fileName.length > 255) {
        skipped.push({ path: file.rel, reason: "文件名无效或过长" });
        continue;
      }
      const ext = U.extOf(fileName);
      if (!U.isAllowedExt(ext)) {
        skipped.push({ path: resolved.rel, reason: `不支持的格式 .${ext || "?"}` });
        continue;
      }
      const size = resolved.stat.size;
      if (!Number.isInteger(size) || size <= 0) {
        skipped.push({ path: resolved.rel, reason: "文件大小为 0" });
        continue;
      }
      if (size > maxBytes) {
        skipped.push({
          path: resolved.rel,
          reason: `单个视频不能超过 ${U.formatSize(maxBytes)}（这个文件 ${U.formatSize(size)}）`,
        });
        continue;
      }
      if (free !== null && free < plannedBytes + size + 1024 * U.MB) {
        skipped.push({
          path: resolved.rel,
          reason: `服务器磁盘空间不足（剩余 ${U.formatSize(free)}，这个文件 ${U.formatSize(size)}）`,
        });
        continue;
      }

      let sha256: string;
      try {
        const hashed = await Local.hashImportFileSafe(resolved.rel);
        sha256 = hashed.sha256;
        if (hashed.size !== size) {
          skipped.push({ path: resolved.rel, reason: "文件在导入过程中发生了变化，请重试" });
          continue;
        }
      } catch (e) {
        skipped.push({ path: resolved.rel, reason: `读取文件内容失败：${errText(e)}` });
        continue;
      }
      // 哈希期间文件被替换成软链 / 改大小：拒绝，防止校验后再变化
      const after = await fs.promises.lstat(resolved.abs).catch(() => null);
      if (!after || after.isSymbolicLink() || !after.isFile() || after.size !== size) {
        skipped.push({ path: resolved.rel, reason: "文件在导入过程中发生了变化，请重试" });
        continue;
      }

      const batchDup = seenHashes.get(sha256);
      if (batchDup) {
        skipped.push({ path: resolved.rel, reason: `同一批中重复（与 ${batchDup} 内容相同）` });
        continue;
      }
      const dup = await q1<{ id: string; status: string }>(
        "SELECT id, status FROM vod_uploads WHERE sha256 = ? AND status IN ('uploading', 'merging', 'processing', 'ready') ORDER BY created_at DESC LIMIT 1",
        [sha256],
      );
      if (dup) {
        skipped.push({
          path: resolved.rel,
          reason:
            dup.status === "ready"
              ? "该视频已经上传过，无需重复导入"
              : "该视频已经上传过（正在处理中），请勿重复导入",
        });
        continue;
      }

      const id = genId("vu_");
      const now = Date.now();
      const title = U.titleOf(fileName).slice(0, 128) || "未命名";
      try {
        await exec(
          `INSERT INTO vod_uploads
             (id, file_name, title, category, sort, tag_ids, ext, mime, size, chunk_size, sha256, status,
              uploaded_by, source_type, source_path, delete_source, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            id,
            fileName,
            title,
            category,
            0,
            tagIds.join(","),
            ext,
            null,
            size,
            U.CHUNK_SIZE,
            sha256,
            "merging",
            uploadedBy,
            "local_import",
            resolved.rel,
            deleteSource ? 1 : 0,
            now,
            now,
          ],
        );
      } catch (e) {
        skipped.push({ path: resolved.rel, reason: `创建导入记录失败：${errText(e).slice(0, 200)}` });
        continue;
      }

      plannedBytes += size;
      seenHashes.set(sha256, resolved.rel);
      await recordUploadEvent({
        uploadId: id,
        title,
        fileName,
        action: "local_import",
        actorId: uploadedBy,
        ip,
        detail: {
          sourcePath: resolved.rel,
          size,
          sha256,
          deleteSource,
          category,
          tagIds,
        },
      });
      this.processor.enqueue(id);
      queued.push({ id, path: resolved.rel, fileName });
    }

    return { queued, skipped };
  }

  /** 全局上传历史 / 审计事件查询（也用于单条视频的时间线：传 uploadId） */
  async listAudit(params: UploadAuditQuery): Promise<{ total: number; items: UploadAuditItem[] }> {
    return listUploadEvents(params ?? {});
  }

  /**
   * 扫描已有视频里的重复项：按本地成品文件的 SHA-256 分组。
   * 库里 hash 缺失的老视频先读本地文件补算（只补缺的；正常上传的视频在入库时已有 hash）。
   */
  async scanDuplicates(): Promise<{
    scanned: number;
    groups: ReturnType<typeof U.groupDuplicateUploads>;
  }> {
    const missing = await q<{ id: string; file_path: string }>(
      "SELECT id, file_path FROM vod_uploads WHERE status = 'ready' AND file_path IS NOT NULL AND (sha256 IS NULL OR sha256 = '')",
    );
    const root = F.vodRoot();
    for (const r of missing) {
      if (!F.UPLOAD_ID_RE.test(r.id) || !r.file_path) continue;
      const abs = path.resolve(root, r.file_path);
      if (abs !== root && !abs.startsWith(root + path.sep)) continue;
      if (!(await F.fileExists(abs))) continue;
      try {
        const sha = await F.hashFileSha256(abs);
        await exec("UPDATE vod_uploads SET sha256 = ?, updated_at = ? WHERE id = ?", [sha, Date.now(), r.id]);
      } catch {
        /* 读不了的文件跳过，不影响其它视频扫描 */
      }
    }
    const rows = await q<ListRow>(
      `SELECT vu.id, vu.vod_id, vu.title, vu.category, vu.sort, vu.tag_ids, vu.file_name, vu.size, vu.file_size, vu.chunk_size,
              vu.duration_ms, vu.width, vu.height, vu.transcoded, vu.status, vu.error, vu.created_at, vu.sha256,
              v.name AS vod_name, v.category AS vod_category, v.sort AS vod_sort, v.cover, v.play_count
       FROM vod_uploads vu LEFT JOIN vod_sources v ON v.id = vu.vod_id
       WHERE vu.status IN ('ready', 'processing') AND vu.sha256 IS NOT NULL AND vu.sha256 <> ''
       ORDER BY vu.created_at ASC`,
    );
    const candidates: U.UploadDedupCandidate[] = rows.map((r) => {
      const ready = !!r.vod_id;
      return {
        id: r.id,
        title: ready ? String(r.vod_name ?? r.title) : r.title,
        fileName: r.file_name,
        category: ready ? String(r.vod_category ?? r.category) : r.category,
        size: Number(r.size ?? 0),
        fileSize: r.file_size == null ? null : Number(r.file_size),
        durationMs: r.duration_ms == null ? null : Number(r.duration_ms),
        status: r.status,
        vodId: r.vod_id ?? null,
        cover: ready ? (r.cover ?? null) : null,
        playCount: Number(r.play_count ?? 0),
        createdAt: Number(r.created_at ?? 0),
        sha256: String(r.sha256 ?? ""),
      };
    });
    return { scanned: candidates.length, groups: U.groupDuplicateUploads(candidates) };
  }

  /**
   * 清理重复视频：只允许删除「删掉之后同哈希还有别的 ready 视频留着」的那些条目；
   * 绝不允许把某一组同哈希视频全删光（每组至少保留一条）。删除会连文件、影视条目一起移除。
   */
  async deleteDuplicates(
    deleteIdsRaw: unknown,
    actor?: UploadActorContext,
  ): Promise<{
    removed: number;
    skipped: Array<{ id: string; reason: string }>;
  }> {
    const ids = Array.isArray(deleteIdsRaw)
      ? [...new Set(deleteIdsRaw.map((x) => String(x ?? "").trim()).filter(Boolean))]
      : [];
    if (ids.length === 0 || ids.length > 200) {
      throw new BizException(ErrorCode.INVALID_AMOUNT, "请选择要清理的重复视频（1~200 个）");
    }
    const rows = await q<{ id: string; sha256: string | null; status: string }>(
      "SELECT id, sha256, status FROM vod_uploads WHERE id IN (?)",
      [ids],
    );
    const byId = new Map(rows.map((r) => [String(r.id), r]));
    const skipped: Array<{ id: string; reason: string }> = [];
    const removable: string[] = [];
    const keepIds = new Map<string, string>();
    for (const id of ids) {
      const r = byId.get(id);
      if (!r) {
        skipped.push({ id, reason: "视频不存在" });
        continue;
      }
      if (!F.UPLOAD_ID_RE.test(id)) {
        skipped.push({ id, reason: "视频 ID 不合法" });
        continue;
      }
      const sha = String(r.sha256 ?? "").trim().toLowerCase();
      if (!/^[0-9a-f]{64}$/.test(sha)) {
        skipped.push({ id, reason: "缺少内容哈希，无法确认重复" });
        continue;
      }
      if (r.status !== "ready" && r.status !== "processing") {
        skipped.push({ id, reason: "当前状态不能按重复清理" });
        continue;
      }
      const keep = await q1<{ id: string }>(
        "SELECT id FROM vod_uploads WHERE sha256 = ? AND id NOT IN (?) AND status = 'ready' LIMIT 1",
        [sha, ids],
      );
      if (!keep) {
        skipped.push({ id, reason: "删除后这一组就没有保留的视频了（每组至少保留一条）" });
        continue;
      }
      keepIds.set(id, String(keep.id));
      removable.push(id);
    }
    let removed = 0;
    for (const id of removable) {
      try {
        const ok = await this.deleteUploadById(id, actor, {
          action: "dedup_cleanup",
          detail: { keepId: keepIds.get(id) ?? null },
        });
        if (ok) removed += 1;
        else skipped.push({ id, reason: "视频不存在" });
      } catch (e) {
        skipped.push({ id, reason: e instanceof Error ? e.message : "删除失败" });
      }
    }
    return { removed, skipped };
  }

  /** 把列表行变成给后台页面的条目（附上标签、上传 / 转码进度） */
  private async toItems(rows: ListRow[]): Promise<VodUploadItem[]> {
    const tagMap = await listContentTagsBatch(
      "vod",
      rows.filter((r) => r.vod_id).map((r) => r.vod_id as string),
    );
    const out: VodUploadItem[] = [];
    for (const r of rows) {
      const ready = !!r.vod_id;
      const status = r.status as UploadStatus;
      const size = Number(r.size ?? 0);
      // 「上传中」的进度看磁盘上已落盘的分片；「处理中」的进度（转码）在内存里
      let progress: number | null = null;
      if (status === "uploading") {
        const got = await F.listParts(r.id, size, Number(r.chunk_size) || U.CHUNK_SIZE);
        const bytes = got.reduce((n, i) => n + U.chunkExpectedSize(size, i, Number(r.chunk_size) || U.CHUNK_SIZE), 0);
        progress = size > 0 ? Math.floor((bytes / size) * 100) : 0;
      } else if (status === "processing") {
        progress = this.processor.progressOf(r.id) ?? null;
      }
      const num = (v: string | number | null | undefined): number | null => (v === null || v === undefined ? null : Number(v));
      out.push({
        id: r.id,
        vodId: r.vod_id ?? null,
        title: ready ? String(r.vod_name ?? "") : r.title,
        category: ready ? String(r.vod_category ?? "") : r.category,
        sort: Number(ready ? (r.vod_sort ?? 0) : (r.sort ?? 0)),
        tagIds: ready
          ? (tagMap.get(r.vod_id ?? "") ?? [])
          : String(r.tag_ids ?? "")
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean),
        fileName: r.file_name,
        size,
        fileSize: num(r.file_size),
        status,
        error: r.error ?? null,
        durationMs: num(r.duration_ms),
        width: num(r.width),
        height: num(r.height),
        transcoded: Number(r.transcoded ?? 0) === 1,
        cover: ready ? (r.cover ?? null) : null,
        playCount: Number(r.play_count ?? 0),
        progress,
        createdAt: Number(r.created_at ?? 0),
        updatedAt: Number(r.updated_at ?? r.created_at ?? 0),
        uploadedBy: r.uploaded_by ?? null,
        uploaderName: String(r.uploader_name ?? ""),
        uploaderUsername: String(r.uploader_username ?? ""),
        sourceType: r.source_type === "local_import" ? "local_import" : "web",
        sourcePath: r.source_path ?? null,
        sha256: r.sha256 ?? null,
        ext: String(r.ext ?? ""),
        mime: r.mime ?? null,
        vcodec: r.vcodec ?? null,
        acodec: r.acodec ?? null,
      });
    }
    return out;
  }

  /** 改标题 / 分类 / 排序 / 标签：已入库的改影视条目（以它为准），没入库的改上传记录 */
  async update(
    idRaw: string,
    patch: { title?: string; category?: string; sort?: number; tagIds?: string[] },
    actor?: UploadActorContext,
  ): Promise<VodUploadItem> {
    const id = F.assertUploadId(idRaw);
    const row = await getUpload(id);
    if (!row) throw new BizException(ErrorCode.NOT_FOUND, "视频不存在", 404);

    // 事件里的「旧值」：已入库以影视条目 + content_tags 为准，未入库以上传记录为准
    const vodBefore = row.vodId ? await getVodSource(row.vodId).catch(() => null) : null;
    let beforeTags = row.tagIds;
    if (row.vodId) {
      const tagMap = await listContentTagsBatch("vod", [row.vodId]).catch(() => null);
      if (tagMap?.has(row.vodId)) beforeTags = tagMap.get(row.vodId) ?? [];
    }
    const before = {
      title: vodBefore?.name ?? row.title,
      category: vodBefore?.category ?? row.category,
      sort: Number(vodBefore?.sort ?? row.sort ?? 0),
      tagIds: beforeTags,
    };
    const changes: Record<string, { from: unknown; to: unknown }> = {};

    const fields: Record<string, unknown> = {};
    const vodPatch: Parameters<typeof updateVodSource>[1] = {};
    if (patch.title !== undefined) {
      const title = String(patch.title).trim().slice(0, 128);
      if (!title) throw new BizException(ErrorCode.INVALID_AMOUNT, "标题不能为空");
      fields.title = title;
      vodPatch.name = title;
      if (title !== before.title) changes.title = { from: before.title, to: title };
    }
    if (patch.category !== undefined) {
      const category = String(patch.category).trim().slice(0, 32) || "电影";
      fields.category = category;
      vodPatch.category = category;
      if (category !== before.category) changes.category = { from: before.category, to: category };
    }
    if (patch.sort !== undefined) {
      const sort = Math.floor(Number(patch.sort) || 0);
      fields.sort = sort;
      vodPatch.sort = sort;
      if (sort !== before.sort) changes.sort = { from: before.sort, to: sort };
    }
    if (patch.tagIds !== undefined) {
      const tags = cleanTags(patch.tagIds);
      fields.tag_ids = tags.join(",");
      vodPatch.tagIds = tags;
      if (JSON.stringify(tags) !== JSON.stringify(before.tagIds)) {
        changes.tagIds = { from: before.tagIds, to: tags };
      }
    }
    if (row.vodId && Object.keys(vodPatch).length > 0) await updateVodSource(row.vodId, vodPatch);
    await updateUploadFields(id, fields);
    const rows = await q<ListRow>(
      `SELECT vu.id, vu.vod_id, vu.title, vu.category, vu.sort, vu.tag_ids, vu.file_name, vu.size, vu.file_size, vu.chunk_size,
              vu.duration_ms, vu.width, vu.height, vu.transcoded, vu.status, vu.error, vu.created_at, vu.updated_at,
              vu.uploaded_by, vu.source_type, vu.source_path, vu.sha256, vu.ext, vu.mime, vu.vcodec, vu.acodec,
              v.name AS vod_name, v.category AS vod_category, v.sort AS vod_sort, v.cover, v.play_count,
              u.name AS uploader_name, u.username AS uploader_username
       FROM vod_uploads vu LEFT JOIN vod_sources v ON v.id = vu.vod_id
       LEFT JOIN users u ON u.id = vu.uploaded_by WHERE vu.id = ? LIMIT 1`,
      [id],
    );
    const items = await this.toItems(rows);
    if (items.length === 0) throw new BizException(ErrorCode.NOT_FOUND, "视频不存在", 404);
    const item = items[0]!;
    await recordUploadEvent({
      uploadId: id,
      vodId: item.vodId ?? row.vodId,
      title: item.title,
      fileName: row.fileName,
      action: "upload_update",
      actorId: actor?.actorId ?? null,
      ip: actor?.ip ?? null,
      detail: { changes },
    });
    return item;
  }

  /** 删除（连文件一起）；正在处理的会先取消。可以传多个：批量删除 */
  async remove(
    idsRaw: unknown,
    actor?: UploadActorContext,
    opts?: { batch?: boolean },
  ): Promise<{ removed: number }> {
    const ids = Array.isArray(idsRaw) ? idsRaw.map((s) => String(s ?? "").trim()).filter(Boolean) : [];
    if (ids.length === 0 || ids.length > 100) throw new BizException(ErrorCode.INVALID_AMOUNT, "没有要删除的视频");
    const batch = opts?.batch ?? ids.length > 1;
    let removed = 0;
    for (const raw of ids) {
      const ok = await this.deleteUploadById(raw, actor, {
        action: batch ? "upload_delete_batch" : "upload_delete",
        detail: batch ? { batch: true } : undefined,
      });
      if (ok) removed += 1;
    }
    return { removed };
  }

  /** 删除单条上传（含文件 / 影视条目 / 记录）并按需写审计事件；不删除本地导入的原始源文件 */
  private async deleteUploadById(
    raw: string,
    actor?: UploadActorContext,
    event?: { action: string; detail?: Record<string, unknown> },
  ): Promise<boolean> {
    if (!F.UPLOAD_ID_RE.test(raw)) return false;
    const row = await getUpload(raw);
    if (!row) return false;
    const snapshot = snapshotOf(row);
    this.processor.cancel(raw);
    await F.removeUploadFiles(raw);
    if (row.vodId) await deleteVodSource(row.vodId); // 连带删标签映射
    await exec("DELETE FROM vod_uploads WHERE id = ?", [raw]);
    if (event) {
      await recordUploadEvent({
        uploadId: raw,
        vodId: row.vodId,
        title: row.title,
        fileName: row.fileName,
        action: event.action,
        actorId: actor?.actorId ?? null,
        ip: actor?.ip ?? null,
        detail: { ...snapshot, ...(event.detail ?? {}) },
      });
    }
    return true;
  }

  /** 处理失败的重试（原片还在才行） */
  async reprocess(idRaw: string, actor?: UploadActorContext): Promise<{ id: string; status: UploadStatus }> {
    const id = F.assertUploadId(idRaw);
    const row = await getUpload(id);
    if (!row) throw new BizException(ErrorCode.NOT_FOUND, "视频不存在", 404);
    if (row.status !== "failed") throw new BizException(ErrorCode.CONFLICT, "只有处理失败的视频可以重试");
    let hasSource = (await F.findOutput(id)) !== null || (await F.fileExists(F.sourcePath(id, row.ext)));
    if (!hasSource && row.sourceType === "local_import" && row.sourcePath) {
      // 本地导入：复制副本可能已被失败清理掉，但只要导入根里的源文件还在就能重试
      hasSource = await Local.importSourceExists(row.sourcePath);
    }
    if (!hasSource) throw new BizException(ErrorCode.INVALID_AMOUNT, "原文件已经不在了，请重新上传");
    await updateUploadFields(id, { status: "processing", error: null });
    await recordUploadEvent({
      uploadId: id,
      vodId: row.vodId,
      title: row.title,
      fileName: row.fileName,
      action: "reprocess",
      actorId: actor?.actorId ?? null,
      ip: actor?.ip ?? null,
      detail: { previousError: row.error, sourceType: row.sourceType },
    });
    this.processor.enqueue(id);
    return { id, status: "processing" };
  }

  /**
   * 给会员签发播放地址（调用方已做过会员校验）：网页播放器和 App 都不带请求头，凭据放在地址里。
   * 地址做成「按 6 小时窗口共享」的稳定 URL（同一视频所有观众拿到同一个 token）+ 带 .mp4/.webm 扩展名，
   * 这样 CDN 可以跨观众缓存整段视频，而不是每个观众一个 URL、全部回源 Node。
   * base 是站点地址，按「这次请求访问的主机」给（见 site-base.ts）：不传用配置的站点对外地址。
   */
  async signPlayUrl(vodId: string, userId: string, base?: string): Promise<string> {
    void userId; // 会员资格由调用方在签发前校验；媒体地址本身不再绑定具体用户（与原先的校验口径一致）
    const row = await getUploadByVodId(vodId);
    if (!row) throw new BizException(ErrorCode.NOT_FOUND, "影片不存在", 404);
    if (row.status !== "ready" || !row.filePath) {
      throw new BizException(
        ErrorCode.CONFLICT,
        row.status === "failed" ? "这个视频处理失败，暂时无法观看" : "这个视频还在处理中，请稍后再看",
      );
    }
    const token = await signSharedJwt(
      { sub: "shared", scope: "vod", vod: vodId },
      VOD_SHARED_TOKEN_WINDOW_S,
    );
    const ext = /\.webm$/i.test(row.filePath) ? "webm" : "mp4";
    return `${(base ?? (await getAppBaseUrl())).replace(/\/+$/, "")}/api/vod-media/${vodId}/${token}/video.${ext}`;
  }

  /** 播放地址里的令牌是否有效且指向这一条视频 */
  async verifyMediaToken(token: string, vodId: string): Promise<boolean> {
    const payload = await verifyJwt(String(token ?? ""));
    return !!payload && payload.scope === "vod" && payload.vod === vodId && typeof payload.sub === "string";
  }

  /** 成品文件的绝对路径（目录之外的一律不当真）；没有返回 null */
  async resolveMediaFile(vodId: string): Promise<string | null> {
    const row = await getUploadByVodId(String(vodId ?? ""));
    if (!row?.filePath || row.status !== "ready") return null;
    const root = F.vodRoot();
    const abs = path.resolve(root, row.filePath);
    if (abs !== root && !abs.startsWith(root + path.sep)) return null;
    return (await F.fileExists(abs)) ? abs : null;
  }

  async resolveCoverFile(uploadIdRaw: string): Promise<string | null> {
    const id = F.assertUploadId(uploadIdRaw);
    const p = F.coverPath(id);
    return (await F.fileExists(p)) ? p : null;
  }

  private async maxBytes(raw: string | undefined | null): Promise<number> {
    const mb = Math.floor(Number(raw));
    return (Number.isFinite(mb) && mb > 0 ? Math.min(mb, 1024 * 1024) : 5120) * U.MB;
  }
}

interface ListRow {
  id: string;
  sha256?: string | null;
  vod_id: string | null;
  title: string;
  category: string;
  sort: string | number;
  tag_ids: string | null;
  file_name: string;
  size: string | number;
  file_size: string | number | null;
  chunk_size: string | number | null;
  duration_ms: string | number | null;
  width: string | number | null;
  height: string | number | null;
  transcoded: string | number | null;
  status: UploadStatus | string;
  error: string | null;
  created_at: string | number;
  updated_at?: string | number | null;
  uploaded_by?: string | null;
  source_type?: string | null;
  source_path?: string | null;
  ext?: string | null;
  mime?: string | null;
  vcodec?: string | null;
  acodec?: string | null;
  uploader_name?: string | null;
  uploader_username?: string | null;
  vod_name: string | null;
  vod_category: string | null;
  vod_sort: string | number | null;
  cover: string | null;
  play_count: string | number | null;
}
