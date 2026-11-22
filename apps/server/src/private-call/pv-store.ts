import { exec, q, q1 } from "../common/mysql";

export type PvStatus = "pending" | "active" | "ended" | "rejected";

export interface PrivateCall {
  id: string;
  roomId: string;
  userId: string;
  userName: string;
  /** 通话时长（分钟） */
  minutes: number;
  priceCoins: number;
  status: PvStatus;
  createdAt: number;
  approvedAt?: number;
  /** 通话到期时间（active 才有；到点由 sweep 自动挂断） */
  expiresAt?: number;
  endedAt?: number;
  endedBy?: string;
}

interface Row {
  id: string;
  room_id: string;
  user_id: string;
  user_name: string | null;
  minutes: number;
  price_coins: number;
  status: PvStatus;
  created_at: number | string;
  approved_at: number | string | null;
  expires_at: number | string | null;
  ended_at: number | string | null;
  ended_by: string | null;
}

function num(v: number | string | null | undefined): number | undefined {
  if (v === null || v === undefined) return undefined;
  return Number(v);
}

function toCall(r: Row): PrivateCall {
  return {
    id: r.id,
    roomId: r.room_id,
    userId: r.user_id,
    userName: r.user_name ?? "",
    minutes: r.minutes,
    priceCoins: r.price_coins,
    status: r.status,
    createdAt: Number(r.created_at),
    approvedAt: num(r.approved_at),
    expiresAt: num(r.expires_at),
    endedAt: num(r.ended_at),
    endedBy: r.ended_by ?? undefined,
  };
}

const COLS = `id, room_id, user_id, user_name, minutes, price_coins, status,
              created_at, approved_at, expires_at, ended_at, ended_by`;

export async function createPrivateCall(input: {
  id: string;
  roomId: string;
  userId: string;
  userName: string;
  minutes: number;
  priceCoins: number;
}): Promise<PrivateCall> {
  const now = Date.now();
  await exec(
    `INSERT INTO private_calls (${COLS}) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, NULL, NULL, NULL, NULL)`,
    [input.id, input.roomId, input.userId, input.userName, input.minutes, input.priceCoins, now],
  );
  const row = await q1<Row>(`SELECT ${COLS} FROM private_calls WHERE id = ?`, [input.id]);
  return toCall(row!);
}

export async function getPrivateCall(id: string): Promise<PrivateCall | undefined> {
  const row = await q1<Row>(`SELECT ${COLS} FROM private_calls WHERE id = ?`, [id]);
  return row ? toCall(row) : undefined;
}

/** 房间内 pending + active 通话（主播审批/面板用） */
export async function listRoomPrivateCalls(roomId: string): Promise<PrivateCall[]> {
  const rows = await q<Row>(
    `SELECT ${COLS} FROM private_calls
     WHERE room_id = ? AND status IN ('pending', 'active')
     ORDER BY created_at DESC`,
    [roomId],
  );
  return rows.map(toCall);
}

/** 用户当前进行中的通话（任意房间；含 pending） */
export async function findOpenCallOfUser(userId: string): Promise<PrivateCall | undefined> {
  const row = await q1<Row>(
    `SELECT ${COLS} FROM private_calls
     WHERE user_id = ? AND status IN ('pending', 'active')
     ORDER BY created_at DESC LIMIT 1`,
    [userId],
  );
  return row ? toCall(row) : undefined;
}

/** 房间当前 active 通话 */
export async function findActiveCallOfRoom(roomId: string): Promise<PrivateCall | undefined> {
  const row = await q1<Row>(
    `SELECT ${COLS} FROM private_calls
     WHERE room_id = ? AND status = 'active'
     ORDER BY approved_at DESC LIMIT 1`,
    [roomId],
  );
  return row ? toCall(row) : undefined;
}

export async function setPrivateCallStatus(
  id: string,
  status: PvStatus,
  patch: { expiresAt?: number; endedBy?: string } = {},
): Promise<void> {
  if (status === "active") {
    await exec(
      "UPDATE private_calls SET status = 'active', approved_at = ?, expires_at = ? WHERE id = ?",
      [Date.now(), patch.expiresAt ?? null, id],
    );
    return;
  }
  if (status === "ended" || status === "rejected") {
    await exec(
      "UPDATE private_calls SET status = ?, ended_at = ?, ended_by = ? WHERE id = ?",
      [status, Date.now(), patch.endedBy ?? null, id],
    );
    return;
  }
  await exec("UPDATE private_calls SET status = ? WHERE id = ?", [status, id]);
}

/** 进行中的全部通话（超管监看 + 到期 sweep 用） */
export async function listActivePrivateCalls(): Promise<PrivateCall[]> {
  const rows = await q<Row>(
    `SELECT ${COLS} FROM private_calls WHERE status IN ('pending', 'active') ORDER BY created_at DESC LIMIT 100`,
  );
  return rows.map(toCall);
}
