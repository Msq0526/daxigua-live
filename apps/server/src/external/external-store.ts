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

export async function setExternalSourceStatus(
  id: string,
  status: ExternalSourceStatus,
): Promise<void> {
  await exec(`UPDATE external_sources SET status = ? WHERE id = ?`, [status, id]);
}

/** 重启后内存里的 ffmpeg pid 已丢失：把 DB 里的 pulling 全部诚实地标为 stopped */
export async function resetPullingToStopped(): Promise<void> {
  await exec(`UPDATE external_sources SET status = 'stopped' WHERE status = 'pulling'`);
}
