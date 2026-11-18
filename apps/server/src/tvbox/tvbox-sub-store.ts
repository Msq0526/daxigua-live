import { exec, q, q1 } from "../common/mysql";

/** TVBox 订阅源登记行 */
export interface TvboxSub {
  id: string;
  name: string;
  subUrl: string;
  channelCount: number;
  createdBy: string | null;
  createdAt: number;
}

interface Row {
  id: string;
  name: string;
  sub_url: string;
  channel_count: number;
  created_by: string | null;
  created_at: number | string;
}

function toSub(r: Row): TvboxSub {
  return {
    id: r.id,
    name: r.name,
    subUrl: r.sub_url,
    channelCount: Number(r.channel_count ?? 0),
    createdBy: r.created_by,
    createdAt: Number(r.created_at),
  };
}

const COLS = `id, name, sub_url, channel_count, created_by, created_at`;

export async function createTvboxSub(input: {
  id: string;
  name: string;
  subUrl: string;
  channelCount: number;
  createdBy: string;
}): Promise<TvboxSub> {
  await exec(
    `INSERT INTO tvbox_subs (id, name, sub_url, channel_count, created_by, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [input.id, input.name, input.subUrl, input.channelCount, input.createdBy, Date.now()],
  );
  const row = await q1<Row>(`SELECT ${COLS} FROM tvbox_subs WHERE id = ?`, [input.id]);
  return toSub(row!);
}

export async function getTvboxSub(id: string): Promise<TvboxSub | null> {
  const row = await q1<Row>(`SELECT ${COLS} FROM tvbox_subs WHERE id = ?`, [id]);
  return row ? toSub(row) : null;
}

export async function listTvboxSubs(): Promise<TvboxSub[]> {
  const rows = await q<Row>(`SELECT ${COLS} FROM tvbox_subs ORDER BY created_at DESC LIMIT 200`);
  return rows.map(toSub);
}

export async function deleteTvboxSub(id: string): Promise<void> {
  await exec(`DELETE FROM tvbox_subs WHERE id = ?`, [id]);
}

/** 订阅 → 房间映射写入（批量） */
export async function bindSubRooms(subId: string, roomIds: string[]): Promise<void> {
  if (roomIds.length === 0) return;
  const values: unknown[] = [];
  const ph = roomIds.map(() => "(?, ?)").join(",");
  for (const roomId of roomIds) {
    values.push(subId, roomId);
  }
  await exec(`INSERT INTO tvbox_sub_rooms (sub_id, room_id) VALUES ${ph}`, values);
}

/** 订阅 → 房间映射查询（删除订阅时级联删房） */
export async function listSubRoomIds(subId: string): Promise<string[]> {
  const rows = await q<{ room_id: string }>(
    `SELECT room_id FROM tvbox_sub_rooms WHERE sub_id = ?`,
    [subId],
  );
  return rows.map((r) => r.room_id);
}

export async function deleteSubRooms(subId: string): Promise<void> {
  await exec(`DELETE FROM tvbox_sub_rooms WHERE sub_id = ?`, [subId]);
}
