import { genId } from "./audit";
import { q, q1 } from "./mysql";

export interface LiveSessionRow {
  id: string;
  room_id: string;
  owner_id: string;
  title: string | null;
  started_at: number;
  ended_at: number | null;
  gift_total: number;
  gift_count: number;
  status: "live" | "ended";
  meta: string | null;
}

/**
 * 开播：创建直播场次（幂等——同一房间同刻只允许一个 live 场次）。
 * 返回场次 id；若已有 live 场次则返回既有场次（不重复建）。
 */
export async function startLiveSession(roomId: string, ownerId: string, title?: string): Promise<string> {
  const existing = await q1<LiveSessionRow>(
    "SELECT id FROM live_sessions WHERE room_id=? AND status='live' LIMIT 1",
    [roomId],
  );
  if (existing) return (existing as LiveSessionRow).id;

  const id = genId("ls_");
  const now = Date.now();
  await q(
    `INSERT INTO live_sessions (id, room_id, owner_id, title, started_at, gift_total, gift_count, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 0, 0, 'live', ?, ?)`,
    [id, roomId, ownerId, title ?? null, now, now, now],
  );
  return id;
}

/** 关播：封盘当前 live 场次（无则忽略）。 */
export async function endLiveSession(roomId: string): Promise<void> {
  const now = Date.now();
  await q(
    "UPDATE live_sessions SET status='ended', ended_at=? WHERE room_id=? AND status='live'",
    [now, roomId],
  );
}

/** 收礼物：累加到该房间当前 live 场次（无 live 场次则忽略——开播前/关播后的礼物不入场次）。 */
export async function addGiftToLiveSession(roomId: string, amount: number): Promise<void> {
  if (amount <= 0) return;
  await q(
    `UPDATE live_sessions SET gift_total = gift_total + ?, gift_count = gift_count + 1, updated_at = ?
     WHERE room_id=? AND status='live'`,
    [amount, Date.now(), roomId],
  );
}

/** 主播的场次收益列表（按开始时间倒序）。 */
export async function listLiveSessions(
  ownerId: string,
  opts?: { page?: number; pageSize?: number },
): Promise<{ items: LiveSessionRow[]; total: number }> {
  const page = Math.max(opts?.page ?? 1, 1);
  const pageSize = Math.min(Math.max(opts?.pageSize ?? 20, 1), 100);
  const offset = (page - 1) * pageSize;

  const totalRow = await q1<{ c: number }>(
    "SELECT COUNT(*) AS c FROM live_sessions WHERE owner_id=?",
    [ownerId],
  );
  const rows = await q<LiveSessionRow>(
    `SELECT id, room_id, owner_id, title, started_at, ended_at, gift_total, gift_count, status, meta
     FROM live_sessions WHERE owner_id=? ORDER BY started_at DESC LIMIT ? OFFSET ?`,
    [ownerId, pageSize, offset],
  );
  return { items: rows as LiveSessionRow[], total: Number((totalRow as { c: number }).c ?? 0) };
}
