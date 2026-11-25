import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * admin 观看权限短路单测（融入 vip.service.spec 同款 mock 体系）：
 * - admin 进付费房：heartbeat 不扣费（免票巡查）
 * - admin 进密码房：WS join 免密码放行并广播最高档进场特效
 * - 普通用户进密码房：仍被拒（password）
 */
const db = vi.hoisted(() => {
  const trialRows = new Map<string, number>();
  const conn = {
    query: vi.fn(async () => [[], []]),
    execute: vi.fn(async () => [{ affectedRows: 1 }, []]),
  };
  const tx = vi.fn(async (fn: (c: typeof conn) => Promise<unknown>) => fn(conn));
  return {
    trialRows,
    conn,
    tx,
    q: vi.fn(async (_sql: string, _params: unknown[] = []) => [] as unknown[]),
    q1: vi.fn(async (_sql: string, _params: unknown[] = []) => null as unknown),
    exec: vi.fn(async (_sql: string, _params: unknown[] = []) => ({ affectedRows: 1 })),
  };
});

vi.mock("../common/mysql", () => db);

const redisMock = vi.hoisted(() => ({
  sismember: vi.fn(async () => 0),
  incrby: vi.fn(async () => 10),
  expire: vi.fn(async () => 1),
}));

vi.mock("../common/redis", () => ({ redis: () => redisMock }));

vi.mock("../common/wallet-store", () => ({
  getBalance: vi.fn(async () => ({ coins: 0, totalRecharged: 0, totalWithdrawn: 0, frozenCoins: 0 })),
  transferCoins: vi.fn(async () => ({ fromAfter: 0, toAfter: 0 })),
}));

const roomStore = vi.hoisted(() => ({
  getRoom: vi.fn(async () => ({
    id: "room_1",
    ownerId: "u_owner",
    isPaid: false,
    pricePerMinCoins: 0,
    status: "active",
  })),
  invalidateCache: vi.fn(),
}));

vi.mock("../common/room-store", () => roomStore);

const adminMock = vi.hoisted(() => ({
  resolveAdmin: vi.fn(async (userId: string) =>
    userId === "u_admin" ? { isSuperAdmin: true, permissions: [] } : { isSuperAdmin: false, permissions: [] },
  ),
}));

vi.mock("../common/admin", () => adminMock);

const levelMock = vi.hoisted(() => ({
  buildEntryEffect: vi.fn(async (userId: string) =>
    userId === "u_admin"
      ? { level: 10, levelBadge: "👑", effectTier: 3 }
      : { level: 0, levelBadge: "", effectTier: 0 },
  ),
  getLevelRow: vi.fn(async () => null),
}));

vi.mock("../common/level-store", () => levelMock);

const userStore = vi.hoisted(() => ({
  getUserById: vi.fn(async (userId: string) => ({ id: userId, name: `名-${userId}`, username: userId })),
  // 网关握手用会话快照校验登录态：这里恒为「有效且未吊销」
  getSessionGuard: vi.fn(async () => ({ tokenVersion: 0, banned: false, disabled: false })),
}));

vi.mock("../common/user-store", () => userStore);

const eventBusMock = vi.hoisted(() => ({ emit: vi.fn(), on: vi.fn() }));

vi.mock("../common/event-bus", () => ({
  EVT: { ROOM_ENTRY: "room.entry", ROOM_STATUS: "room.status" },
  INTERNAL_EVENTS: { SESSIONS_REVOKED: "internal:sessions.revoked" },
  eventBus: eventBusMock,
  publishEvent: eventBusMock.emit,
}));

const system = vi.hoisted(() => ({
  getConfig: vi.fn(async () => ({
    vip_enabled: "true",
    vip_price_coins: "500",
    vip_duration_hours: "24",
    free_trial_seconds: "180",
    paid_room_enabled: "true",
  })),
}));

vi.mock("../system/system.service", () => ({
  SystemService: class {
    getConfig = system.getConfig;
  },
}));

vi.mock("../common/jwt", () => ({
  verifyJwt: vi.fn(async (token: string) => (token === "admin_token" ? { sub: "u_admin" } : token === "user_token" ? { sub: "u_plain" } : null)),
}));

// 播放会话：这里只关心豁免逻辑，凭据签发一律桩掉（实现见 play-session.spec.ts）
vi.mock("../common/play-session", () => ({
  issueRoomPlaySession: vi.fn(async () => "sid_x"),
  renewRoomPlaySession: vi.fn(async () => false),
  revokePlaySession: vi.fn(async () => undefined),
  getPlaySession: vi.fn(async () => null),
  PLAY_SESSION_TTL_MS: 90_000,
}));

import { createHash } from "crypto";
import { VipService } from "../vip/vip.service";
import { RealtimeGateway } from "../realtime/realtime.gateway";

const hashPassword = (pwd: string): string => createHash("sha256").update(pwd).digest("hex");

const svc = () => new VipService({ getConfig: system.getConfig } as never);

describe("admin 观看权限短路", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    db.q.mockResolvedValue([]);
    db.q1.mockResolvedValue(null);
    redisMock.incrby.mockResolvedValue(10);
  });

  it("admin 进付费房：heartbeat 免票（mode=owner），不 incrby 不转账", async () => {
    roomStore.getRoom.mockResolvedValue({
      id: "room_paid",
      ownerId: "u_owner",
      isPaid: true,
      pricePerMinCoins: 9,
    });

    const res = await svc().heartbeat("room_paid", "u_admin");

    expect(res).toEqual({ ok: true, mode: "owner", playSid: "sid_x" });
    expect(redisMock.incrby).not.toHaveBeenCalled();
    expect(db.tx).not.toHaveBeenCalled();
    // transferCoins 来自 wallet-store mock：未发生任何结算
    expect(db.q).not.toHaveBeenCalled();
  });

  it("admin 进免费房：免试看，不写 watch_trials", async () => {
    const res = await svc().heartbeat("room_1", "u_admin");
    expect(res).toEqual({ ok: true, mode: "owner", playSid: "sid_x" });
    expect(db.conn.execute).not.toHaveBeenCalled();
  });

  it("admin 进密码房：免密码 join + 广播 VIP10 最高档进场特效", async () => {
    const gw = new RealtimeGateway();
    const client = {
      handshake: { auth: { token: "admin_token" } },
      join: vi.fn(),
      leave: vi.fn(),
      data: {} as Record<string, unknown>,
      emit: vi.fn(),
    } as never;

    await (gw as unknown as { handleJoinRoom(c: never, p: { roomId: string }): Promise<void> }).handleJoinRoom(client, {
      roomId: "room_secret",
      // 故意不给密码
    });

    expect(client.join).toHaveBeenCalledWith("room:room_secret");
    expect(client.emit).not.toHaveBeenCalledWith("join_denied", expect.anything());
    // 进场广播：admin → VIP10 👑 tier3
    expect(eventBusMock.emit).toHaveBeenCalledWith(
      "room.entry",
      expect.objectContaining({ roomId: "room_secret", userId: "u_admin", level: 10, levelBadge: "👑", effectTier: 3 }),
    );
  });

  it("普通用户进密码房：无密码仍被拒（回归：admin 短路不破坏原校验）", async () => {
    roomStore.getRoom.mockResolvedValue({
      id: "room_secret",
      ownerId: "u_owner",
      passwordHash: hashPassword("123456"),
      banned: false,
      status: "active",
    });
    const gw = new RealtimeGateway();
    const client = {
      handshake: { auth: { token: "user_token" } },
      join: vi.fn(),
      leave: vi.fn(),
      data: {} as Record<string, unknown>,
      emit: vi.fn(),
    } as never;

    await (gw as unknown as { handleJoinRoom(c: never, p: { roomId: string; password?: string }): Promise<void> }).handleJoinRoom(client, {
      roomId: "room_secret",
    });

    expect(client.join).not.toHaveBeenCalled();
    expect(client.emit).toHaveBeenCalledWith("join_denied", { roomId: "room_secret", reason: "password" });
    expect(eventBusMock.emit).not.toHaveBeenCalled();
  });
});
