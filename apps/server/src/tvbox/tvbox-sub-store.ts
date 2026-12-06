import { exec, q, q1 } from "../common/mysql";

/** 一次同步的计数（写进订阅行，后台展示用） */
export interface SubSyncSummary {
  /** 识别出的格式 */
  format: string;
  /** 解析出的频道总数（去重后） */
  parsed: number;
  /** 超过单源上限被截掉的条数 */
  truncated: number;
  /** 新建的直播间 / 原地更新了地址的 / 没变化的 */
  added: number;
  updated: number;
  kept: number;
  /** 新增候选里探活失败、没进库的 */
  dead: number;
  /** 和别的订阅（或本清单里靠前的条目）重名而跳过的 */
  duplicated: number;
  /** 已从平台移除的直播间 / 点播条目 */
  removed: number;
  vodAdded: number;
  vodRemoved: number;
  /** 源清单骤减，这一轮没有移除 */
  removalHeld: boolean;
  /** 被骤减保护拦下、没有移除的条数（removalHeld 为 false 时是 0） */
  heldCount: number;
  /** 文件里写着的订阅链接里，拉取或解析失败的个数 */
  linkFailed: number;
  /** 上次同步时源文件的大小和修改时间：和它一样就不必因为重启而重新同步 */
  fileSig: string;
}

/** TVBox 订阅源登记行 */
export interface TvboxSub {
  id: string;
  name: string;
  subUrl: string;
  channelCount: number;
  createdBy: string | null;
  createdAt: number;
  /** 定时同步（来自源目录里的文件）：是否开启、对应哪个文件、上次同步的结果 */
  autoSync: boolean;
  syncSourceFile: string | null;
  nextSyncAt: number | null;
  lastSyncAt: number | null;
  lastSyncOk: boolean | null;
  lastSyncError: string | null;
  lastSyncSummary: SubSyncSummary | null;
}

interface Row {
  id: string;
  name: string;
  sub_url: string;
  channel_count: number;
  created_by: string | null;
  created_at: number | string;
  auto_sync?: number | string;
  sync_source_file?: string | null;
  next_sync_at?: number | string | null;
  last_sync_at?: number | string | null;
  last_sync_ok?: number | string | null;
  last_sync_error?: string | null;
  last_sync_summary?: string | null;
}

/** 列值转 JSON（坏数据当没有）；0/1 转布尔（NULL 保持 NULL） */
function parseSummary(raw: string | null | undefined): SubSyncSummary | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(String(raw));
    return v && typeof v === "object" ? (v as SubSyncSummary) : null;
  } catch {
    return null;
  }
}

function toFlag(v: number | string | null | undefined): boolean | null {
  if (v === null || v === undefined) return null;
  return Number(v) === 1;
}

function toTime(v: number | string | null | undefined): number | null {
  if (v === null || v === undefined) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function toSub(r: Row): TvboxSub {
  return {
    id: r.id,
    name: r.name,
    subUrl: r.sub_url,
    channelCount: Number(r.channel_count ?? 0),
    createdBy: r.created_by,
    createdAt: Number(r.created_at),
    autoSync: Number(r.auto_sync ?? 0) === 1,
    syncSourceFile: r.sync_source_file ?? null,
    nextSyncAt: toTime(r.next_sync_at),
    lastSyncAt: toTime(r.last_sync_at),
    lastSyncOk: toFlag(r.last_sync_ok),
    lastSyncError: r.last_sync_error ?? null,
    lastSyncSummary: parseSummary(r.last_sync_summary),
  };
}

const COLS = `id, name, sub_url, channel_count, created_by, created_at,
  auto_sync, sync_source_file, next_sync_at, last_sync_at, last_sync_ok, last_sync_error, last_sync_summary`;

export async function createTvboxSub(input: {
  id: string;
  name: string;
  subUrl: string;
  channelCount: number;
  createdBy: string;
  /** 源目录里的文件：登记时就打开定时同步 */
  autoSync?: boolean;
  syncSourceFile?: string | null;
  nextSyncAt?: number | null;
}): Promise<TvboxSub> {
  await exec(
    `INSERT INTO tvbox_subs (id, name, sub_url, channel_count, created_by, created_at,
       auto_sync, sync_source_file, next_sync_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      input.id,
      input.name,
      input.subUrl,
      input.channelCount,
      input.createdBy,
      Date.now(),
      input.autoSync ? 1 : 0,
      input.syncSourceFile ?? null,
      input.nextSyncAt ?? null,
    ],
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

/* ---------------- 源目录定时同步 ---------------- */

/** 源目录里的文件 → 对应的订阅（同一个文件始终对应同一条订阅） */
export async function getSubBySourceFile(fileName: string): Promise<TvboxSub | null> {
  const row = await q1<Row>(`SELECT ${COLS} FROM tvbox_subs WHERE sync_source_file = ? LIMIT 1`, [fileName]);
  return row ? toSub(row) : null;
}

/** 挂着「定时同步」的订阅里，到点的那些（按到期时间先后） */
export async function listDueSyncSubs(now: number): Promise<TvboxSub[]> {
  const rows = await q<Row>(
    `SELECT ${COLS} FROM tvbox_subs
      WHERE auto_sync = 1 AND sync_source_file IS NOT NULL
        AND next_sync_at IS NOT NULL AND next_sync_at <= ?
      ORDER BY next_sync_at ASC LIMIT 20`,
    [now],
  );
  return rows.map(toSub);
}

/** 挂着「定时同步」的全部订阅（用来发现文件已经从源目录里删掉的源） */
export async function listAutoSyncSubs(): Promise<TvboxSub[]> {
  const rows = await q<Row>(
    `SELECT ${COLS} FROM tvbox_subs WHERE auto_sync = 1 AND sync_source_file IS NOT NULL ORDER BY next_sync_at ASC`,
  );
  return rows.map(toSub);
}

/**
 * 源文件已经不在目录里的那些订阅（已停止同步、内容保留）。
 * 用来认出「文件只是改了名」：新文件和其中某一条上次同步的文件签名完全一样，就是同一条。
 */
export async function listOrphanDirSubs(): Promise<TvboxSub[]> {
  const rows = await q<Row>(
    `SELECT ${COLS} FROM tvbox_subs
      WHERE auto_sync = 0 AND sync_source_file IS NULL AND sub_url LIKE 'dir://%'`,
  );
  return rows.map(toSub);
}

/** 不属于本订阅的其它直播间名称（同步时判断「和别的订阅重复」用） */
export async function listOtherRoomTitles(subId: string): Promise<string[]> {
  const rows = await q<{ title: string }>(
    `SELECT r.title FROM rooms r
      WHERE r.room_type = 'redirect' AND r.banned = 0
        AND NOT EXISTS (SELECT 1 FROM tvbox_sub_rooms s WHERE s.room_id = r.id AND s.sub_id = ?)`,
    [subId],
  );
  return rows.map((r) => r.title);
}

/** 写回同步状态（只改传了的字段） */
export async function updateSubSyncState(
  id: string,
  patch: {
    name?: string;
    /** 文件改名后跟着改（形如 dir://文件名） */
    subUrl?: string;
    channelCount?: number;
    autoSync?: boolean;
    /** 传 null = 清空（文件已从源目录删掉） */
    syncSourceFile?: string | null;
    nextSyncAt?: number | null;
    lastSyncAt?: number;
    lastSyncOk?: boolean;
    lastSyncError?: string | null;
    lastSyncSummary?: SubSyncSummary | null;
  },
): Promise<void> {
  const sets: string[] = [];
  const values: unknown[] = [];
  if (patch.name !== undefined) {
    sets.push("name = ?");
    values.push(patch.name);
  }
  if (patch.subUrl !== undefined) {
    sets.push("sub_url = ?");
    values.push(patch.subUrl);
  }
  if (patch.channelCount !== undefined) {
    sets.push("channel_count = ?");
    values.push(patch.channelCount);
  }
  if (patch.autoSync !== undefined) {
    sets.push("auto_sync = ?");
    values.push(patch.autoSync ? 1 : 0);
  }
  if (patch.syncSourceFile !== undefined) {
    sets.push("sync_source_file = ?");
    values.push(patch.syncSourceFile);
  }
  if (patch.nextSyncAt !== undefined) {
    sets.push("next_sync_at = ?");
    values.push(patch.nextSyncAt);
  }
  if (patch.lastSyncAt !== undefined) {
    sets.push("last_sync_at = ?");
    values.push(patch.lastSyncAt);
  }
  if (patch.lastSyncOk !== undefined) {
    sets.push("last_sync_ok = ?");
    values.push(patch.lastSyncOk ? 1 : 0);
  }
  if (patch.lastSyncError !== undefined) {
    sets.push("last_sync_error = ?");
    values.push(patch.lastSyncError);
  }
  if (patch.lastSyncSummary !== undefined) {
    sets.push("last_sync_summary = ?");
    values.push(patch.lastSyncSummary ? JSON.stringify(patch.lastSyncSummary) : null);
  }
  if (sets.length === 0) return;
  values.push(id);
  await exec(`UPDATE tvbox_subs SET ${sets.join(", ")} WHERE id = ?`, values);
}

/* ---------------- 订阅 → 房间映射 ---------------- */

/** 订阅 → 房间映射写入（批量） */
export async function bindSubRooms(subId: string, roomIds: string[]): Promise<void> {
  if (roomIds.length === 0) return;
  const values: unknown[] = [];
  const ph = roomIds.map(() => "(?, ?)").join(",");
  for (const roomId of roomIds) {
    values.push(subId, roomId);
  }
  await exec(`INSERT IGNORE INTO tvbox_sub_rooms (sub_id, room_id) VALUES ${ph}`, values);
}

/** 订阅 → 房间映射查询（删除订阅时级联删房） */
export async function listSubRoomIds(subId: string): Promise<string[]> {
  const rows = await q<{ room_id: string }>(
    `SELECT room_id FROM tvbox_sub_rooms WHERE sub_id = ?`,
    [subId],
  );
  return rows.map((r) => r.room_id);
}

/** 本订阅名下的直播间（同步时和源清单对比用） */
export async function listSubRooms(subId: string): Promise<
  Array<{ id: string; title: string; playbackUrl: string | null }>
> {
  const rows = await q<{ id: string; title: string; playback_url: string | null }>(
    `SELECT r.id, r.title, r.playback_url
       FROM tvbox_sub_rooms s JOIN rooms r ON r.id = s.room_id
      WHERE s.sub_id = ? AND r.room_type = 'redirect' AND r.banned = 0
      ORDER BY r.created_at ASC, r.id ASC`,
    [subId],
  );
  return rows.map((r) => ({ id: r.id, title: r.title, playbackUrl: r.playback_url ?? null }));
}

/** 解除一批房间与本订阅的绑定（房间本身不删） */
export async function unbindSubRooms(subId: string, roomIds: string[]): Promise<void> {
  if (roomIds.length === 0) return;
  const ph = roomIds.map(() => "?").join(",");
  await exec(`DELETE FROM tvbox_sub_rooms WHERE sub_id = ? AND room_id IN (${ph})`, [subId, ...roomIds]);
}

/** 这些房间还被几条订阅引用着（删除前判断：还有别的订阅在用就不能删） */
export async function countSubBindings(roomIds: string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (roomIds.length === 0) return out;
  const ph = roomIds.map(() => "?").join(",");
  const rows = await q<{ room_id: string; n: number }>(
    `SELECT room_id, COUNT(DISTINCT sub_id) AS n FROM tvbox_sub_rooms WHERE room_id IN (${ph}) GROUP BY room_id`,
    roomIds,
  );
  for (const r of rows) out.set(r.room_id, Number(r.n));
  return out;
}

export async function deleteSubRooms(subId: string): Promise<void> {
  await exec(`DELETE FROM tvbox_sub_rooms WHERE sub_id = ?`, [subId]);
}
