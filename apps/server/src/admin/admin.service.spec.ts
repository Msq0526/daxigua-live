import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * admin 全权治理接口单测（全部 mock，不连真实 MySQL/Redis/MediaMTX）：
 * - 录播开关：写 rooms.record_enabled；Worker 心跳在/不在时返回不同 message；房间不存在 404
 * - 强推下播：active 房间 → 踢流 + 复位 idle + 广播 room.status；非 active 房间 409
 * - 权限：RequireAdminGuard 对普通用户/游客拒绝（no_permission / not_authenticated），超管放行
 * - gift-stats 聚合排序（coins 倒序 + rank）与 overview-v2 字段齐全
 */
const txConn = vi.hoisted(() => ({
  execute: vi.fn(async (_sql: string, _params: unknown[] = []) => ({ affectedRows: 1 })),
}));
const db = vi.hoisted(() => ({
  q: vi.fn(async (_sql: string, _params: unknown[] = []) => [] as unknown[]),
  q1: vi.fn(async (_sql: string, _params: unknown[] = []) => null as unknown),
  exec: vi.fn(async (_sql: string, _params: unknown[] = []) => ({ affectedRows: 1 })),
  tx: vi.fn(async (fn: (conn: typeof txConn) => Promise<unknown>) => fn(txConn)),
}));

vi.mock("../common/mysql", () => db);

const redisMock = vi.hoisted(() => {
  const store = new Map<string, string>();
  /** hash：键 → (字段 → 值)；set：键 → 成员 */
  const hashes = new Map<string, Map<string, string>>();
  const sets = new Map<string, Set<string>>();
  const client = {
    get: vi.fn(async (key: string) => store.get(key) ?? null),
    set: vi.fn(async (key: string, v: string) => {
      store.set(key, v);
      return "OK";
    }),
    zcard: vi.fn(async () => 0),
    lpush: vi.fn(async () => 1),
    ltrim: vi.fn(async () => "OK"),
    hgetall: vi.fn(async (key: string) => Object.fromEntries(hashes.get(key) ?? [])),
    hset: vi.fn(async (key: string, a: unknown, b?: unknown) => {
      const h = hashes.get(key) ?? new Map<string, string>();
      if (a && typeof a === "object") {
        for (const [f, v] of Object.entries(a as Record<string, unknown>)) h.set(f, String(v));
      } else {
        h.set(String(a), String(b));
      }
      hashes.set(key, h);
      return 1;
    }),
    hdel: vi.fn(async (key: string, ...fields: string[]) => {
      const h = hashes.get(key);
      let n = 0;
      for (const f of fields) if (h?.delete(f)) n += 1;
      return n;
    }),
    zrevrange: vi.fn(async () => [] as string[]),
    lrange: vi.fn(async (_key: string, _start: number, _stop: number) => [] as string[]),
    smembers: vi.fn(async (key: string) => [...(sets.get(key) ?? [])]),
    scard: vi.fn(async (key: string) => sets.get(key)?.size ?? 0),
    zadd: vi.fn(async () => 1),
    sadd: vi.fn(async (key: string, ...members: string[]) => {
      const set = sets.get(key) ?? new Set<string>();
      let n = 0;
      for (const m of members) {
        if (!set.has(m)) {
          set.add(m);
          n += 1;
        }
      }
      sets.set(key, set);
      return n;
    }),
    srem: vi.fn(async (key: string, ...members: string[]) => {
      let n = 0;
      for (const m of members) if (sets.get(key)?.delete(m)) n += 1;
      return n;
    }),
  };
  return { client, store, hashes, sets };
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
    countViewersBatch: vi.fn(async () => new Map<string, { viewerCount: number }>()),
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
import { invalidateCache } from "../common/cache";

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

describe("Admin 列表：用户 ID 补昵称 / 用户名（批量查询，避免 N+1）", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    db.q.mockResolvedValue([]);
    db.q1.mockResolvedValue(null);
    redisMock.client.lrange.mockResolvedValue([]);
  });

  it("listWithdrawals：申请人补 userName / username；查不到的用户回退空串", async () => {
    db.q.mockResolvedValueOnce([
      { id: "u9", username: "alice", name: "爱丽丝" },
    ]);
    const wallet = {
      listWithdrawalsByStatus: vi.fn(async () => [
        {
          id: "wd_1",
          userId: "u9",
          amount: 10,
          fee: 2,
          net: 8,
          coins: 100,
          coinRate: 100,
          status: "pending",
          createdAt: 1,
        },
        {
          id: "wd_2",
          userId: "u_gone",
          amount: 1,
          fee: 0,
          net: 1,
          coins: 10,
          coinRate: 100,
          status: "pending",
          createdAt: 2,
        },
      ]),
    };
    const svc = new AdminService(wallet as never, null as never, {} as never, null as never);
    const rows = await svc.listWithdrawals("pending");
    expect(rows[0]).toMatchObject({ userId: "u9", userName: "爱丽丝", username: "alice" });
    expect(rows[1]).toMatchObject({ userId: "u_gone", userName: "", username: "" });
    // 一次 IN 批量查询，而不是每行查一次
    expect(String(db.q.mock.calls[0][0])).toContain("SELECT * FROM users WHERE id IN");
    expect(db.q).toHaveBeenCalledTimes(1);
  });

  it("listRooms：房主补 ownerName / ownerUsername，并返回 roomType", async () => {
    roomStore.listRooms.mockResolvedValueOnce([
      {
        id: "room_1",
        title: "房间",
        ownerId: "u9",
        isPublic: true,
        category: "聊天",
        status: "active",
        banned: false,
        recordEnabled: true,
        streamKey: "k",
        createdAt: 1,
        announcement: "",
        roomType: "normal",
      },
    ]);
    roomStore.countViewersBatch.mockResolvedValueOnce(
      new Map([["room_1", { viewerCount: 3 }]]),
    );
    db.q.mockResolvedValueOnce([{ id: "u9", username: "alice", name: "爱丽丝" }]);

    const rows = await svc().listRooms();

    expect(rows[0]).toMatchObject({
      ownerId: "u9",
      ownerName: "爱丽丝",
      ownerUsername: "alice",
      roomType: "normal",
      viewerCount: 3,
    });
  });

  it("listAudit：管理员 ID 补 adminName / adminUsername", async () => {
    redisMock.client.lrange.mockResolvedValueOnce([
      JSON.stringify({ action: "config_update", adminId: "u_admin", ts: 1 }),
    ]);
    db.q.mockResolvedValueOnce([{ id: "u_admin", username: "root", name: "超管" }]);

    const rows = await svc().listAudit(10);

    expect(rows[0]).toMatchObject({
      adminId: "u_admin",
      adminName: "超管",
      adminUsername: "root",
    });
  });

  it("userNames：去重后一次查询，缺失用户回退空名字", async () => {
    db.q.mockResolvedValueOnce([{ id: "u1", username: "alice", name: "爱丽丝" }]);

    const rows = await svc().userNames(["u1", "u1", "u_missing"]);

    expect(rows).toEqual([
      { id: "u1", name: "爱丽丝", username: "alice" },
      { id: "u_missing", name: "", username: "" },
    ]);
    expect(db.q).toHaveBeenCalledTimes(1);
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
  const userRoleRows = new Map<string, string[]>();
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
    userRoleRows.clear();
    db.q1.mockImplementation(async (sql: string, params: unknown[] = []) => {
      const s = String(sql);
      if (s.includes("FROM invite_codes WHERE code")) return codes.get(String(params[0])) ?? null;
      if (s.includes("invite_code IS NULL")) return { n: "7" };
      if (s.includes("FROM users")) {
        return params[0] === "u_super" ? { role_id: "super_admin", is_super_admin: 1, disabled: 0 } : null;
      }
      return null;
    });
    db.q.mockImplementation(async (sql: string) => {
      const s = String(sql);
      if (s.includes("FROM user_roles WHERE user_id")) {
        return (userRoleRows.get("u_admin") ?? []).map((role_id) => ({ role_id }));
      }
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

  it("非超管账号只能创建一个邀请码：已有自己创建的码时拒绝再建", async () => {
    codes.set("PROMO2026", row("PROMO2026", { created_by: "u_admin" }));
    await expect(svc().createInviteCode({ code: "SECOND" }, "u_admin")).rejects.toMatchObject({
      code: ErrorCode.CONFLICT,
      message: "每个账号只能创建一个邀请码",
    });
    expect(db.exec).not.toHaveBeenCalled();
  });

  it("管理员角色也不受创建数量限制：已有自己创建的码时仍可再建", async () => {
    userRoleRows.set("u_admin", ["admin"]);
    codes.set("PROMO2026", row("PROMO2026", { created_by: "u_admin" }));
    const rec = await svc().createInviteCode({ code: "SECOND" }, "u_admin");
    expect(rec).toMatchObject({ code: "SECOND", createdBy: "u_admin" });
    const [sql] = db.exec.mock.calls[0] as [string, unknown[]];
    expect(sql).not.toContain("WHERE NOT EXISTS");
  });

  it("超管不受创建数量限制：已有自己创建的码时仍可再建", async () => {
    codes.set("PROMO2026", row("PROMO2026", { created_by: "u_super" }));
    const rec = await svc().createInviteCode({ code: "SECOND" }, "u_super");
    expect(rec).toMatchObject({ code: "SECOND", createdBy: "u_super" });
    const [sql] = db.exec.mock.calls[0] as [string, unknown[]];
    expect(sql).not.toContain("WHERE NOT EXISTS");
    expect(audit.writeAdminAuditLog).toHaveBeenCalledWith("invite_create", "u_super", {
      code: "SECOND",
      remark: "",
    });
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

describe("AdminService 支付通道设置", () => {
  /** 只用到 payment 的服务：别的东西传空的 */
  const withPayment = () =>
    new AdminService({ adminListOrders: vi.fn() } as never, null as never, {} as never, {} as never);

  beforeEach(() => {
    vi.clearAllMocks();
    redisMock.hashes.clear();
  });

  it("微信和收款码也有可配置项了（以前后台选「微信」会报未知支付网关、收款码没有开关）", async () => {
    const svc = withPayment();
    const wechat = await svc.getPaymentConfig("wechat");
    expect(wechat.provider).toBe("wechat");
    expect(Object.keys(wechat.config).sort()).toEqual(["apiV3Key", "appId", "enabled", "mchId", "privateKey", "serialNo"]);
    expect(await svc.getPaymentConfig("manual")).toEqual({ provider: "manual", config: { enabled: "" } });
    expect(Object.keys((await svc.getPaymentConfig("epay")).config).sort()).toEqual(["enabled", "gateway", "key", "pid"]);
    await expect(svc.getPaymentConfig("nope")).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND, message: "未知支付网关" });
    await expect(svc.updatePaymentConfig("nope", { enabled: "true" }, "admin_1")).rejects.toMatchObject({
      message: "未知支付网关",
    });
  });

  it("开关能保存；密钥回显是掩码，掩码原样提交 = 没改；空字符串 = 清除", async () => {
    const svc = withPayment();
    const API_KEY = "0123456789abcdef0123456789abcdef";
    await svc.updatePaymentConfig("wechat", { enabled: "false", apiV3Key: API_KEY, appId: "wx_app" }, "admin_1");

    let out = await svc.getPaymentConfig("wechat");
    expect(out.config.enabled).toBe("false");
    expect(out.config.appId).toBe("wx_app"); // 不是密钥的字段原样回显
    expect(out.config.apiV3Key).toBe("0123••••cdef");
    expect(JSON.stringify(out)).not.toContain(API_KEY);

    // 管理员只想改开关，把整张表单（带着掩码）原样提交：密钥不会被掩码覆盖
    await svc.updatePaymentConfig("wechat", { ...out.config, enabled: "true" }, "admin_1");
    out = await svc.getPaymentConfig("wechat");
    expect(out.config.enabled).toBe("true");
    expect(out.config.apiV3Key).toBe("0123••••cdef");
    expect(redisMock.hashes.get("payment:config:wechat")!.get("apiV3Key")).toBe(API_KEY);

    // 清空 = 清除（回退到环境变量）
    await svc.updatePaymentConfig("wechat", { apiV3Key: "" }, "admin_1");
    expect((await svc.getPaymentConfig("wechat")).config.apiV3Key).toBe("");
    expect(redisMock.hashes.get("payment:config:wechat")!.has("apiV3Key")).toBe(false);
  });

  it("审计只记改了哪些字段，不落密钥；白名单外的字段不保存", async () => {
    const svc = withPayment();
    await svc.updatePaymentConfig("epay", { key: "secret_key_value", enabled: "true", notAField: "x" }, "admin_1");

    const auditCall = audit.writeAdminAuditLog.mock.calls.at(-1);
    expect(auditCall).toEqual(["payment_config_update", "admin_1", { provider: "epay", changed: ["key", "enabled"] }]);
    expect(JSON.stringify(auditCall)).not.toContain("secret_key_value");
    const stored = redisMock.hashes.get("payment:config:epay")!;
    expect(stored.get("key")).toBe("secret_key_value");
    expect(stored.has("notAField")).toBe(false);
  });

  it("收款码通道只有开关（收款码图片在「收款与货币」卡片里传）；微信的 APIv3 密钥按密钥处理", async () => {
    const svc = withPayment();
    const manual = await svc.getPaymentConfig("manual");
    expect(Object.keys(manual.config)).toEqual(["enabled"]);
    await svc.updatePaymentConfig("manual", { enabled: "false", key: "whatever" }, "admin_1");
    expect([...redisMock.hashes.get("payment:config:manual")!.keys()]).toEqual(["enabled"]);

    await svc.updatePaymentConfig("wechat", { apiV3Key: "k".repeat(32) }, "admin_1");
    expect((await svc.getPaymentConfig("wechat")).config.apiV3Key).toBe("kkkk••••kkkk");
  });

  it("订单列表：可以按通道筛选；每行带网关交易号、支付时间和用户提交的截图", async () => {
    const wallet = {
      adminListOrders: vi.fn(async () => [
        {
          orderId: "o1",
          userId: "u1",
          amount: 10,
          coins: 1000,
          provider: "epay",
          status: "paid",
          remarkCode: "ABC234",
          payerNote: undefined,
          screenshotUrl: "/uploads/a.png",
          reviewedBy: "admin_1",
          reviewedAt: 1,
          tradeNo: "GW1",
          paidAt: 2,
          createdAt: 3,
        },
      ]),
    };
    const svc = new AdminService(wallet as never, null as never, {} as never, null as never);
    const rows = await svc.listOrders("paid", "epay");
    expect(wallet.adminListOrders).toHaveBeenCalledWith("paid", 200, "epay");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
        id: "o1",
        userId: "u1",
        amount: 10,
        coins: 1000,
        provider: "epay",
        status: "paid",
        remarkCode: "ABC234",
        payerNote: undefined,
        screenshotUrl: "/uploads/a.png",
        reviewedBy: "admin_1",
        reviewedAt: 1,
        tradeNo: "GW1",
        paidAt: 2,
        createdAt: 3,
      });
    expect(Object.keys(rows[0]!)).toEqual(
      expect.arrayContaining(["provider", "status", "remarkCode", "payerNote", "screenshotUrl", "tradeNo", "paidAt"]),
    );
    await svc.listOrders();
    expect(wallet.adminListOrders).toHaveBeenLastCalledWith(undefined, 200, undefined);
  });

  it("订单列表：带充值申请人的用户名 / 昵称，订单号是可读的时间戳_日期_ID", async () => {
    db.q.mockImplementationOnce(async () => [
      { id: "u9", username: "alice", name: "爱丽丝" },
    ]);
    const wallet = {
      adminListOrders: vi.fn(async () => [
        {
          orderId: "ord_x",
          userId: "u9",
          amount: 5,
          coins: 500,
          provider: "manual",
          status: "pending_review",
          createdAt: 1796643460958,
        },
      ]),
    };
    const svc = new AdminService(wallet as never, null as never, {} as never, null as never);
    const rows = await svc.listOrders();
    expect(rows[0]).toMatchObject({
      id: "ord_x",
      userId: "u9",
      userName: "爱丽丝",
      username: "alice",
    });
    // 短订单号：YYYYMMDD-HHMMSS-XXX（东八区，3 位校验码由订单 ID 稳定生成）
    expect(rows[0]!.displayNo).toMatch(/^\d{8}-\d{6}-\d{3}$/);
    expect(rows[0]!.displayNo).not.toContain("ord_x");
  });
});

describe("AdminService.addSensitiveWord：先校验再保存", () => {
  const svc = () => new AdminService({} as never, null as never, {} as never, {} as never);
  const words = () => redisMock.sets.get("admin:sensitive_words") ?? new Set<string>();

  beforeEach(() => {
    vi.clearAllMocks();
    redisMock.sets.clear();
    invalidateCache("sensitive_words");
  });

  it("关键字：去掉首尾空格后保存，记审计；发弹幕那边读到的是新词", async () => {
    expect(await svc().addSensitiveWord("  赌博 ", "admin_1")).toEqual({ ok: true });
    expect([...words()]).toEqual(["赌博"]);
    expect(audit.writeAdminAuditLog).toHaveBeenCalledWith("sensitive_word_add", "admin_1", { word: "赌博" });
  });

  it("正则：写得对、试跑不慢就存", async () => {
    expect(await svc().addSensitiveWord("/微信\\s*[0-9]{5,}/i", "admin_1")).toEqual({ ok: true });
    expect([...words()]).toEqual(["/微信\\s*[0-9]{5,}/i"]);
  }, 15_000);

  it("写法不对 / 量词套量词 / 会命中空内容 / 空词条 → 拒绝并说明原因，不保存、不记审计", async () => {
    const cases: Array<[string, string]> = [
      ["/(/", "正则写法不对"],
      ["/(a+)+$/", "量词套量词"],
      ["/x*/", "命中空内容"],
      ["/微信/x", "只支持 i / m / s / u"],
      ["   ", "敏感词不能为空"],
      ["字".repeat(121), "单条最长 120 个字符"],
    ];
    for (const [word, reason] of cases) {
      await expect(svc().addSensitiveWord(word, "admin_1"), word).rejects.toMatchObject({
        code: ErrorCode.INVALID_AMOUNT,
        message: expect.stringContaining(reason),
      });
    }
    expect(words().size).toBe(0);
    expect(audit.writeAdminAuditLog).not.toHaveBeenCalledWith("sensitive_word_add", expect.anything(), expect.anything());
  });

  it("最多 2000 条（每条弹幕都要过一遍全部词条）", async () => {
    redisMock.sets.set(
      "admin:sensitive_words",
      new Set(Array.from({ length: 2000 }, (_, i) => `词${i}`)),
    );
    await expect(svc().addSensitiveWord("新词", "admin_1")).rejects.toMatchObject({
      message: "敏感词最多 2000 条",
    });
    expect(words().size).toBe(2000);
  });
});

describe("AdminService 角色管理", () => {
  const roleRow = (id: string, over: Record<string, unknown> = {}) => ({
    id,
    name: id,
    description: "",
    permissions: "[]",
    grants_vip: 0,
    grants_broadcast: 0,
    grants_external_source: 0,
    is_system: 0,
    sort_order: 100,
    created_at: 1,
    ...over,
  });
  const userRow = (over: Record<string, unknown> = {}) => ({
    id: "u_1",
    username: "u1",
    name: "U1",
    email: null,
    password_hash: "h",
    avatar_url: null,
    oauth_id: null,
    oauth_name: null,
    banned: 0,
    muted: 0,
    disabled: 0,
    role_id: null,
    is_super_admin: 0,
    created_at: "1",
    ...over,
  });

  beforeEach(() => {
    vi.clearAllMocks();
    invalidateCache();
    db.q.mockResolvedValue([]);
    db.q1.mockResolvedValue(null);
    db.exec.mockResolvedValue({ affectedRows: 1 });
    txConn.execute.mockResolvedValue({ affectedRows: 1 });
  });

  it("新建自定义角色：名称/说明去空白、权限去重，记审计", async () => {
    db.q1.mockResolvedValueOnce({ n: "0" });
    const role = await svc().createRole(
      {
        name: " 客服 ",
        description: " 接待用户 ",
        permissions: ["users.read", "users.read", " rooms.* "],
        grantsVip: true,
      },
      "admin_1",
    );
    expect(role).toMatchObject({
      name: "客服",
      description: "接待用户",
      permissions: ["users.read", "rooms.*"],
      grantsVip: true,
      isSystem: false,
    });
    const [sql, params] = db.exec.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain("INSERT INTO roles");
    expect(params[1]).toBe("客服");
    expect(audit.writeAdminAuditLog).toHaveBeenCalledWith(
      "role_create",
      "admin_1",
      expect.objectContaining({ name: "客服" }),
    );
  });

  it("内置角色不能修改、不能删除", async () => {
    db.q1.mockResolvedValue(roleRow("admin", { name: "管理员", is_system: 1 }));
    await expect(svc().updateRole("admin", { name: "新名字" }, "admin_1")).rejects.toMatchObject({
      code: ErrorCode.FORBIDDEN,
    });
    await expect(svc().deleteRole("admin", "admin_1")).rejects.toMatchObject({
      code: ErrorCode.FORBIDDEN,
    });
  });

  it("删除还在使用的自定义角色：拒绝并说明使用人数", async () => {
    db.q1
      .mockResolvedValueOnce(roleRow("role_ops"))
      .mockResolvedValueOnce({ n: "2" });
    await expect(svc().deleteRole("role_ops", "admin_1")).rejects.toMatchObject({
      code: ErrorCode.CONFLICT,
      message: expect.stringContaining("2 个账号"),
    });
  });

  it("账号可以一次分配多个角色，覆盖保存并记审计", async () => {
    db.q1.mockImplementation(async (sql: string, params: unknown[] = []) => {
      const s = String(sql);
      if (s.includes("FROM users WHERE id")) return userRow();
      if (s.includes("FROM roles WHERE id")) return roleRow(String(params[0]), { is_system: 1 });
      return null;
    });
    const out = await svc().setUserRolesForUser("u_1", ["member", "broadcaster"], "admin_1");
    expect(out).toEqual({ ok: true, roleIds: ["member", "broadcaster"] });
    expect(txConn.execute).toHaveBeenCalledWith("DELETE FROM user_roles WHERE user_id = ?", ["u_1"]);
    expect(txConn.execute).toHaveBeenCalledWith(
      "INSERT INTO user_roles (user_id, role_id, granted_by, created_at) VALUES (?, ?, ?, ?)",
      ["u_1", "member", "admin_1", expect.any(Number)],
    );
    expect(audit.writeAdminAuditLog).toHaveBeenCalledWith("user_roles_set", "admin_1", {
      userId: "u_1",
      roleIds: ["member", "broadcaster"],
    });
  });

  it("不能取消最后一个启用中的超级管理员", async () => {
    db.q1.mockImplementation(async (sql: string) => {
      const s = String(sql);
      if (s.includes("role_id, is_super_admin, disabled")) {
        return { role_id: "super_admin", is_super_admin: 1, disabled: 0 };
      }
      if (s.includes("SELECT * FROM users WHERE id")) {
        return userRow({ role_id: "super_admin", is_super_admin: 1 });
      }
      if (s.includes("COUNT(*) AS n FROM users u")) return { n: "0" };
      return null;
    });
    await expect(svc().setUserRolesForUser("u_1", [], "admin_1")).rejects.toMatchObject({
      code: ErrorCode.CONFLICT,
      message: expect.stringContaining("超级管理员"),
    });
    expect(txConn.execute).not.toHaveBeenCalled();
  });

  it("非超管不能分配权限超过自己的角色", async () => {
    db.q.mockImplementation(async (sql: string, params: unknown[] = []) => {
      const s = String(sql);
      if (s.includes("FROM user_roles ur JOIN roles r") && params[0] === "u_actor") {
        return [{ permissions: JSON.stringify(["users.roles"]) }];
      }
      return [];
    });
    db.q1.mockImplementation(async (sql: string, params: unknown[] = []) => {
      const s = String(sql);
      if (s.includes("role_id, is_super_admin, disabled")) {
        return { role_id: null, is_super_admin: 0, disabled: 0 };
      }
      if (s.includes("SELECT * FROM users WHERE id")) return userRow();
      if (s.includes("FROM users WHERE id")) return userRow();
      if (s.includes("FROM roles WHERE id")) {
        return roleRow(String(params[0]), {
          name: "管理员",
          permissions: JSON.stringify(["rooms.*"]),
          is_system: 1,
        });
      }
      return null;
    });
    await expect(svc().setUserRolesForUser("u_1", ["admin"], "u_actor")).rejects.toMatchObject({
      code: ErrorCode.FORBIDDEN,
      message: expect.stringContaining("权限范围"),
    });
  });
});
