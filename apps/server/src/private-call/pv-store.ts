import type { PrivateCallBusyMessage } from "@starlive/shared";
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
  /** 费用是否走资金托管（升级前创建的存量记录为 false，沿用旧的「反向转账退款」） */
  escrowed: boolean;
  /** 申请时的房主（履约后的结算对象）；房间之后被删除也能正确结算 */
  ownerId?: string;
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
  escrowed: number | string | null;
  owner_id: string | null;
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
    // BIGINT 列 mysql2 返回字符串；资金函数要求整数金额，这里统一转成数字
    // （实测踩过：priceCoins 是 "66" 时托管校验不过，退款 / 结算全部失败）
    minutes: Number(r.minutes),
    priceCoins: Number(r.price_coins),
    status: r.status,
    createdAt: Number(r.created_at),
    approvedAt: num(r.approved_at),
    expiresAt: num(r.expires_at),
    endedAt: num(r.ended_at),
    endedBy: r.ended_by ?? undefined,
    escrowed: Number(r.escrowed ?? 0) === 1,
    ownerId: r.owner_id ?? undefined,
  };
}

const COLS = `id, room_id, user_id, user_name, minutes, price_coins, status,
              created_at, approved_at, expires_at, ended_at, ended_by, escrowed, owner_id`;

export async function createPrivateCall(input: {
  id: string;
  roomId: string;
  userId: string;
  userName: string;
  minutes: number;
  priceCoins: number;
  escrowed?: boolean;
  ownerId?: string;
}): Promise<PrivateCall> {
  const now = Date.now();
  await exec(
    `INSERT INTO private_calls (id, room_id, user_id, user_name, minutes, price_coins, status,
                                created_at, approved_at, expires_at, ended_at, ended_by, escrowed, owner_id)
     VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, NULL, NULL, NULL, NULL, ?, ?)`,
    [
      input.id,
      input.roomId,
      input.userId,
      input.userName,
      input.minutes,
      input.priceCoins,
      now,
      input.escrowed ? 1 : 0,
      input.ownerId ?? null,
    ],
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

/**
 * 直播间公开的「主播忙碌」状态：只说明主播是不是在私密通话中、还要多久结束。
 * 不带通话 ID、发起人——同房观众只需要知道要等多久；通话 ID 可直接拼出流地址，绝不能外传。
 */
export function busyView(
  roomId: string,
  call: { status: string; minutes: number; expiresAt?: number; approvedAt?: number } | null | undefined,
): PrivateCallBusyMessage | null {
  if (!call || call.status !== "active") return null;
  return {
    roomId,
    inCall: true,
    expiresAt: call.expiresAt,
    minutes: call.minutes,
    startedAt: call.approvedAt,
    ts: Date.now(),
  };
}

/** 通话结束 / 主播空闲 */
export function idleView(roomId: string): PrivateCallBusyMessage {
  return { roomId, inCall: false, ts: Date.now() };
}

/** 「还要等多久」的人话（给接口报错与界面提示共用） */
export function waitHint(expiresAt: number | undefined, now = Date.now()): string {
  const left = Math.max(0, Math.ceil(((expiresAt ?? 0) - now) / 1000));
  const m = Math.floor(left / 60);
  const s = left % 60;
  return m > 0 ? `${m} 分 ${s} 秒` : `${s} 秒`;
}
