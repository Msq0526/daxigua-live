import { Injectable } from "@nestjs/common";
import * as fs from "fs";
import * as path from "path";
import { randomBytes } from "crypto";
import { ErrorCode, Keys, maskSensitive } from "@starlive/shared";
import { genId, writeAdminAuditLog } from "../common/audit";
import { BizException } from "../common/errors";
import { redis } from "../common/redis";
import {
  countMomentComments,
  countMomentPosts,
  createMomentComment,
  createMomentPost,
  createMomentReport,
  deleteMomentComment,
  deleteMomentPost,
  getMomentComment,
  getMomentPost,
  getMomentReport,
  hasPendingMomentReport,
  imagesOf,
  likedPostIds,
  listMomentComments,
  listMomentPosts,
  listMomentReports,
  processMomentReport,
  setMomentCommentReview,
  setMomentPostReview,
  toggleMomentLike,
  type MomentCommentRow,
  type MomentPostRow,
  type MomentReportRow,
} from "./moments-store";

export const MOMENTS_DIR = path.resolve(process.cwd(), "apps/server/uploads/moments");
export const MOMENTS_IMAGE_PREFIX = "/uploads-moments/";
export const MAX_POST_IMAGES = 9;
export const MAX_IMAGE_SIZE = 8 * 1024 * 1024;
export const MAX_POST_TITLE_LENGTH = 100;
export const MAX_POST_LENGTH = 2000;
export const MAX_COMMENT_LENGTH = 300;

const IMAGE_EXT: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
};

const IMAGE_URL_RE = /^\/uploads-moments\/[A-Za-z0-9_-]+\.(png|jpg|jpeg|webp|gif)$/;

export function validateMomentImage(
  file: { mimetype?: string; size?: number; buffer?: Buffer } | undefined,
): string {
  const mimetype = file?.mimetype ?? "";
  const ext = IMAGE_EXT[mimetype];
  if (!ext) throw new BizException(ErrorCode.INVALID_AMOUNT, "仅支持 png / jpeg / webp / gif 图片");
  const buffer = file?.buffer;
  if (!buffer || buffer.length === 0) throw new BizException(ErrorCode.INVALID_AMOUNT, "图片内容为空");
  if ((file?.size ?? buffer.length) > MAX_IMAGE_SIZE) {
    throw new BizException(ErrorCode.INVALID_AMOUNT, "单张图片不能超过 8MB");
  }
  const b = buffer;
  const isPng = b.length > 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47;
  const isJpg = b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
  const isWebp =
    b.length > 12 && b.toString("ascii", 0, 4) === "RIFF" && b.toString("ascii", 8, 12) === "WEBP";
  const isGif =
    b.length > 6 && (b.toString("ascii", 0, 6) === "GIF87a" || b.toString("ascii", 0, 6) === "GIF89a");
  const ok =
    mimetype === "image/png" ? isPng :
    mimetype === "image/jpeg" ? isJpg :
    mimetype === "image/webp" ? isWebp : isGif;
  if (!ok) throw new BizException(ErrorCode.INVALID_AMOUNT, "图片内容与类型不符");
  return ext;
}

function normalizeBase(base: string | undefined): string {
  return String(base ?? "").replace(/\/+$/, "");
}

function imageUrl(base: string, rel: string): string {
  if (/^https?:\/\//i.test(rel)) return rel;
  return `${normalizeBase(base)}${rel.startsWith("/") ? rel : `/${rel}`}`;
}

function postAuthor(row: MomentPostRow) {
  return {
    id: row.user_id,
    name: row.user_name || row.user_username || "用户",
    avatarUrl: row.user_avatar || "",
  };
}

export function momentPostView(
  row: MomentPostRow,
  base: string,
  opts: { liked?: boolean; admin?: boolean } = {},
) {
  return {
    id: row.id,
    title: row.title || "",
    content: row.content,
    images: imagesOf(row.images_json).map((u) => imageUrl(base, u)),
    status: row.status,
    rejectReason: row.reject_reason || "",
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    reviewedAt: row.reviewed_at == null ? null : Number(row.reviewed_at),
    author: {
      ...postAuthor(row),
      ...(opts.admin ? { username: row.user_username || "" } : {}),
    },
    likeCount: Number(row.like_count ?? 0),
    commentCount: Number(row.comment_count ?? 0),
    liked: !!opts.liked,
    ...(opts.admin
      ? { reviewedBy: row.reviewed_by ?? null, userId: row.user_id }
      : {}),
  };
}

export function momentCommentView(row: MomentCommentRow, opts: { admin?: boolean } = {}) {
  return {
    id: row.id,
    postId: row.post_id,
    content: row.content,
    status: row.status,
    rejectReason: row.status === "rejected" ? row.reject_reason || "" : "",
    createdAt: Number(row.created_at),
    author: {
      id: row.user_id,
      name: row.user_name || row.user_username || "用户",
      avatarUrl: row.user_avatar || "",
      ...(opts.admin ? { username: row.user_username || "" } : {}),
    },
    ...(opts.admin
      ? {
          reviewedBy: row.reviewed_by ?? null,
          reviewedAt: row.reviewed_at == null ? null : Number(row.reviewed_at),
          postContent: row.post_content ?? "",
        }
      : {}),
  };
}

@Injectable()
export class MomentsService {
  ensureDir(): void {
    fs.mkdirSync(MOMENTS_DIR, { recursive: true });
  }

  /** 简单的每用户小时限额（Redis 异常时放行，不因限流组件坏了阻断业务） */
  private async hitLimit(bucket: string, userId: string, max: number, ttlSec: number): Promise<void> {
    try {
      const key = `moments:${bucket}:${userId}`;
      const n = await redis().incr(key);
      if (n === 1) await redis().expire(key, ttlSec);
      if (n > max) {
        throw new BizException(ErrorCode.RATE_LIMITED, "操作太频繁，请稍后再试", 429);
      }
    } catch (e) {
      if (e instanceof BizException) throw e;
    }
  }

  /** 上传一张瓜友圈配图：返回相对地址（待发帖时一起提交） */
  async uploadImage(
    file: { mimetype?: string; size?: number; buffer?: Buffer } | undefined,
    userId: string,
  ): Promise<{ url: string }> {
    await this.hitLimit("upload", userId, 30, 3600);
    const ext = validateMomentImage(file);
    this.ensureDir();
    const fileName = `mimg_${Date.now()}_${randomBytes(8).toString("hex")}.${ext}`;
    fs.writeFileSync(path.join(MOMENTS_DIR, fileName), file!.buffer!);
    return { url: `${MOMENTS_IMAGE_PREFIX}${fileName}` };
  }

  private async assertNoSensitiveWords(text: string, what: string): Promise<void> {
    if (!text) return;
    const words = await redis().smembers(Keys.adminSensitiveWords).catch(() => [] as string[]);
    if (!words.length) return;
    const hit = maskSensitive(text, words);
    if (hit.hits > 0) {
      throw new BizException(ErrorCode.INVALID_AMOUNT, `${what}包含敏感词，请修改后再发布`);
    }
  }

  private cleanContent(raw: unknown, max: number, what: string): string {
    if (typeof raw !== "string") return "";
    const text = raw.replace(/\r\n/g, "\n").trim();
    if (text.length > max) {
      throw new BizException(ErrorCode.INVALID_AMOUNT, `${what}最多 ${max} 个字`);
    }
    return text;
  }

  private cleanImages(raw: unknown): string[] {
    if (raw == null) return [];
    if (!Array.isArray(raw)) throw new BizException(ErrorCode.INVALID_AMOUNT, "图片格式不对");
    const out: string[] = [];
    for (const item of raw) {
      if (typeof item !== "string" || !IMAGE_URL_RE.test(item)) {
        throw new BizException(ErrorCode.INVALID_AMOUNT, "图片地址无效，请重新上传");
      }
      if (!out.includes(item)) out.push(item);
    }
    if (out.length > MAX_POST_IMAGES) {
      throw new BizException(ErrorCode.INVALID_AMOUNT, `最多上传 ${MAX_POST_IMAGES} 张图片`);
    }
    return out;
  }

  async createPost(
    userId: string,
    input: { title?: unknown; content?: unknown; images?: unknown },
    base: string,
  ) {
    const title = this.cleanContent(input.title, MAX_POST_TITLE_LENGTH, "标题").replace(/\s+/g, " ");
    if (!title) throw new BizException(ErrorCode.INVALID_AMOUNT, "请填写标题");
    const content = this.cleanContent(input.content, MAX_POST_LENGTH, "正文");
    const images = this.cleanImages(input.images);
    if (!content && images.length === 0) {
      throw new BizException(ErrorCode.INVALID_AMOUNT, "写点正文或上传图片再发布吧");
    }
    await this.assertNoSensitiveWords(`${title}\n${content}`, "标题或正文");
    await this.hitLimit("post", userId, 20, 3600);
    const row = await createMomentPost({ userId, title, content, images });
    return momentPostView(row, base);
  }

  async feed(viewerId: string, page: number, pageSize: number, base: string) {
    const size = Math.min(Math.max(Math.trunc(pageSize) || 20, 1), 50);
    const p = Math.max(Math.trunc(page) || 1, 1);
    const rows = await listMomentPosts({
      status: "approved",
      limit: size + 1,
      offset: (p - 1) * size,
    });
    const hasMore = rows.length > size;
    const items = rows.slice(0, size);
    const liked = await likedPostIds(viewerId, items.map((r) => r.id));
    return {
      items: items.map((r) => momentPostView(r, base, { liked: liked.has(r.id) })),
      page: p,
      pageSize: size,
      hasMore,
    };
  }

  async myPosts(viewerId: string, page: number, pageSize: number, base: string) {
    const size = Math.min(Math.max(Math.trunc(pageSize) || 20, 1), 50);
    const p = Math.max(Math.trunc(page) || 1, 1);
    const [rows, total] = await Promise.all([
      listMomentPosts({
        userId: viewerId,
        limit: size,
        offset: (p - 1) * size,
      }),
      countMomentPosts(undefined, viewerId),
    ]);
    const liked = await likedPostIds(viewerId, rows.map((r) => r.id));
    return {
      items: rows.map((r) => momentPostView(r, base, { liked: liked.has(r.id) })),
      page: p,
      pageSize: size,
      total,
      hasMore: p * size < total,
    };
  }

  private async removeImagesIfUnused(images: string[]): Promise<void> {
    for (const rel of images) {
      if (!IMAGE_URL_RE.test(rel)) continue;
      const like = `%${rel}%`;
      const used = await import("../common/mysql").then((m) =>
        m.q1<{ n: string | number }>(
          "SELECT COUNT(*) AS n FROM moments_posts WHERE images_json LIKE ?",
          [like],
        ),
      );
      if (Number(used?.n ?? 0) > 0) continue;
      const fileName = path.basename(rel);
      try {
        fs.unlinkSync(path.join(MOMENTS_DIR, fileName));
      } catch {
        /* 文件已不存在 */
      }
    }
  }

  async deleteOwnPost(userId: string, id: string): Promise<{ ok: true }> {
    const row = await getMomentPost(id);
    if (!row) throw new BizException(ErrorCode.NOT_FOUND, "动态不存在", 404);
    if (row.user_id !== userId) throw new BizException(ErrorCode.FORBIDDEN, "只能删除自己的动态", 403);
    await deleteMomentPost(id);
    await this.removeImagesIfUnused(imagesOf(row.images_json)).catch(() => undefined);
    return { ok: true };
  }

  async toggleLike(userId: string, postId: string) {
    const post = await getMomentPost(postId);
    if (!post || post.status !== "approved") {
      throw new BizException(ErrorCode.NOT_FOUND, "动态不存在或未通过审核", 404);
    }
    return toggleMomentLike(postId, userId);
  }

  async addComment(
    userId: string,
    postId: string,
    input: { content?: unknown },
  ) {
    const post = await getMomentPost(postId);
    if (!post || post.status !== "approved") {
      throw new BizException(ErrorCode.NOT_FOUND, "动态不存在或未通过审核", 404);
    }
    const content = this.cleanContent(input.content, MAX_COMMENT_LENGTH, "评论");
    if (!content) throw new BizException(ErrorCode.INVALID_AMOUNT, "评论不能为空");
    await this.assertNoSensitiveWords(content, "评论");
    await this.hitLimit("comment", userId, 120, 3600);
    const row = await createMomentComment({ postId, userId, content });
    return momentCommentView(row);
  }

  async listComments(
    viewerId: string,
    postId: string,
    page: number,
    pageSize: number,
  ) {
    const post = await getMomentPost(postId);
    if (!post || (post.status !== "approved" && post.user_id !== viewerId)) {
      throw new BizException(ErrorCode.NOT_FOUND, "动态不存在或未通过审核", 404);
    }
    const size = Math.min(Math.max(Math.trunc(pageSize) || 50, 1), 100);
    const p = Math.max(Math.trunc(page) || 1, 1);
    const rows = await listMomentComments({
      postId,
      viewerId,
      limit: size,
      offset: (p - 1) * size,
    });
    return {
      items: rows.map((r) => ({
        ...momentCommentView(r),
        pending: r.status === "pending",
      })),
      page: p,
      pageSize: size,
    };
  }

  async deleteOwnComment(userId: string, id: string): Promise<{ ok: true }> {
    const row = await getMomentComment(id);
    if (!row) throw new BizException(ErrorCode.NOT_FOUND, "评论不存在", 404);
    if (row.user_id !== userId) {
      throw new BizException(ErrorCode.FORBIDDEN, "只能删除自己的评论", 403);
    }
    await deleteMomentComment(id);
    return { ok: true };
  }

  async report(
    reporterId: string,
    target: { postId?: string; commentId?: string },
    reasonRaw: unknown,
  ): Promise<{ id: string }> {
    const reason = typeof reasonRaw === "string" ? reasonRaw.trim().slice(0, 300) : "";
    if (!reason) throw new BizException(ErrorCode.INVALID_AMOUNT, "请填写举报原因");
    if (!target.postId && !target.commentId) {
      throw new BizException(ErrorCode.INVALID_AMOUNT, "举报目标无效");
    }
    if (target.postId) {
      const post = await getMomentPost(target.postId);
      if (!post) throw new BizException(ErrorCode.NOT_FOUND, "动态不存在", 404);
    }
    if (target.commentId) {
      const cmt = await getMomentComment(target.commentId);
      if (!cmt) throw new BizException(ErrorCode.NOT_FOUND, "评论不存在", 404);
    }
    if (
      await hasPendingMomentReport({
        postId: target.postId,
        commentId: target.commentId,
        reporterId,
      })
    ) {
      throw new BizException(ErrorCode.CONFLICT, "你已举报过这条内容，请等待处理", 409);
    }
    return createMomentReport({ ...target, reporterId, reason });
  }

  /* ---------------- 后台审核 ---------------- */

  private normalizeStatus(raw: string | undefined): string | undefined {
    const s = String(raw ?? "").trim();
    return ["pending", "approved", "rejected"].includes(s) ? s : undefined;
  }

  async adminListPosts(statusRaw: string | undefined, page: number, pageSize: number, base: string) {
    const status = this.normalizeStatus(statusRaw);
    const size = Math.min(Math.max(Math.trunc(pageSize) || 20, 1), 100);
    const p = Math.max(Math.trunc(page) || 1, 1);
    const [rows, total] = await Promise.all([
      listMomentPosts({ status, limit: size, offset: (p - 1) * size }),
      countMomentPosts(status),
    ]);
    return {
      items: rows.map((r) => momentPostView(r, base, { admin: true })),
      page: p,
      pageSize: size,
      total,
      hasMore: p * size < total,
    };
  }

  async adminListComments(statusRaw: string | undefined, page: number, pageSize: number) {
    const status = this.normalizeStatus(statusRaw);
    const size = Math.min(Math.max(Math.trunc(pageSize) || 20, 1), 100);
    const p = Math.max(Math.trunc(page) || 1, 1);
    const [rows, total] = await Promise.all([
      listMomentComments({
        status,
        limit: size,
        offset: (p - 1) * size,
      }),
      countMomentComments(status),
    ]);
    // 补上被评论帖子的文字，管理员审核评论时能看到上下文
    const postIds = [...new Set(rows.map((r) => r.post_id))];
    const postMap = new Map<string, MomentPostRow>();
    for (const pid of postIds) {
      const post = await getMomentPost(pid).catch(() => null);
      if (post) postMap.set(pid, post);
    }
    return {
      items: rows.map((r) => {
        const post = postMap.get(r.post_id);
        return {
          ...momentCommentView({ ...r, post_content: post?.content ?? "" }, { admin: true }),
          postTitle: post?.title ?? "",
          postImages: post ? imagesOf(post.images_json) : [],
        };
      }),
      page: p,
      pageSize: size,
      total,
      hasMore: p * size < total,
    };
  }

  async adminReviewPost(
    adminId: string,
    id: string,
    action: string,
    reasonRaw?: string,
  ) {
    if (action !== "approve" && action !== "reject") {
      throw new BizException(ErrorCode.INVALID_AMOUNT, "操作无效");
    }
    const post = await getMomentPost(id);
    if (!post) throw new BizException(ErrorCode.NOT_FOUND, "动态不存在", 404);
    const reason = typeof reasonRaw === "string" ? reasonRaw.trim().slice(0, 200) : "";
    const status = action === "approve" ? "approved" : "rejected";
    await setMomentPostReview(id, status, adminId, reason || "内容不符合社区规范");
    await writeAdminAuditLog("moments_post_review", adminId, {
      id,
      action,
      userId: post.user_id,
      ...(status === "rejected" ? { reason } : {}),
    });
    return { ok: true, id, status };
  }

  async adminReviewComment(
    adminId: string,
    id: string,
    action: string,
    reasonRaw?: string,
  ) {
    if (action !== "approve" && action !== "reject") {
      throw new BizException(ErrorCode.INVALID_AMOUNT, "操作无效");
    }
    const cmt = await getMomentComment(id);
    if (!cmt) throw new BizException(ErrorCode.NOT_FOUND, "评论不存在", 404);
    const reason = typeof reasonRaw === "string" ? reasonRaw.trim().slice(0, 200) : "";
    const status = action === "approve" ? "approved" : "rejected";
    await setMomentCommentReview(id, status, adminId, reason || "内容不符合社区规范");
    await writeAdminAuditLog("moments_comment_review", adminId, {
      id,
      postId: cmt.post_id,
      action,
      userId: cmt.user_id,
    });
    return { ok: true, id, status };
  }

  async adminDeletePost(adminId: string, id: string) {
    const row = await deleteMomentPost(id);
    if (!row) throw new BizException(ErrorCode.NOT_FOUND, "动态不存在", 404);
    await this.removeImagesIfUnused(imagesOf(row.images_json)).catch(() => undefined);
    await writeAdminAuditLog("moments_post_delete", adminId, { id, userId: row.user_id });
    return { ok: true };
  }

  async adminDeleteComment(adminId: string, id: string) {
    const row = await deleteMomentComment(id);
    if (!row) throw new BizException(ErrorCode.NOT_FOUND, "评论不存在", 404);
    await writeAdminAuditLog("moments_comment_delete", adminId, {
      id,
      postId: row.post_id,
      userId: row.user_id,
    });
    return { ok: true };
  }

  async adminListReports(statusRaw: string | undefined, base: string) {
    const s = String(statusRaw ?? "").trim();
    const status = ["pending", "resolved", "dismissed"].includes(s) ? s : undefined;
    const reports = await listMomentReports(status);
    const out: Array<Record<string, unknown>> = [];
    for (const r of reports) {
      let targetKind: "post" | "comment" | "unknown" = "unknown";
      let targetTitle = "";
      let targetContent = "";
      let targetImages: string[] = [];
      let targetAuthor = "";
      let targetStatus = "";
      let postId = r.post_id || "";
      let commentId = r.comment_id || "";
      let postContent = "";
      if (r.post_id) {
        const post = await getMomentPost(r.post_id).catch(() => null);
        if (post) {
          targetKind = "post";
          targetTitle = post.title || "";
          targetContent = post.content;
          targetImages = imagesOf(post.images_json).map((u) => imageUrl(base, u));
          targetAuthor = post.user_name || post.user_username || "用户";
          targetStatus = post.status;
        }
      } else if (r.comment_id) {
        const cmt = await getMomentComment(r.comment_id).catch(() => null);
        if (cmt) {
          targetKind = "comment";
          targetContent = cmt.content;
          targetAuthor = cmt.user_name || cmt.user_username || "用户";
          targetStatus = cmt.status;
          postId = cmt.post_id;
          const post = await getMomentPost(cmt.post_id).catch(() => null);
          postContent = post?.content ?? "";
          targetTitle = post?.title ?? "";
        }
      }
      out.push({
        id: r.id,
        reason: r.reason,
        status: r.status,
        createdAt: Number(r.created_at),
        processedAt: r.processed_at == null ? null : Number(r.processed_at),
        processedBy: r.processed_by ?? null,
        reporter: {
          id: r.reporter_id,
          name: r.reporter_name || r.reporter_username || "用户",
          username: r.reporter_username || "",
        },
        postId,
        commentId,
        targetKind,
        targetTitle,
        targetContent,
        targetImages,
        targetAuthor,
        targetStatus,
        postContent,
      });
    }
    return out;
  }

  async adminProcessReport(
    adminId: string,
    reportId: string,
    action: string,
    deleteContent: boolean,
  ) {
    if (action !== "resolve" && action !== "dismiss") {
      throw new BizException(ErrorCode.INVALID_AMOUNT, "操作无效");
    }
    const report = await getMomentReport(reportId);
    if (!report) throw new BizException(ErrorCode.NOT_FOUND, "举报不存在", 404);
    const ok = await processMomentReport(reportId, action, adminId);
    if (!ok) throw new BizException(ErrorCode.NOT_FOUND, "举报不存在", 404);
    if (deleteContent && action === "resolve") {
      if (report.comment_id) {
        await deleteMomentComment(report.comment_id).catch(() => null);
      } else if (report.post_id) {
        const row = await deleteMomentPost(report.post_id).catch(() => null);
        if (row) await this.removeImagesIfUnused(imagesOf(row.images_json)).catch(() => undefined);
      }
    }
    await writeAdminAuditLog("moments_report_process", adminId, {
      reportId,
      action,
      deleteContent: deleteContent && action === "resolve",
    });
    return { ok: true };
  }
}
