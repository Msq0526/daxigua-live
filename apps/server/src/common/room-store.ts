import type { Room, RoomStatus } from "@starlive/shared";
import { Keys } from "@starlive/shared";
import { invalidateCache } from "./cache";
import { EVT, publishEvent } from "./event-bus";
import { redis, redisPipeline } from "./redis";
import { q, q1, exec } from "./mysql";

/**
 * 直播间存储 —— MySQL 实现（P1 迁移）
 * 房间本体（标题/分类/推流key/状态/封禁）进 MySQL；
 * 在线人数（zset）与弹幕仍留在 Redis —— 高频实时数据不适合落库。
 */
export const VIEWER_TTL_MS = 20_000;

interface RoomRow {
  id: string;
  title: string;
  announcement: string | null;
  owner_id: string;
  is_public: number;
  password_hash: string | null;
  category: string | null;
  tags: unknown;
  status: RoomStatus;
  stream_id: string | null;
  stream_key: string | null;
  playback_id: string | null;
  playback_url: string | null;
  provider: string | null;
  room_type?: "normal" | "redirect";
  banned: number;
  record_enabled?: number;
  created_at: string | number;
  is_paid?: number;
  price_per_min_coins?: number;
}

function rowToRoom(r: RoomRow): Room {
  let tags: string[] = [];
  if (Array.isArray(r.tags)) tags = r.tags as string[];
  else if (typeof r.tags === "string") {
    try {
      const v = JSON.parse(r.tags);
      if (Array.isArray(v)) tags = v;
    } catch {
      /* ignore */
    }
  }
  return {
    id: r.id,
    title: r.title ?? "",
    announcement: r.announcement ?? "",
    ownerId: r.owner_id,
    isPublic: Boolean(r.is_public),
    passwordHash: r.password_hash ?? undefined,
    category: r.category ?? undefined,
    tags,
    status: (r.status as RoomStatus) ?? "idle",
    streamId: r.stream_id ?? undefined,
    streamKey: r.stream_key ?? undefined,
    playbackId: r.playback_id ?? undefined,
    playbackUrl: r.playback_url ?? undefined,
    provider: r.provider ?? undefined,
    roomType: r.room_type ?? "normal",
    banned: Boolean(r.banned),
    recordEnabled: Boolean(r.record_enabled),
    createdAt: Number(r.created_at ?? 0),
    isPaid: Boolean(r.is_paid),
    pricePerMinCoins: Number(r.price_per_min_coins ?? 0),
  };
}

export async function getRoom(roomId: string): Promise<Room | null> {
  const row = await q1<RoomRow>("SELECT * FROM rooms WHERE id = ? LIMIT 1", [roomId]);
  return row ? rowToRoom(row) : null;
}

/** 新建房间（流信息一并写入；redirect 内容源房不带推流 key） */
export async function createRoom(input: {
  id: string;
  title: string;
  announcement?: string;
  ownerId: string;
  isPublic: boolean;
  passwordHash?: string;
  category?: string;
  tags?: string[];
  status?: RoomStatus;
  streamId?: string;
  streamKey?: string;
  playbackId?: string;
  playbackUrl?: string;
  provider?: string;
  roomType?: "normal" | "redirect";
  createdAt?: number;
}): Promise<void> {
  const now = input.createdAt ?? Date.now();
  await exec(
    `INSERT INTO rooms (id, title, announcement, owner_id, is_public, password_hash, category, tags,
                        status, stream_id, stream_key, playback_id, playback_url, provider, room_type, banned,
                        created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, CAST(? AS JSON), ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
    [
      input.id,
      input.title,
      input.announcement ?? "",
      input.ownerId,
      input.isPublic ? 1 : 0,
      input.passwordHash ?? null,
      input.category ?? null,
      JSON.stringify(input.tags ?? []),
      input.status ?? "idle",
      input.streamId ?? null,
      input.streamKey ?? null,
      input.playbackId ?? null,
      input.playbackUrl ?? null,
      input.provider ?? "selfhosted",
      input.roomType ?? "normal",
      now,
      now,
    ],
  );
  invalidateCache("rooms:list:");
}

const FIELD_MAP: Record<string, { col: string; kind: "str" | "bool" | "json" }> = {
  title: { col: "title", kind: "str" },
  announcement: { col: "announcement", kind: "str" },
  isPublic: { col: "is_public", kind: "bool" },
  category: { col: "category", kind: "str" },
  tags: { col: "tags", kind: "json" },
  status: { col: "status", kind: "str" },
  streamId: { col: "stream_id", kind: "str" },
  streamKey: { col: "stream_key", kind: "str" },
  playbackId: { col: "playback_id", kind: "str" },
  playbackUrl: { col: "playback_url", kind: "str" },
  provider: { col: "provider", kind: "str" },
  banned: { col: "banned", kind: "bool" },
  recordEnabled: { col: "record_enabled", kind: "bool" },
  passwordHash: { col: "password_hash", kind: "str" },
};

export async function setRoomField(
  roomId: string,
  field: string,
  value: string,
): Promise<void> {
  const meta = FIELD_MAP[field];
  if (!meta) throw new Error(`setRoomField: 不支持的字段 ${field}`);

  if (meta.kind === "json") {
    await exec(`UPDATE rooms SET ${meta.col} = CAST(? AS JSON), updated_at = ? WHERE id = ?`, [
      value,
      Date.now(),
      roomId,
    ]);
  } else {
    const v = meta.kind === "bool" ? (value === "true" || value === "1" ? 1 : 0) : value;
    await exec(`UPDATE rooms SET ${meta.col} = ?, updated_at = ? WHERE id = ?`, [
      v,
      Date.now(),
      roomId,
    ]);
  }
  invalidateCache("rooms:list:");
}

export async function setRoomStatus(roomId: string, status: RoomStatus): Promise<void> {
  await exec("UPDATE rooms SET status = ?, updated_at = ? WHERE id = ?", [
    status,
    Date.now(),
    roomId,
  ]);
  // 开播/下播立即反映到列表（绕过列表 3s 缓存）
  invalidateCache("rooms:list:");
  publishEvent(EVT.ROOM_STATUS, { roomId, status, ts: Date.now() });
}

/** 重置推流：一次更新流相关字段 */
export async function updateRoomStream(
  roomId: string,
  input: {
    streamId: string;
    streamKey: string;
    playbackId: string;
    playbackUrl?: string;
    provider: string;
    status?: RoomStatus;
  },
): Promise<void> {
  await exec(
    `UPDATE rooms
        SET stream_id = ?, stream_key = ?, playback_id = ?, playback_url = ?, provider = ?, status = ?, updated_at = ?
      WHERE id = ?`,
    [
      input.streamId,
      input.streamKey,
      input.playbackId,
      input.playbackUrl ?? "",
      input.provider,
      input.status ?? "idle",
      Date.now(),
      roomId,
    ],
  );
  invalidateCache("rooms:list:");
}

export async function deleteRoom(roomId: string): Promise<void> {
  // 审计一致性修复：删除房间时级联清理外部源，避免源成孤儿（room_id 指向已删房间）
  await exec("DELETE FROM external_sources WHERE room_id = ?", [roomId]);
  await exec("DELETE FROM rooms WHERE id = ?", [roomId]);
  invalidateCache("rooms:list:");
}

export interface RoomListRow {
  id: string;
  title: string;
  ownerId: string;
  isPublic: boolean;
  category?: string;
  status: RoomStatus;
  announcement?: string;
  playbackUrl?: string;
  banned: boolean;
  recordEnabled?: boolean;
  roomType?: "normal" | "redirect";
  /** 死链健康检查：redirect 房连续 2 次探测不可达（广场不展示） */
  checkFailed?: boolean;
  createdAt: number;
  streamId?: string;
  streamKey?: string;
  provider?: string;
  playbackId?: string;
  isPaid?: boolean;
  pricePerMinCoins?: number;
}

/** 房间列表（列表页字段精简，不带 stream_key） */
export async function listRooms(opts: {
  ownerId?: string;
  category?: string;
  q?: string;
  publicOnly?: boolean;
  includeBanned?: boolean;
  roomType?: "normal" | "redirect";
  status?: RoomStatus;
  limit?: number;
  offset?: number;
  /** 排除健康检查标记的死链房（广场口径；管理列表不传以保留全量） */
  excludeCheckFailed?: boolean;
  /** 按房间 id 集合过滤（标签筛选下推 SQL，保证分页计数准确） */
  ids?: string[];
}): Promise<RoomListRow[]> {
  const where: string[] = [];
  const params: unknown[] = [];

  if (opts.ownerId) {
    where.push("r.owner_id = ?");
    params.push(opts.ownerId);
  }
  if (opts.category) {
    where.push("r.category = ?");
    params.push(opts.category);
  }
  if (opts.q) {
    // LIKE 通配符转义（% _ \），防用户输入注入通配符导致全表扫描/误命中
    const kw = opts.q.replace(/[\\%_]/g, (ch) => `\\${ch}`);
    where.push("(r.title LIKE ? ESCAPE '\\\\' OR u.name LIKE ? ESCAPE '\\\\')");
    params.push(`%${kw}%`, `%${kw}%`);
  }
  if (opts.roomType) {
    where.push("r.room_type = ?");
    params.push(opts.roomType);
  }
  if (opts.status) {
    where.push("r.status = ?");
    params.push(opts.status);
  }
  // 死链引流房（健康检查连续不可达）直接在 SQL 层排除——分页计数才准确
  if (opts.excludeCheckFailed) {
    where.push("(r.last_check_failed = 0 OR r.last_check_failed IS NULL)");
  }
  // 标签筛选：命中房间 id 集合下推 SQL（空集合 → 显式 1=0 返回空页，不回退全量）
  if (opts.ids) {
    if (opts.ids.length === 0) {
      where.push("1 = 0");
    } else {
      const ph = opts.ids.map(() => "?").join(",");
      where.push(`r.id IN (${ph})`);
      params.push(...opts.ids);
    }
  }
  if (!opts.includeBanned) where.push("r.banned = 0");
  if (opts.publicOnly) where.push("(r.is_public = 1 OR r.status = 'active')");

  // offset 显式传入时才拼 OFFSET（保持既有调用 SQL 形态不变，兼容依赖 LIMIT 参数位置的测试）
  const limit = opts.limit ?? 200;
  const offset = opts.offset ?? 0;
  const limitClause = offset > 0 ? "LIMIT ? OFFSET ?" : "LIMIT ?";
  params.push(limit);
  if (offset > 0) params.push(offset);

  const sql = `SELECT r.id, r.title, r.owner_id, r.is_public, r.category, r.status, r.announcement, r.playback_url,
                      r.banned, r.record_enabled, r.room_type, r.last_check_failed, r.created_at, r.stream_id, r.stream_key, r.provider, r.playback_id, r.is_paid, r.price_per_min_coins
                 FROM rooms r
                 LEFT JOIN users u ON u.id = r.owner_id
                ${where.length ? "WHERE " + where.join(" AND ") : ""}
                ORDER BY r.created_at DESC
                ${limitClause}`;

  const rows = await q<{
    id: string;
    title: string;
    owner_id: string;
    is_public: number;
    category: string | null;
    status: RoomStatus;
    announcement: string | null;
    playback_url: string | null;
    banned: number;
    record_enabled: number;
    room_type?: "normal" | "redirect";
    last_check_failed?: number;
    created_at: string | number;
    stream_id: string | null;
    stream_key: string | null;
    provider: string | null;
    playback_id: string | null;
    is_paid: number;
    price_per_min_coins: number;
  }>(sql, params);

  return rows.map((r) => ({
    id: r.id,
    title: r.title,
    ownerId: r.owner_id,
    isPublic: Boolean(r.is_public),
    category: r.category ?? undefined,
    status: r.status,
    announcement: r.announcement ?? "",
    playbackUrl: r.playback_url ?? undefined,
    banned: Boolean(r.banned),
    recordEnabled: Boolean(r.record_enabled),
    roomType: r.room_type ?? "normal",
    checkFailed: Number(r.last_check_failed ?? 0) === 1,
    createdAt: Number(r.created_at ?? 0),
    streamId: r.stream_id ?? undefined,
    streamKey: r.stream_key ?? undefined,
    provider: r.provider ?? undefined,
    playbackId: r.playback_id ?? undefined,
    isPaid: Boolean(r.is_paid),
    pricePerMinCoins: Number(r.price_per_min_coins ?? 0),
  }));
}

/** 推流 key → 房间 ID（MediaMTX 鉴权钩子用） */
export async function mapStreamKeyToRoomId(streamKey: string): Promise<string | null> {
  const row = await q1<{ id: string }>("SELECT id FROM rooms WHERE stream_key = ? LIMIT 1", [
    streamKey,
  ]);
  return row?.id ?? null;
}

/** 一账号一房间（normal 房口径）：该用户名下普通直播间数量（含封禁房，防重复注册小号绕过） */
export async function countNormalRoomsByOwner(ownerId: string): Promise<number> {
  const row = await q1<{ n: string | number }>(
    "SELECT COUNT(*) AS n FROM rooms WHERE owner_id = ? AND room_type = 'normal'",
    [ownerId],
  );
  return Number(row?.n ?? 0);
}

/** 内容源观看房（redirect）：无推流 key，播放地址/状态由内容源模块维护 */
export async function createRedirectRoom(input: {
  id: string;
  title: string;
  ownerId: string;
  category?: string;
  status?: RoomStatus;
  playbackUrl?: string;
  createdAt?: number;
}): Promise<void> {
  await createRoom({
    id: input.id,
    title: input.title,
    ownerId: input.ownerId,
    isPublic: true,
    category: input.category,
    status: input.status ?? "idle",
    playbackUrl: input.playbackUrl,
    provider: "redirect",
    roomType: "redirect",
    createdAt: input.createdAt,
  });
}

/** 批量删除房间（tvbox 订阅删除时连同其生成的 redirect 房间一起删） */
export async function deleteRoomsBatch(roomIds: string[]): Promise<void> {
  if (roomIds.length === 0) return;
  const ph = roomIds.map(() => "?").join(",");
  // 审计一致性修复：批量删除同样级联清理外部源
  await exec(`DELETE FROM external_sources WHERE room_id IN (${ph})`, roomIds);
  await exec(`DELETE FROM rooms WHERE id IN (${ph})`, roomIds);
  invalidateCache("rooms:list:");
}

/* ---------------- redirect 房死链健康检查（room-health） ---------------- */

/** 全量 redirect 房（id + playback_url）：定时探测死链用 */
export async function listRedirectRoomUrls(): Promise<
  Array<{ id: string; playbackUrl: string | null }>
> {
  const rows = await q<{ id: string; playback_url: string | null }>(
    `SELECT id, playback_url FROM rooms WHERE room_type = 'redirect' AND banned = 0`,
  );
  return rows.map((r) => ({ id: r.id, playbackUrl: r.playback_url ?? null }));
}

/** 单个 redirect 房的探测可达状态（0/1），无记录视为未标记 */
export async function getRoomCheckFailed(roomId: string): Promise<boolean> {
  const row = await q1<{ last_check_failed: number }>(
    `SELECT last_check_failed FROM rooms WHERE id = ? LIMIT 1`,
    [roomId],
  );
  return Number(row?.last_check_failed ?? 0) === 1;
}

/** 写死链标记：failed=true 连续2次不可达；false=恢复可达清标记 */
export async function setRoomCheckFailed(roomId: string, failed: boolean): Promise<void> {
  await exec(`UPDATE rooms SET last_check_failed = ? WHERE id = ?`, [failed ? 1 : 0, roomId]);
}

/** 绑定推流 key：房间已存在则更新 stream_key */
export async function bindStreamKey(streamKey: string, roomId: string): Promise<void> {
  await exec("UPDATE rooms SET stream_key = ?, updated_at = ? WHERE id = ?", [
    streamKey,
    Date.now(),
    roomId,
  ]);
}

/* ---------------- 以下仍在 Redis：在线人数（高频实时态） ---------------- */

export interface ViewerCounts {
  viewerCount: number;
  registeredCount: number;
  guestCount: number;
}

/** 单房间在线人数：4 条命令合并为一次 pipeline 往返 */
export async function countViewers(roomId: string): Promise<ViewerCounts> {
  const map = await countViewersBatch([roomId]);
  return map.get(roomId)!;
}

/** 批量在线人数：N 个房间共 4N 条命令，仍只有一次往返（远程 Redis 关键优化） */
export async function countViewersBatch(roomIds: string[]): Promise<Map<string, ViewerCounts>> {
  const out = new Map<string, ViewerCounts>();
  if (roomIds.length === 0) return out;
  const now = Date.now();
  const min = now - VIEWER_TTL_MS;
  const res = await redisPipeline<number>((p) => {
    for (const id of roomIds) {
      p.zremrangebyscore(Keys.roomViewersUser(id), "-inf", min);
      p.zremrangebyscore(Keys.roomViewersGuest(id), "-inf", min);
      p.zcount(Keys.roomViewersUser(id), min, "+inf");
      p.zcount(Keys.roomViewersGuest(id), min, "+inf");
    }
  });
  roomIds.forEach((id, i) => {
    const u = res[i * 4 + 2] ?? 0;
    const g = res[i * 4 + 3] ?? 0;
    out.set(id, { viewerCount: u + g, registeredCount: u, guestCount: g });
  });
  return out;
}

export async function heartbeatViewer(
  roomId: string,
  identity: { userId?: string; guestId?: string },
): Promise<ViewerCounts> {
  const now = Date.now();
  const min = now - VIEWER_TTL_MS;
  const key = identity.userId
    ? Keys.roomViewersUser(roomId)
    : Keys.roomViewersGuest(roomId);
  const member = identity.userId ?? identity.guestId ?? "unknown";
  // 写入 + 清理 + 统计合并为一次往返
  const res = await redisPipeline<number>((p) => {
    p.zadd(key, now, member);
    p.zremrangebyscore(Keys.roomViewersUser(roomId), "-inf", min);
    p.zremrangebyscore(Keys.roomViewersGuest(roomId), "-inf", min);
    p.zcount(Keys.roomViewersUser(roomId), min, "+inf");
    p.zcount(Keys.roomViewersGuest(roomId), min, "+inf");
  });
  const u = res[3] ?? 0;
  const g = res[4] ?? 0;
  const counts = { viewerCount: u + g, registeredCount: u, guestCount: g };
  // presence 随每个观众心跳触发（N 人 = N 次/10s）：人数未变且 3s 内已广播过则跳过
  const last = lastPresence.get(roomId);
  if (!last || last.viewerCount !== counts.viewerCount || now - last.ts > 3000) {
    lastPresence.set(roomId, { viewerCount: counts.viewerCount, ts: now });
    publishEvent(EVT.PRESENCE, { roomId, ...counts });
  }
  return counts;
}

const lastPresence = new Map<string, { viewerCount: number; ts: number }>();

/** 把某个观众从在线名单里摘掉（被踢出 / 拉黑时调用）；之后他的心跳会被拒绝，不会再加回来 */
export async function removeViewer(
  roomId: string,
  identity: { userId?: string; guestId?: string },
): Promise<void> {
  const r = redis();
  await Promise.all([
    identity.userId ? r.zrem(Keys.roomViewersUser(roomId), identity.userId) : Promise.resolve(),
    identity.guestId ? r.zrem(Keys.roomViewersGuest(roomId), identity.guestId) : Promise.resolve(),
  ]);
}

/** 在线观众名单数据源（仍在 Redis） */
export async function getViewerIds(
  roomId: string,
): Promise<{ userIds: string[]; guestCount: number }> {
  const min = Date.now() - VIEWER_TTL_MS;
  const r = redis();
  const [ids, guestCount] = await Promise.all([
    r.zrangebyscore(Keys.roomViewersUser(roomId), min, "+inf", "LIMIT", 0, 30),
    r.zcount(Keys.roomViewersGuest(roomId), min, "+inf"),
  ]);
  return { userIds: ids, guestCount };
}
