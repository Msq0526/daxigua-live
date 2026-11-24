import { exec, q, q1 } from "./mysql";

export type MicStatus = "pending" | "active" | "ended" | "rejected";

export interface MicApplication {
  id: string;
  roomId: string;
  userId: string;
  userName: string;
  seatNo: number;
  priceCoins: number;
  /** 本次申请是否使用了免费次数（1=免费，不扣币；0=付费） */
  freeMic?: number;
  status: MicStatus;
  createdAt: number;
  approvedAt?: number;
  endedAt?: number;
  endedBy?: string;
  /** 费用是否走资金托管（升级前创建的存量记录为 false，沿用旧的「反向转账退款」） */
  escrowed: boolean;
  /** 申请时的房主（上麦后的结算对象）；房间之后被删除也能正确结算 */
  ownerId?: string;
}

interface Row {
  id: string;
  room_id: string;
  user_id: string;
  user_name: string | null;
  seat_no: number;
  price_coins: number;
  free_mic: number | null;
  status: MicStatus;
  created_at: number | string;
  approved_at: number | string | null;
  ended_at: number | string | null;
  ended_by: string | null;
  escrowed: number | string | null;
  owner_id: string | null;
}

function num(v: number | string | null | undefined): number | undefined {
  if (v === null || v === undefined) return undefined;
  return Number(v);
}

function toApp(r: Row): MicApplication {
  return {
    id: r.id,
    roomId: r.room_id,
    userId: r.user_id,
    userName: r.user_name ?? "",
    seatNo: r.seat_no,
    priceCoins: r.price_coins,
    freeMic: r.free_mic ? Number(r.free_mic) : 0,
    status: r.status,
    createdAt: Number(r.created_at),
    approvedAt: num(r.approved_at),
    endedAt: num(r.ended_at),
    endedBy: r.ended_by ?? undefined,
    escrowed: Number(r.escrowed ?? 0) === 1,
    ownerId: r.owner_id ?? undefined,
  };
}

const COLS = `id, room_id, user_id, user_name, seat_no, price_coins, free_mic, status,
              created_at, approved_at, ended_at, ended_by, escrowed, owner_id`;

export async function createMicApplication(input: {
  id: string;
  roomId: string;
  userId: string;
  userName: string;
  seatNo: number;
  priceCoins: number;
  freeMic?: number;
  escrowed?: boolean;
  ownerId?: string;
}): Promise<MicApplication> {
  const now = Date.now();
  const freeMic = input.freeMic ? 1 : 0;
  const escrowed = input.escrowed ? 1 : 0;
  await exec(
    `INSERT INTO mic_applications (id, room_id, user_id, user_name, seat_no, price_coins, free_mic, status,
                                    created_at, approved_at, ended_at, ended_by, escrowed, owner_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, NULL, NULL, NULL, ?, ?)`,
    [
      input.id,
      input.roomId,
      input.userId,
      input.userName,
      input.seatNo,
      input.priceCoins,
      freeMic,
      now,
      escrowed,
      input.ownerId ?? null,
    ],
  );
  return {
    id: input.id,
    roomId: input.roomId,
    userId: input.userId,
    userName: input.userName,
    seatNo: input.seatNo,
    priceCoins: input.priceCoins,
    freeMic,
    status: "pending",
    createdAt: now,
    escrowed: escrowed === 1,
    ownerId: input.ownerId,
  };
}

export async function getMicApplication(id: string): Promise<MicApplication | undefined> {
  const row = await q1<Row>(`SELECT ${COLS} FROM mic_applications WHERE id = ?`, [id]);
  return row ? toApp(row) : undefined;
}

/** 房间内待审批 + 在麦上的记录（房主审批面板/观众视角都用这个） */
export async function listRoomMic(roomId: string): Promise<MicApplication[]> {
  const rows = await q<Row>(
    `SELECT ${COLS} FROM mic_applications
      WHERE room_id = ? AND status IN ('pending','active')
      ORDER BY status = 'active' DESC, created_at ASC`,
    [roomId],
  );
  return rows.map(toApp);
}

/** 全站未结束的连麦记录（定时清理用：超时未审批 / 房间已停播却还挂在麦上） */
export async function listOpenMicApplications(): Promise<MicApplication[]> {
  const rows = await q<Row>(
    `SELECT ${COLS} FROM mic_applications WHERE status IN ('pending','active')
      ORDER BY created_at ASC LIMIT 300`,
  );
  return rows.map(toApp);
}

/** 某用户在该房间是否有未结束的申请（防重复扣费） */
export async function findActiveMicOfUser(
  roomId: string,
  userId: string,
): Promise<MicApplication | undefined> {
  const row = await q1<Row>(
    `SELECT ${COLS} FROM mic_applications
      WHERE room_id = ? AND user_id = ? AND status IN ('pending','active')
      LIMIT 1`,
    [roomId, userId],
  );
  return row ? toApp(row) : undefined;
}

export async function countActiveMic(roomId: string): Promise<number> {
  const row = await q1<{ c: number | string }>(
    `SELECT COUNT(*) AS c FROM mic_applications WHERE room_id = ? AND status = 'active'`,
    [roomId],
  );
  return Number(row?.c ?? 0);
}

/** 已被占用的麦位号 */
export async function usedSeatNos(roomId: string): Promise<number[]> {
  const rows = await q<{ seat_no: number }>(
    `SELECT seat_no FROM mic_applications WHERE room_id = ? AND status IN ('pending','active')`,
    [roomId],
  );
  return rows.map((r) => Number(r.seat_no));
}

export async function setMicStatus(
  id: string,
  status: MicStatus,
  extra: { endedBy?: string } = {},
): Promise<void> {
  const now = Date.now();
  if (status === "active") {
    await exec(`UPDATE mic_applications SET status = 'active', approved_at = ? WHERE id = ?`, [
      now,
      id,
    ]);
    return;
  }
  if (status === "ended" || status === "rejected") {
    // 拒绝也记录是谁 / 何时处理的（房主拒绝、申请人取消、系统超时清理），便于对账
    await exec(
      `UPDATE mic_applications SET status = ?, ended_at = ?, ended_by = ? WHERE id = ?`,
      [status, now, extra.endedBy ?? null, id],
    );
    return;
  }
  await exec(`UPDATE mic_applications SET status = ? WHERE id = ?`, [status, id]);
}

/** 用户当前在别的房间的有效连麦（「一次只能连一个麦」） */
export async function findActiveMicAnywhere(userId: string): Promise<MicApplication | undefined> {
  const row = await q1<Row>(
    `SELECT ${COLS} FROM mic_applications WHERE user_id = ? AND status IN ('pending','active') LIMIT 1`,
    [userId],
  );
  return row ? toApp(row) : undefined;
}

/** 用户正在麦上的记录（推流端点 /api/mic/publish 用） */
export async function findActiveMicOfUserAnywhere(
  userId: string,
): Promise<MicApplication | undefined> {
  const row = await q1<Row>(
    `SELECT ${COLS} FROM mic_applications WHERE user_id = ? AND status = 'active'
      ORDER BY approved_at DESC LIMIT 1`,
    [userId],
  );
  return row ? toApp(row) : undefined;
}
