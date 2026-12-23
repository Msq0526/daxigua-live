import { genId } from "../common/audit";
import { exec, q, q1 } from "../common/mysql";

export type MomentsStatus = "pending" | "approved" | "rejected";

export interface MomentPostRow {
  id: string;
  user_id: string;
  title: string;
  content: string;
  images_json: string;
  status: string;
  reject_reason: string;
  created_at: string | number;
  updated_at: string | number;
  reviewed_by: string | null;
  reviewed_at: string | number | null;
  user_name?: string | null;
  user_username?: string | null;
  user_avatar?: string | null;
  like_count?: string | number | null;
  comment_count?: string | number | null;
}

export interface MomentCommentRow {
  id: string;
  post_id: string;
  user_id: string;
  content: string;
  status: string;
  reject_reason: string;
  created_at: string | number;
  updated_at: string | number;
  reviewed_by: string | null;
  reviewed_at: string | number | null;
  user_name?: string | null;
  user_username?: string | null;
  user_avatar?: string | null;
  post_content?: string | null;
}

export interface MomentReportRow {
  id: string;
  post_id: string | null;
  comment_id: string | null;
  reporter_id: string;
  reason: string;
  status: string;
  created_at: string | number;
  processed_by: string | null;
  processed_at: string | number | null;
  reporter_name?: string | null;
  reporter_username?: string | null;
}

const POST_SELECT = `
  SELECT p.*, u.name AS user_name, u.username AS user_username, u.avatar_url AS user_avatar,
         (SELECT COUNT(*) FROM moments_likes l WHERE l.post_id = p.id) AS like_count,
         (SELECT COUNT(*) FROM moments_comments c WHERE c.post_id = p.id AND c.status = 'approved') AS comment_count
  FROM moments_posts p
  LEFT JOIN users u ON u.id = p.user_id`;

const COMMENT_SELECT = `
  SELECT c.*, u.name AS user_name, u.username AS user_username, u.avatar_url AS user_avatar
  FROM moments_comments c
  LEFT JOIN users u ON u.id = c.user_id`;

export function imagesOf(raw: string | null | undefined): string[] {
  try {
    const parsed = JSON.parse(raw || "[]");
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

export async function createMomentPost(input: {
  userId: string;
  title: string;
  content: string;
  images: string[];
}): Promise<MomentPostRow> {
  const now = Date.now();
  const id = genId("mom_");
  await exec(
    `INSERT INTO moments_posts (id, user_id, title, content, images_json, status, reject_reason, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'pending', '', ?, ?)`,
    [id, input.userId, input.title, input.content, JSON.stringify(input.images), now, now],
  );
  return (await getMomentPost(id))!;
}

export async function getMomentPost(id: string): Promise<MomentPostRow | null> {
  return q1<MomentPostRow>(`${POST_SELECT} WHERE p.id = ? LIMIT 1`, [id]);
}

export async function listMomentPosts(opts: {
  status?: string;
  userId?: string;
  limit: number;
  offset: number;
}): Promise<MomentPostRow[]> {
  const where: string[] = [];
  const params: unknown[] = [];
  if (opts.status) {
    where.push("p.status = ?");
    params.push(opts.status);
  }
  if (opts.userId) {
    where.push("p.user_id = ?");
    params.push(opts.userId);
  }
  const sql = `${POST_SELECT}${where.length ? ` WHERE ${where.join(" AND ")}` : ""}
    ORDER BY p.created_at DESC, p.id DESC LIMIT ? OFFSET ?`;
  return q<MomentPostRow>(sql, [...params, opts.limit, opts.offset]);
}

export async function countMomentPosts(status?: string, userId?: string): Promise<number> {
  const where: string[] = [];
  const params: unknown[] = [];
  if (status) {
    where.push("status = ?");
    params.push(status);
  }
  if (userId) {
    where.push("user_id = ?");
    params.push(userId);
  }
  const row = await q1<{ n: string | number }>(
    `SELECT COUNT(*) AS n FROM moments_posts${where.length ? ` WHERE ${where.join(" AND ")}` : ""}`,
    params,
  );
  return Number(row?.n ?? 0);
}

export async function likedPostIds(userId: string, postIds: string[]): Promise<Set<string>> {
  if (postIds.length === 0) return new Set();
  const rows = await q<{ post_id: string }>(
    "SELECT post_id FROM moments_likes WHERE user_id = ? AND post_id IN (?)",
    [userId, postIds],
  );
  return new Set(rows.map((r) => r.post_id));
}

export async function setMomentPostReview(
  id: string,
  status: "approved" | "rejected",
  reviewerId: string,
  reason: string,
): Promise<boolean> {
  const r = await exec(
    `UPDATE moments_posts SET status = ?, reject_reason = ?, reviewed_by = ?, reviewed_at = ?, updated_at = ?
     WHERE id = ?`,
    [status, status === "rejected" ? reason.slice(0, 200) : "", reviewerId, Date.now(), Date.now(), id],
  );
  return Number(r.affectedRows) > 0;
}

export async function deleteMomentPost(id: string): Promise<MomentPostRow | null> {
  const row = await getMomentPost(id);
  if (!row) return null;
  await exec("DELETE FROM moments_likes WHERE post_id = ?", [id]);
  await exec("DELETE FROM moments_comments WHERE post_id = ?", [id]);
  await exec("DELETE FROM moments_posts WHERE id = ?", [id]);
  return row;
}

export async function toggleMomentLike(
  postId: string,
  userId: string,
): Promise<{ liked: boolean; likes: number }> {
  const existing = await q1<{ post_id: string }>(
    "SELECT post_id FROM moments_likes WHERE post_id = ? AND user_id = ? LIMIT 1",
    [postId, userId],
  );
  if (existing) {
    await exec("DELETE FROM moments_likes WHERE post_id = ? AND user_id = ?", [postId, userId]);
  } else {
    await exec(
      "INSERT IGNORE INTO moments_likes (post_id, user_id, created_at) VALUES (?, ?, ?)",
      [postId, userId, Date.now()],
    );
  }
  const row = await q1<{ n: string | number }>(
    "SELECT COUNT(*) AS n FROM moments_likes WHERE post_id = ?",
    [postId],
  );
  return { liked: !existing, likes: Number(row?.n ?? 0) };
}

export async function createMomentComment(input: {
  postId: string;
  userId: string;
  content: string;
}): Promise<MomentCommentRow> {
  const now = Date.now();
  const id = genId("mcmt_");
  await exec(
    `INSERT INTO moments_comments (id, post_id, user_id, content, status, reject_reason, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'pending', '', ?, ?)`,
    [id, input.postId, input.userId, input.content, now, now],
  );
  return (await getMomentComment(id))!;
}

export async function getMomentComment(id: string): Promise<MomentCommentRow | null> {
  return q1<MomentCommentRow>(`${COMMENT_SELECT} WHERE c.id = ? LIMIT 1`, [id]);
}

export async function listMomentComments(opts: {
  postId?: string;
  status?: string;
  viewerId?: string;
  limit: number;
  offset: number;
}): Promise<MomentCommentRow[]> {
  const where: string[] = [];
  const params: unknown[] = [];
  if (opts.postId) {
    where.push("c.post_id = ?");
    params.push(opts.postId);
  }
  if (opts.status) {
    where.push("c.status = ?");
    params.push(opts.status);
  }
  if (opts.viewerId) {
    // 评论区展示：已通过的评论 + 自己待审核的评论（方便作者知道提交成功）
    where.push("(c.status = 'approved' OR c.user_id = ?)");
    params.push(opts.viewerId);
  }
  const sql = `${COMMENT_SELECT}${where.length ? ` WHERE ${where.join(" AND ")}` : ""}
    ORDER BY c.created_at ASC, c.id ASC LIMIT ? OFFSET ?`;
  return q<MomentCommentRow>(sql, [...params, opts.limit, opts.offset]);
}

export async function countMomentComments(status?: string): Promise<number> {
  const row = await q1<{ n: string | number }>(
    `SELECT COUNT(*) AS n FROM moments_comments${status ? " WHERE status = ?" : ""}`,
    status ? [status] : [],
  );
  return Number(row?.n ?? 0);
}

export async function setMomentCommentReview(
  id: string,
  status: "approved" | "rejected",
  reviewerId: string,
  reason: string,
): Promise<boolean> {
  const r = await exec(
    `UPDATE moments_comments SET status = ?, reject_reason = ?, reviewed_by = ?, reviewed_at = ?, updated_at = ?
     WHERE id = ?`,
    [status, status === "rejected" ? reason.slice(0, 200) : "", reviewerId, Date.now(), Date.now(), id],
  );
  return Number(r.affectedRows) > 0;
}

export async function deleteMomentComment(id: string): Promise<MomentCommentRow | null> {
  const row = await getMomentComment(id);
  if (!row) return null;
  await exec("DELETE FROM moments_comments WHERE id = ?", [id]);
  return row;
}

export async function createMomentReport(input: {
  postId?: string;
  commentId?: string;
  reporterId: string;
  reason: string;
}): Promise<{ id: string }> {
  const id = genId("mrp_");
  await exec(
    `INSERT INTO moments_reports (id, post_id, comment_id, reporter_id, reason, status, created_at)
     VALUES (?, ?, ?, ?, ?, 'pending', ?)`,
    [id, input.postId ?? null, input.commentId ?? null, input.reporterId, input.reason, Date.now()],
  );
  return { id };
}

export async function hasPendingMomentReport(input: {
  postId?: string;
  commentId?: string;
  reporterId: string;
}): Promise<boolean> {
  const row = await q1<{ id: string }>(
    `SELECT id FROM moments_reports
     WHERE reporter_id = ? AND status = 'pending'
       AND ((? IS NOT NULL AND post_id = ?) OR (? IS NOT NULL AND comment_id = ?))
     LIMIT 1`,
    [
      input.reporterId,
      input.postId ?? null,
      input.postId ?? null,
      input.commentId ?? null,
      input.commentId ?? null,
    ],
  );
  return !!row;
}

export async function getMomentReport(id: string): Promise<MomentReportRow | null> {
  return q1<MomentReportRow>(
    `SELECT r.*, u.name AS reporter_name, u.username AS reporter_username
     FROM moments_reports r
     LEFT JOIN users u ON u.id = r.reporter_id
     WHERE r.id = ? LIMIT 1`,
    [id],
  );
}

export async function listMomentReports(status?: string): Promise<MomentReportRow[]> {
  const rows = await q<MomentReportRow>(
    `SELECT r.*, u.name AS reporter_name, u.username AS reporter_username
     FROM moments_reports r
     LEFT JOIN users u ON u.id = r.reporter_id
     ${status ? "WHERE r.status = ?" : ""}
     ORDER BY r.created_at DESC LIMIT 200`,
    status ? [status] : [],
  );
  return rows;
}

export async function processMomentReport(
  id: string,
  action: "resolve" | "dismiss",
  adminId: string,
): Promise<boolean> {
  const r = await exec(
    "UPDATE moments_reports SET status = ?, processed_by = ?, processed_at = ? WHERE id = ?",
    [action === "resolve" ? "resolved" : "dismissed", adminId, Date.now(), id],
  );
  return Number(r.affectedRows) > 0;
}
