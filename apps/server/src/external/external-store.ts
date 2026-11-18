import { exec, q, q1 } from "../common/mysql";

export type ExternalSourceStatus = "pulling" | "stopped" | "error";

export interface ExternalSource {
  id: string;
  roomId: string;
  sourceUrl: string;
  consent: boolean;
  status: ExternalSourceStatus;
  createdBy: string | null;
  createdAt: number;
}

interface Row {
  id: string;
  room_id: string;
  source_url: string;
  consent: number;
  status: ExternalSourceStatus;
  created_by: string | null;
  created_at: number | string;
}

function toSource(r: Row): ExternalSource {
  return {
    id: r.id,
    roomId: r.room_id,
    sourceUrl: r.source_url,
    consent: Number(r.consent) === 1,
    status: r.status,
    createdBy: r.created_by,
    createdAt: Number(r.created_at),
  };
}

const COLS = `id, room_id, source_url, consent, status, created_by, created_at`;

export async function createExternalSource(input: {
  id: string;
  roomId: string;
  sourceUrl: string;
  consent: boolean;
  createdBy: string;
}): Promise<ExternalSource> {
  await exec(
    `INSERT INTO external_sources (id, room_id, source_url, consent, status, created_by, created_at)
     VALUES (?, ?, ?, ?, 'pulling', ?, ?)`,
    [input.id, input.roomId, input.sourceUrl, input.consent ? 1 : 0, input.createdBy, Date.now()],
  );
  const row = await q1<Row>(`SELECT ${COLS} FROM external_sources WHERE id = ?`, [input.id]);
  return toSource(row!);
}

export async function getExternalSource(id: string): Promise<ExternalSource | null> {
  const row = await q1<Row>(`SELECT ${COLS} FROM external_sources WHERE id = ?`, [id]);
  return row ? toSource(row) : null;
}

export async function listExternalSources(roomId: string): Promise<ExternalSource[]> {
  const rows = await q<Row>(
    `SELECT ${COLS} FROM external_sources WHERE room_id = ? ORDER BY created_at DESC`,
    [roomId],
  );
  return rows.map(toSource);
}

/** 全量列表（admin 内容源管理页）：按创建时间倒序 */
export async function listAllExternalSources(): Promise<ExternalSource[]> {
  const rows = await q<Row>(
    `SELECT ${COLS} FROM external_sources ORDER BY created_at DESC LIMIT 500`,
  );
  return rows.map(toSource);
}

export async function setExternalSourceStatus(
  id: string,
  status: ExternalSourceStatus,
): Promise<void> {
  await exec(`UPDATE external_sources SET status = ? WHERE id = ?`, [status, id]);
}

/** 更新源地址（拉流地址变更后由 service 重启拉流） */
export async function updateExternalSource(
  id: string,
  patch: { sourceUrl?: string },
): Promise<ExternalSource | null> {
  const cur = await getExternalSource(id);
  if (!cur) return null;
  await exec("UPDATE external_sources SET source_url = ? WHERE id = ?", [
    patch.sourceUrl ?? cur.sourceUrl,
    id,
  ]);
  return getExternalSource(id);
}

/** 删除源行（service 先 kill ffmpeg + 删 redirect 房间） */
export async function deleteExternalSource(id: string): Promise<boolean> {
  const res = await exec("DELETE FROM external_sources WHERE id = ?", [id]);
  return res.affectedRows > 0;
}

/** 批量删除源行（service 先逐个 kill ffmpeg + 批量删 redirect 房间） */
export async function deleteExternalSources(ids: string[]): Promise<number> {
  if (ids.length === 0) return 0;
  const ph = ids.map(() => "?").join(",");
  const res = await exec(`DELETE FROM external_sources WHERE id IN (${ph})`, ids);
  return res.affectedRows ?? 0;
}

/** 重启后内存里的 ffmpeg pid 已丢失：把 DB 里的 pulling 全部诚实地标为 stopped；返回被复位行的 roomId 供房间状态同步 */
export async function resetPullingToStopped(): Promise<string[]> {
  const rows = await q<Row>(`SELECT ${COLS} FROM external_sources WHERE status = 'pulling'`);
  if (rows.length > 0) {
    const ids = rows.map((r) => r.id);
    const ph = ids.map(() => "?").join(",");
    await exec(`UPDATE external_sources SET status = 'stopped' WHERE id IN (${ph})`, ids);
  }
  return rows.map((r) => r.room_id);
}
