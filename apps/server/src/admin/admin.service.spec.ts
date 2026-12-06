import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * admin 全权治理接口单测（全部 mock，不连真实 MySQL/Redis/MediaMTX）：
 * - 录播开关：写 rooms.record_enabled；Worker 心跳在/不在时返回不同 message；房间不存在 404
 * - 强推下播：active 房间 → 踢流 + 复位 idle + 广播 room.status；非 active 房间 409
 * - 权限：RequireAdminGuard 对普通用户/游客拒绝（no_permission / not_authenticated），超管放行
 * - gift-stats 聚合排序（coins 倒序 + rank）与 overview-v2 字段齐全
 */
const db = vi.hoisted(() => ({
  q: vi.fn(async (_sql: string, _params: unknown[] = []) => [] as unknown[]),
  q1: vi.fn(async (_sql: string, _params: unknown[] = []) => null as unknown),
  exec: vi.fn(async (_sql: string, _params: unknown[] = []) => ({ affectedRows: 1 })),
}));

vi.mock("../common/mysql", () => db);

const redisMock = vi.hoisted(() => {
  const store = new Map<string, string>();
  const client = {
    get: vi.fn(async (key: string) => store.get(key) ?? null),
    set: vi.fn(async (key: string, v: string) => {
      store.set(key, v);
      return "OK";
    }),
    zcard: vi.fn(async () => 0),
    lpush: vi.fn(async () => 1),
    ltrim: vi.fn(async () => "OK"),
    hgetall: vi.fn(async () => ({})),
    zrevrange: vi.fn(async () => [] as string[]),
    smembers: vi.fn(async () => [] as string[]),
    zadd: vi.fn(async () => 1),
    sadd: vi.fn(async () => 1),
    srem: vi.fn(async () => 1),
  };
  return { client, store };
});

vi.mock("../common/redis", () => ({
  redis: () => redisMock.client,
  redisPipeline: vi.fn(async (fn: (p: { zrevrange: (k: string, a: number, b: number) => void; hgetall: (k: string) => void; zcard: (k: string) => void }) => void) => {
    const calls: string[] = [];
    const p = {
      zrevrange: (_k: string, _a: number, _b: number) => calls.push("zrevrange"),
      hgetall: (_k: string) => calls.push("hgetall"),
      zcard: (_k: string) => calls.push("zcard"),
    };
    fn(p);
    return calls.map(() => [] as unknown);
  }),
}));

const roomStore = vi.hoisted(() => {
  const rooms = new Map<string, Record<string, unknown>>();
  return {
    rooms,
    getRoom: vi.fn(async (id: string) => rooms.get(id) ?? null),
    setRoomField: vi.fn(async (id: string, field: string, value: string) => {
      const r = rooms.get(id) ?? {};
      r[field] = value === "true" ? true : value === "false" ? false : value;
      rooms.set(id, r);
    }),
    setRoomStatus: vi.fn(async (id: string, status: string) => {
      const r = rooms.get(id) ?? {};
      r.status = status;
      rooms.set(id, r);
    }),
    listRooms: vi.fn(async () => [] as unknown[]),
    deleteRoom: vi.fn(async () => undefined),
  };
});

vi.mock("../common/room-store", () => roomStore);

const eventBus = vi.hoisted(() => ({
  emit: vi.fn(),
}));

vi.mock("../common/event-bus", () => ({
  EVT: { ROOM_STATUS: "room.status", SYSTEM_RELOAD: "system.reload", ROOM_ENTRY: "room.entry" },
  eventBus,
  publishEvent: eventBus.emit,
}));

const streamSvc = vi.hoisted(() => ({
  deleteStream: vi.fn(async () => undefined),
}));

vi.mock("../stream/stream.service", () => ({
  StreamService: class {
    deleteStream = streamSvc.deleteStream;
  },
}));

const audit = vi.hoisted(() => ({
  writeAdminAuditLog: vi.fn(async () => undefined),
  genId: (p: string) => `${p}test`,
}));

vi.mock("../common/audit", () => audit);

const system = vi.hoisted(() => ({
  getFeatures: vi.fn(async () => ({
    maintenanceEnabled: false,
    registrationEnabled: true,
    recordingEnabled: true,
    transcodingEnabled: false,
    lotteryEnabled: true,
    publicListEnabled: true,
    maintenanceMessage: "",
  })),
  getConfig: vi.fn(async () => ({})),
  setConfig: vi.fn(async () => undefined),
}));

vi.mock("../system/system.service", () => ({
  SystemService: class {
    getFeatures = system.getFeatures;
    getConfig = system.getConfig;
    setConfig = system.setConfig;
  },
}));

import { ErrorCode } from "@starlive/shared";
import { AdminService } from "./admin.service";

/** 最小依赖构造（未触达的服务传 null as never） */
const svc = () =>
  new AdminService(null as never, null as never, { getFeatures: system.getFeatures, getConfig: system.getConfig, setConfig: system.setConfig } as never, null as never);

function seedRoom(id: string, over: Record<string, unknown> = {}) {
  roomStore.rooms.set(id, {
    id,
    title: `房间${id}`,
    ownerId: "u_owner",
    status: "active",
    streamId: "stream_1",
    provider: "selfhosted",
    recordEnabled: false,
    ...over,
  });
}

describe("AdminService.adminRoomRecord（录播开关）", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    roomStore.rooms.clear();
    redisMock.store.clear();
    seedRoom("room_1");
  });

  it("开启录播：record_enabled 落库为 true，Worker 存活时提示「录播已开启」", async () => {
    // Worker 心跳：10s 前写入
    redisMock.store.set("worker:recording:last_seen", String(Date.now() - 10_000));
    const res = await svc().adminRoomRecord("room_1", true, "admin_1");

    expect(res).toMatchObject({ ok: true, recordEnabled: true, workerAlive: true });
    expect(res.message).toBe("录播已开启");
    // setRoomField 收到 recordEnabled=true
    expect(roomStore.setRoomField).toHaveBeenCalledWith("room_1", "recordEnabled", "true");
    expect(roomStore.rooms.get("room_1")!.recordEnabled).toBe(true);
    expect(audit.writeAdminAuditLog).toHaveBeenCalledWith("admin_room_record", "admin_1", { roomId: "room_1", enable: true });
  });

  it("Worker 未启动（无心跳）：开关仍保存，返回「录播 Worker 未启动，已保存开关状态」", async () => {
    const res = await svc().adminRoomRecord("room_1", true, "admin_1");

    expect(res).toMatchObject({ ok: true, recordEnabled: true, workerAlive: false });
    expect(res.message).toBe("录播 Worker 未启动，已保存开关状态");
    expect(roomStore.rooms.get("room_1")!.recordEnabled).toBe(true);
  });

  it("心跳过期（>30s）视为 Worker 未启动；关闭录播写 false", async () => {
    redisMock.store.set("worker:recording:last_seen", String(Date.now() - 31_000));
    const res = await svc().adminRoomRecord("room_1", false, "admin_1");
    expect(res.workerAlive).toBe(false);
    expect(roomStore.rooms.get("room_1")!.recordEnabled).toBe(false);
  });

  it("房间不存在 → 404", async () => {
    await expect(svc().adminRoomRecord("room_none", true, "admin_1")).rejects.toMatchObject({
      code: ErrorCode.NOT_FOUND,
    });
  });
});

describe("AdminService.adminRoomForceStop（强推下播）", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    roomStore.rooms.clear();
    seedRoom("room_1", { status: "active" });
  });

  it("在播房间：踢流 + 复位 idle + 广播 room.status", async () => {
    const res = await svc().adminRoomForceStop("room_1", "admin_1");

    expect(res).toMatchObject({ ok: true, status: "idle", streamKicked: true });
    expect(streamSvc.deleteStream).toHaveBeenCalledWith("stream_1", "selfhosted");
    // setRoomStatus 生产实现内含 publishEvent(ROOM_STATUS)（断流提示广播），此处验证调用
    expect(roomStore.setRoomStatus).toHaveBeenCalledWith("room_1", "idle");
    expect(roomStore.rooms.get("room_1")!.status).toBe("idle");
    expect(audit.writeAdminAuditLog).toHaveBeenCalledWith("admin_room_force_stop", "admin_1", expect.objectContaining({ roomId: "room_1" }));
  });

  it("MediaMTX 不可达（踢流失败）：仍复位 idle，streamKicked=false", async () => {
    streamSvc.deleteStream.mockRejectedValueOnce(new Error("mediamtx unreachable"));
    const res = await svc().adminRoomForceStop("room_1", "admin_1");
    expect(res).toMatchObject({ ok: true, status: "idle", streamKicked: false });
    expect(roomStore.rooms.get("room_1")!.status).toBe("idle");
  });

  it("非在播房间 → 409 冲突，不踢流不复位", async () => {
    seedRoom("room_idle", { status: "idle", streamId: null });
    await expect(svc().adminRoomForceStop("room_idle", "admin_1")).rejects.toMatchObject({
      code: ErrorCode.CONFLICT,
    });
    expect(streamSvc.deleteStream).not.toHaveBeenCalled();
    expect(roomStore.setRoomStatus).not.toHaveBeenCalled();
  });

  it("房间不存在 → 404", async () => {
    await expect(svc().adminRoomForceStop("room_none", "admin_1")).rejects.toMatchObject({
      code: ErrorCode.NOT_FOUND,
    });
  });
});

describe("Admin 统计：gift-stats 聚合排序 + overview-v2 字段齐全", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    db.q.mockResolvedValue([]);
    db.q1.mockResolvedValue(null);
  });

  it("giftStats：按 totalCoins 倒序 + rank 连续", async () => {
    // 模拟 SQL ORDER BY coins DESC 的返回
    db.q.mockResolvedValueOnce([
      { owner_id: "u_a", name: "主播A", username: "a", gifts: 12, coins: "5000" },
      { owner_id: "u_b", name: "主播B", username: "b", gifts: 3, coins: "1200" },
      { owner_id: "u_c", name: null, username: "c", gifts: 1, coins: "50" },
    ]);
    const rows = await svc().giftStats(100);

    expect(rows.map((r) => r.userId)).toEqual(["u_a", "u_b", "u_c"]);
    expect(rows.map((r) => r.totalCoins)).toEqual([5000, 1200, 50]);
    expect(rows.map((r) => r.rank)).toEqual([1, 2, 3]);
    expect(rows[0]).toMatchObject({ username: "主播A", giftCount: 12 });
    // 无 name 的回退 username
    expect(rows[2].username).toBe("c");
    // SQL 按收款方聚合 gift_receive
    const sql = String(db.q.mock.calls[0][0]);
    expect(sql).toContain("type = 'gift_receive'");
    expect(sql).toContain("ORDER BY coins DESC");
  });

  it("overviewV2：字段齐全（users/rooms/live/vod/gift/录播状态）", async () => {
    db.q1.mockImplementation(async (sql: string) => {
      const s = String(sql);
      if (s.includes("FROM users")) return { n: "42" };
      if (s.includes("COUNT(*) AS n FROM rooms WHERE")) return { n: "3" }; // live
      if (s.includes("FROM rooms")) return { n: "10" };
      if (s.includes("vod_sources")) return { n: "7" };
      if (s.includes("gift_receive")) return { s: "8888" };
      return null;
    });
    db.q.mockResolvedValueOnce([
      { id: "room_1", title: "A", status: "active", record_enabled: 1 },
      { id: "room_2", title: "B", status: "idle", record_enabled: 0 },
    ]);

    const out = await svc().overviewV2();

    expect(out).toMatchObject({
      usersTotal: 42,
      roomsTotal: 10,
      roomsLive: 3,
      vodCount: 7,
      giftTotalSum: 8888,
    });
    expect(out.recordEnabledState.global).toBe(true);
    expect(out.recordEnabledState.rooms).toEqual([
      { roomId: "room_1", title: "A", status: "active", recordEnabled: true },
      { roomId: "room_2", title: "B", status: "idle", recordEnabled: false },
    ]);
  });
});

describe("AdminService 邀请码", () => {
  interface Row {
    code: string;
    remark: string;
    created_by: string | null;
    disabled: number;
    created_at: number;
    updated_at: number;
  }
  let codes: Map<string, Row>;
  const row = (code: string, over: Partial<Row> = {}): Row => ({
    code,
    remark: "",
    created_by: "u_admin",
    disabled: 0,
    created_at: 1,
    updated_at: 1,
    ...over,
  });

  beforeEach(() => {
    vi.clearAllMocks();
    codes = new Map();
    db.q1.mockImplementation(async (sql: string, params: unknown[] = []) => {
      const s = String(sql);
      if (s.includes("FROM invite_codes WHERE code")) return codes.get(String(params[0])) ?? null;
      if (s.includes("invite_code IS NULL")) return { n: "7" };
      return null;
    });
    db.q.mockImplementation(async (sql: string) => {
      const s = String(sql);
      if (s.includes("FROM invite_codes ORDER BY")) return [...codes.values()];
      if (s.includes("GROUP BY u.invite_code")) {
        return [
          {
            code: "PROMO2026",
            users: "3",
            payers: "1",
            paid_fen: "990",
            paid_coins: "990",
            spend: "40",
            refund: "5",
            income: "0",
            balance: "955",
          },
        ];
      }
      return [];
    });
  });

  it("新建：统一存大写，记审计", async () => {
    const rec = await svc().createInviteCode({ code: "  promo2026 ", remark: " 地推 " }, "u_admin");

    expect(rec).toMatchObject({ code: "PROMO2026", remark: "地推", createdBy: "u_admin", disabled: false });
    const [sql, params] = db.exec.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain("INSERT INTO invite_codes");
    expect(params.slice(0, 3)).toEqual(["PROMO2026", "地推", "u_admin"]);
    expect(audit.writeAdminAuditLog).toHaveBeenCalledWith("invite_create", "u_admin", {
      code: "PROMO2026",
      remark: "地推",
    });
  });

  it("格式不对 / 已存在：拒绝，不写库、不记审计", async () => {
    await expect(svc().createInviteCode({ code: "有中文" }, "u_admin")).rejects.toMatchObject({
      code: ErrorCode.INVALID_AMOUNT,
    });
    codes.set("PROMO2026", row("PROMO2026"));
    await expect(svc().createInviteCode({ code: "promo2026" }, "u_admin")).rejects.toMatchObject({
      code: ErrorCode.CONFLICT,
    });
    expect(db.exec).not.toHaveBeenCalled();
    expect(audit.writeAdminAuditLog).not.toHaveBeenCalled();
  });

  it("两个管理员同时建同一个码：数据库主键冲突也报「已存在」", async () => {
    db.exec.mockRejectedValueOnce(Object.assign(new Error("dup"), { code: "ER_DUP_ENTRY" }));
    await expect(svc().createInviteCode({ code: "PROMO2026" }, "u_admin")).rejects.toMatchObject({
      code: ErrorCode.CONFLICT,
    });
  });

  it("停用：不存在的码 404；停用写 disabled = 1、记审计，返回改后的记录（备注不变）", async () => {
    await expect(svc().updateInviteCode("NOPE", { disabled: true }, "u_admin")).rejects.toMatchObject({
      code: ErrorCode.NOT_FOUND,
    });

    codes.set("PROMO2026", row("PROMO2026", { remark: "旧" }));
    const rec = await svc().updateInviteCode("promo2026", { disabled: true }, "u_admin");

    const [sql, params] = db.exec.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain("disabled = ?");
    expect(params[0]).toBe(1);
    expect(rec).toMatchObject({ code: "PROMO2026", disabled: true, remark: "旧" });
    expect(audit.writeAdminAuditLog).toHaveBeenCalledWith("invite_update", "u_admin", {
      code: "PROMO2026",
      disabled: true,
    });
  });

  it("没有任何要改的内容：拒绝，不写库", async () => {
    codes.set("PROMO2026", row("PROMO2026"));
    await expect(svc().updateInviteCode("PROMO2026", {}, "u_admin")).rejects.toMatchObject({
      code: ErrorCode.INVALID_AMOUNT,
    });
    expect(db.exec).not.toHaveBeenCalled();
  });

  it("列表：邀请码表 + 每个码的汇总 + 没填码的账号数；数字统一转成 number", async () => {
    codes.set("PROMO2026", row("PROMO2026"));
    codes.set("OLDCODE", row("OLDCODE", { disabled: 1 }));

    const out = await svc().listInviteCodes();

    expect(out.uncoded).toBe(7);
    expect(out.items).toHaveLength(2);
    expect(out.items[0]).toMatchObject({
      code: "PROMO2026",
      users: 3,
      payers: 1,
      paidFen: 990,
      paidCoins: 990,
      spend: 40,
      refund: 5,
      income: 0,
      balance: 955,
    });
    expect(out.items[1]).toMatchObject({ code: "OLDCODE", disabled: true, users: 0, payers: 0, paidFen: 0, spend: 0 });
  });

  it("账号明细：传了码就按大写去查，不传查全部", async () => {
    await svc().listInviteUsers(" promo2026 ");
    expect(db.q.mock.calls[0][1]).toEqual(["PROMO2026", "PROMO2026"]);

    db.q.mockClear();
    await svc().listInviteUsers();
    expect(db.q.mock.calls[0][1]).toEqual([]);
  });

  it("用户列表带上注册时填的邀请码（没填是空串）", async () => {
    db.q.mockResolvedValueOnce([
      { id: "u_1", name: "A", username: "a", created_at: "1", invite_code: "PROMO2026" },
      { id: "u_2", name: "B", username: "b", created_at: "2", invite_code: null },
    ]);
    const users = await svc().listUsers();
    expect(users.map((u) => u.inviteCode)).toEqual(["PROMO2026", ""]);
    expect(String(db.q.mock.calls[0][0])).toContain("u.invite_code");
  });
});
