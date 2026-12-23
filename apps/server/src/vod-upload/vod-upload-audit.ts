import { q, q1, exec } from "../common/mysql";

/**
 * 视频库上传审计事件（表 vod_upload_events，见迁移 042）。
 *
 * - 追加式：视频删除后事件仍保留，用于「上传历史 / 上传用户 / 详细时间线」。
 * - 事件写入不得影响上传 / 处理主流程：recordUploadEvent 内部 try/catch，失败最多打日志。
 * - actor 快照：管理员操作写 actor_id 并尽量查 users.name / username；系统 / 处理器事件 actor_id = NULL，
 *   actor_name = '系统'（前端按此显示）。
 */

export interface UploadActorContext {
  actorId?: string | null;
  ip?: string | null;
}

export interface UploadEventInput {
  uploadId?: string | null;
  vodId?: string | null;
  title?: string | null;
  fileName?: string | null;
  action: string;
  actorId?: string | null;
  actorName?: string | null;
  actorUsername?: string | null;
  detail?: unknown;
  ip?: string | null;
}

export interface UploadAuditItem {
  id: number;
  uploadId: string | null;
  vodId: string | null;
  title: string;
  fileName: string;
  action: string;
  actorId: string | null;
  actorName: string;
  actorUsername: string;
  detail: unknown | null;
  ip: string | null;
  createdAt: number;
}

export interface UploadAuditQuery {
  action?: string;
  actorId?: string;
  uploadId?: string;
  kw?: string;
  from?: string | number | null;
  to?: string | number | null;
  page?: string | number | null;
  pageSize?: string | number | null;
}

function isTestEnv(): boolean {
  return process.env.NODE_ENV === "test" || !!process.env.VITEST;
}

function str(v: unknown, max: number): string {
  return String(v ?? "").slice(0, max);
}

function nullableStr(v: unknown, max: number): string | null {
  const s = String(v ?? "").trim();
  if (!s) return null;
  return s.slice(0, max);
}

function parseTimestamp(raw: unknown): number | null {
  if (raw === null || raw === undefined || raw === "") return null;
  const n = Number(raw);
  if (!Number.isFinite(n)) return null;
  return Math.max(0, Math.floor(n));
}

/**
 * 写一条追加式审计事件。绝不抛错（try/catch），生产环境失败会打一条 warn 方便排查；
 * 测试环境静默（mock DB 不认这条 SQL 时不会刷屏）。
 */
export async function recordUploadEvent(input: UploadEventInput): Promise<void> {
  try {
    const actorId = nullableStr(input.actorId, 64);
    let actorName = str(input.actorName ?? "", 128);
    let actorUsername = str(input.actorUsername ?? "", 64);
    if (actorId && (!actorName || !actorUsername)) {
      // 快照操作人昵称 / 用户名；查询失败不影响事件本身（查询接口还有兜底补全）
      try {
        const u = await q1<{ name: string | null; username: string | null }>(
          "SELECT name, username FROM users WHERE id = ? LIMIT 1",
          [actorId],
        );
        if (u) {
          if (!actorName) actorName = str(u.name ?? "", 128);
          if (!actorUsername) actorUsername = str(u.username ?? "", 64);
        }
      } catch {
        /* 查不到用户时保留空快照 */
      }
    }
    if (!actorId && !actorName) actorName = "系统";

    let detail: string | null = null;
    if (input.detail !== undefined && input.detail !== null) {
      try {
        detail = JSON.stringify(input.detail);
      } catch {
        detail = String(input.detail);
      }
      // TEXT 列最多 64KB（utf8mb4 多字节字符按字节算）：留给详情对象足够空间，避免超长写库失败
      if (detail.length > 16000) detail = detail.slice(0, 16000);
    }

    await exec(
      `INSERT INTO vod_upload_events
         (upload_id, vod_id, title, file_name, action, actor_id, actor_name, actor_username, detail, ip, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        nullableStr(input.uploadId, 40),
        nullableStr(input.vodId, 40),
        str(input.title ?? "", 255),
        str(input.fileName ?? "", 255),
        str(input.action, 48) || "unknown",
        actorId,
        actorName,
        actorUsername,
        detail,
        nullableStr(input.ip, 64),
        Date.now(),
      ],
    );
  } catch (e) {
    if (!isTestEnv()) {
      // eslint-disable-next-line no-console
      console.warn(`[vod-upload] 写审计事件失败：${e instanceof Error ? e.message : String(e)}`);
    }
  }
}

/**
 * 查询全局上传历史 / 审计事件（按 created_at DESC, id DESC）。
 * 也用于单条视频的时间线：传 uploadId 即可。
 */
export async function listUploadEvents(params: UploadAuditQuery): Promise<{
  total: number;
  items: UploadAuditItem[];
}> {
  const action = String(params?.action ?? "").trim().slice(0, 48);
  const actorId = String(params?.actorId ?? "").trim().slice(0, 64);
  const uploadId = String(params?.uploadId ?? "").trim().slice(0, 40);
  const kw = String(params?.kw ?? "").trim().slice(0, 100);
  const from = parseTimestamp(params?.from);
  const to = parseTimestamp(params?.to);

  const where: string[] = [];
  const args: unknown[] = [];
  if (action) {
    where.push("action = ?");
    args.push(action);
  }
  if (actorId) {
    where.push("actor_id = ?");
    args.push(actorId);
  }
  if (uploadId) {
    where.push("upload_id = ?");
    args.push(uploadId);
  }
  if (kw) {
    where.push(
      "(title LIKE ? OR file_name LIKE ? OR actor_name LIKE ? OR actor_username LIKE ? OR upload_id LIKE ?)",
    );
    args.push(`%${kw}%`, `%${kw}%`, `%${kw}%`, `%${kw}%`, `%${kw}%`);
  }
  if (from !== null) {
    where.push("created_at >= ?");
    args.push(from);
  }
  if (to !== null) {
    where.push("created_at <= ?");
    args.push(to);
  }
  const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";

  const pageSize = Math.max(1, Math.min(200, Math.floor(Number(params?.pageSize) || 50)));
  const page = Math.max(1, Math.floor(Number(params?.page) || 1));

  const total = Number(
    (await q1<{ n: number }>(`SELECT COUNT(*) AS n FROM vod_upload_events ${whereSql}`, args))?.n ?? 0,
  );
  const rows = await q<RawEventRow>(
    `SELECT id, upload_id, vod_id, title, file_name, action, actor_id, actor_name, actor_username, detail, ip, created_at
     FROM vod_upload_events
     ${whereSql}
     ORDER BY created_at DESC, id DESC
     LIMIT ? OFFSET ?`,
    [...args, pageSize, (page - 1) * pageSize],
  );

  const items: UploadAuditItem[] = rows.map((r) => {
    let detail: unknown | null = null;
    const rawDetail = r.detail;
    if (rawDetail !== null && rawDetail !== undefined && rawDetail !== "") {
      if (typeof rawDetail === "string") {
        try {
          detail = JSON.parse(rawDetail);
        } catch {
          detail = rawDetail;
        }
      } else {
        detail = rawDetail;
      }
    }
    return {
      id: Number(r.id ?? 0),
      uploadId: r.upload_id ?? null,
      vodId: r.vod_id ?? null,
      title: String(r.title ?? ""),
      fileName: String(r.file_name ?? ""),
      action: String(r.action ?? ""),
      actorId: r.actor_id ?? null,
      actorName: String(r.actor_name ?? ""),
      actorUsername: String(r.actor_username ?? ""),
      detail,
      ip: r.ip ?? null,
      createdAt: Number(r.created_at ?? 0),
    };
  });

  // 可选兜底：事件快照缺操作人昵称 / 用户名但有 actor_id 时，用 users 当前资料补全（批量查询）
  const missing = [
    ...new Set(
      items
        .filter((it) => it.actorId && (!it.actorName || !it.actorUsername))
        .map((it) => it.actorId as string),
    ),
  ];
  if (missing.length > 0) {
    try {
      const users = await q<{ id: string; name: string | null; username: string | null }>(
        "SELECT id, name, username FROM users WHERE id IN (?)",
        [missing],
      );
      const byId = new Map(users.map((u) => [String(u.id), u]));
      for (const it of items) {
        if (!it.actorId) continue;
        const u = byId.get(it.actorId);
        if (!u) continue;
        if (!it.actorName) it.actorName = String(u.name ?? "");
        if (!it.actorUsername) it.actorUsername = String(u.username ?? "");
      }
    } catch {
      /* 补全失败不影响返回事件 */
    }
  }

  return { total, items };
}

interface RawEventRow {
  id: string | number;
  upload_id: string | null;
  vod_id: string | null;
  title: string | null;
  file_name: string | null;
  action: string | null;
  actor_id: string | null;
  actor_name: string | null;
  actor_username: string | null;
  detail: unknown;
  ip: string | null;
  created_at: string | number | null;
}
