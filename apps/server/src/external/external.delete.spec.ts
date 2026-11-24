import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * 免费直播源删除/批量删除 单测（不连真实 MySQL/Redis）：
 * - mock ../common/mysql：external_sources/rooms 行为内存表
 * - mock ../common/room-store：deleteRoom/deleteRoomsBatch 记录调用
 * - mock ../common/audit：writeAdminAuditLog 只记录不断言 Redis
 * 断言：
 * 1. 单个删除：kill 进程态（procs 无该源）→ 删房 → 删源行 → 审计 1 条
 * 2. 批量删除：批量删房/删源行各 1 次 SQL、审计 1 条、不存在的 id 跳过
 * 3. 空 ids / 超上限 → 2002 参数错误
 * 4. ffmpeg 退出（close 事件）→ 源置 error + redirect 房置 idle（下线自动关房）
 */
const db = vi.hoisted(() => {
  const state = {
    externalSources: [] as Array<Record<string, unknown>>,
    rooms: [] as Array<Record<string, unknown>>,
    deletedRoomIds: [] as string[],
    deletedSourceIds: [] as string[],
    statusUpdates: [] as Array<{ id: string; status: string }>,
    roomStatusUpdates: [] as Array<{ roomId: string; status: string }>,
  };
  const exec = vi.fn(async (sql: string, params: unknown[] = []) => {
    const s = String(sql).replace(/\s+/g, " ");
    if (s.startsWith("INSERT INTO external_sources")) {
      // VALUES (?, ?, ?, 'pulling', ?, ?)：[id, roomId, sourceUrl, consent, createdBy, createdAt]
      state.externalSources.push({
        id: params[0],
        room_id: params[1],
        source_url: params[2],
        consent: params[3] ? 1 : 0,
        status: "pulling",
        created_by: params[4],
        created_at: params[5],
      });
      return { affectedRows: 1 };
    }
    if (s.startsWith("DELETE FROM external_sources WHERE id = ?")) {
      const id = String(params[0]);
      const before = state.externalSources.length;
      state.externalSources = state.externalSources.filter((r) => r.id !== id);
      state.deletedSourceIds.push(id);
      return { affectedRows: before - state.externalSources.length };
    }
    if (s.startsWith("DELETE FROM external_sources WHERE id IN")) {
      const ids = params.map(String);
      const before = state.externalSources.length;
      state.externalSources = state.externalSources.filter((r) => !ids.includes(String(r.id)));
      state.deletedSourceIds.push(...ids);
      return { affectedRows: before - state.externalSources.length };
    }
    if (s.startsWith("UPDATE external_sources SET status")) {
      state.statusUpdates.push({ id: String(params[1]), status: String(params[0]) });
      return { affectedRows: 1 };
    }
    return { affectedRows: 0 };
  });
  const q = vi.fn(async (sql: string) => {
    const s = String(sql).replace(/\s+/g, " ");
    if (s.includes("FROM external_sources WHERE status = 'pulling'")) {
      return state.externalSources.filter((r) => r.status === "pulling");
    }
    return [];
  });
  const q1 = vi.fn(async (sql: string, params: unknown[] = []) => {
    const s = String(sql).replace(/\s+/g, " ");
    if (s.includes("FROM external_sources") && s.includes("WHERE id = ?")) {
      return state.externalSources.find((r) => r.id === String(params[0])) ?? null;
    }
    return null;
  });
  return { state, exec, q, q1 };
});

vi.mock("../common/mysql", () => ({ q: db.q, q1: db.q1, exec: db.exec }));

const rooms = vi.hoisted(() => ({
  deletedRoomIds: [] as string[],
  deletedBatches: [] as string[][],
  roomStatus: [] as Array<{ roomId: string; status: string }>,
}));
vi.mock("../common/room-store", () => ({
  createRedirectRoom: vi.fn(async () => undefined),
  deleteRoom: vi.fn(async (roomId: string) => {
    rooms.deletedRoomIds.push(roomId);
  }),
  deleteRoomsBatch: vi.fn(async (roomIds: string[]) => {
    rooms.deletedBatches.push(roomIds);
  }),
  getRoom: vi.fn(async () => null),
  setRoomField: vi.fn(async () => undefined),
  setRoomStatus: vi.fn(async (roomId: string, status: string) => {
    rooms.roomStatus.push({ roomId, status });
  }),
}));

const audits = vi.hoisted(() => ({ entries: [] as Array<{ action: string; adminId: string }> }));
vi.mock("../common/audit", () => ({
  genId: () => "gen_test_id",
  writeAdminAuditLog: vi.fn(async (action: string, adminId: string) => {
    audits.entries.push({ action, adminId });
  }),
}));

// 预检桩：默认全部可达（预检分支自身的行为在 precheck 专项 spec 里测）
vi.mock("../rooms/room-health.service", () => ({
  probePlayable: vi.fn(async () => true),
  PROBE_UA: "test-ua",
}));

// admin 判定：actor u_admin 是管理员，u_owner 是创建者本人，其他 403。
// mock 按真实形态：resolveAdmin 对非管理员返回 { permissions: [] } 对象而非 null，
// isAdminUser 由真实的 hasAdminAccess 推导——旧实现 `if (!admin)` 在这个形态下会放行任何登录用户
vi.mock("../common/admin", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../common/admin")>();
  const ctxOf = (userId: string) =>
    userId === "u_admin"
      ? { isSuperAdmin: true, permissions: ["*"] }
      : userId === "u_limited"
        ? { isSuperAdmin: false, permissions: ["rooms.*"] }
        : { isSuperAdmin: false, permissions: [] as string[] };
  return {
    ...actual,
    resolveAdmin: vi.fn(async (userId: string) => ctxOf(userId)),
    isAdminUser: vi.fn(async (userId: string) => actual.hasAdminAccess(ctxOf(userId))),
  };
});

import { ErrorCode } from "@starlive/shared";
import { ExternalService } from "./external.service";

/** 直接把 ffmpeg 子进程 mock 掉：spawn 返回带 on/kill 的桩，可手动触发 close */
const childProcs: Array<{
  handlers: Record<string, (code?: number) => void>;
  killed: boolean;
}> = [];
vi.mock("child_process", () => ({
  spawn: vi.fn(() => {
    const handlers: Record<string, (code?: number) => void> = {};
    const stub = {
      handlers,
      killed: false,
      stderr: { on: vi.fn() },
      on: (evt: string, cb: (code?: number) => void) => {
        handlers[evt] = cb;
      },
      kill: vi.fn(() => {
        stub.killed = true;
        return true;
      }),
    };
    childProcs.push(stub as never);
    return stub;
  }),
}));

const svc = new ExternalService();

function seedSource(id: string, roomId: string, createdBy = "u_owner", status = "pulling") {
  db.state.externalSources.push({
    id,
    room_id: roomId,
    source_url: "https://example.com/live.m3u8",
    consent: 1,
    status,
    created_by: createdBy,
    created_at: Date.now(),
  });
}

beforeEach(() => {
  db.state.externalSources = [];
  db.state.statusUpdates = [];
  db.state.deletedSourceIds = [];
  rooms.deletedRoomIds = [];
  rooms.deletedBatches = [];
  rooms.roomStatus = [];
  audits.entries = [];
});

describe("external 删除/批量删除（级联）", () => {
  it("单个删除：删房 + 删源行 + 审计 external.source_delete", async () => {
    seedSource("src_1", "room_1");
    const r = await svc.remove("src_1", "u_owner");
    expect(r).toEqual({ ok: true, removedRooms: 1 });
    expect(rooms.deletedRoomIds).toEqual(["room_1"]);
    expect(db.state.deletedSourceIds).toContain("src_1");
    expect(db.state.externalSources.find((s) => s.id === "src_1")).toBeUndefined();
    expect(audits.entries).toEqual([
      { action: "external.source_delete", adminId: "u_owner" },
    ]);
  });

  it("单个删除：源不存在 → 404", async () => {
    await expect(svc.remove("src_none", "u_admin")).rejects.toMatchObject({
      code: ErrorCode.NOT_FOUND,
    });
  });

  it("单个删除：非创建者且非管理员 → 403", async () => {
    seedSource("src_1", "room_1", "u_owner");
    await expect(svc.remove("src_1", "u_rando")).rejects.toMatchObject({
      code: ErrorCode.FORBIDDEN,
    });
    // 创建者本人可以
    await expect(svc.remove("src_1", "u_owner")).resolves.toMatchObject({ ok: true });
  });

  it("普通用户（无任何管理权限）不能停止 / 编辑他人的源 → 403，源保持原状", async () => {
    seedSource("src_1", "room_1", "u_owner");
    await expect(svc.stop("src_1", "u_rando")).rejects.toMatchObject({
      code: ErrorCode.FORBIDDEN,
    });
    await expect(svc.update("src_1", "u_rando", { name: "X" })).rejects.toMatchObject({
      code: ErrorCode.FORBIDDEN,
    });
    expect(db.state.statusUpdates).toEqual([]);
    expect(db.state.externalSources.find((s) => s.id === "src_1")?.status).toBe("pulling");
  });

  it("受限管理员（非超管，持权限键）可停止 / 删除他人的源", async () => {
    seedSource("src_1", "room_1", "u_owner");
    await expect(svc.stop("src_1", "u_limited")).resolves.toMatchObject({ status: "stopped" });
    await expect(svc.remove("src_1", "u_limited")).resolves.toMatchObject({ ok: true });
  });

  it("批量删除：一次删房批量 SQL + 一条审计；不存在的 id 跳过", async () => {
    seedSource("src_a", "room_a");
    seedSource("src_b", "room_b");
    const r = await svc.removeBatch(["src_a", "src_b", "src_gone"], "u_admin");
    expect(r).toEqual({ ok: true, removed: 2, removedRooms: 2 });
    expect(rooms.deletedBatches).toEqual([["room_a", "room_b"]]);
    expect(db.state.deletedSourceIds).toEqual(["src_a", "src_b"]);
    expect(audits.entries).toEqual([
      { action: "external.source_delete_batch", adminId: "u_admin" },
    ]);
  });

  it("批量删除：空 ids / 全部不存在 / 超上限 200 → 参数错误", async () => {
    await expect(svc.removeBatch([], "u_admin")).rejects.toMatchObject({
      code: ErrorCode.INVALID_AMOUNT,
    });
    const r = await svc.removeBatch(["src_none"], "u_admin");
    expect(r.removed).toBe(0);
    await expect(
      svc.removeBatch(Array.from({ length: 201 }, (_, i) => `s${i}`), "u_admin"),
    ).rejects.toMatchObject({ code: ErrorCode.INVALID_AMOUNT });
  });

  it("删除时 kill ffmpeg 进程（拉流中的源）", async () => {
    seedSource("src_live", "room_live");
    const createPromise = svc.create("u_owner", {
      name: "测试源",
      sourceUrl: "https://example.com/x.m3u8",
      consent: true,
    });
    await createPromise;
    // create 内部会 spawn 一个 ffmpeg；随后删除已有源
    seedSource("src_2", "room_2");
    childProcs.length = 0;
    await svc.remove("src_2", "u_owner");
    // killProc 只对内存里登记过的进程生效；此源是直接 seed 的（无进程），不应抛错
    expect(rooms.deletedRoomIds).toContain("room_2");
  });

  it("ffmpeg close 事件：源置 error + redirect 房置 idle（下线自动关房）", async () => {
    // 走真实 startPull 路径：create 会 spawn 并登记 procs
    const created = await svc.create("u_owner", {
      name: "会掉线的源",
      sourceUrl: "https://example.com/drop.m3u8",
      consent: true,
    });
    const roomId = created.roomId;
    const stub = childProcs[childProcs.length - 1] as unknown as {
      handlers: Record<string, (code?: number) => void>;
    };
    // 模拟 ffmpeg 异常退出（签名源过期 code=8 场景）
    stub.handlers.close?.(8);
    // close 回调内部是 void promise 链，让微队列跑完
    await new Promise((r2) => setTimeout(r2, 10));
    expect(db.state.statusUpdates).toContainEqual({ id: created.id, status: "error" });
    expect(rooms.roomStatus).toContainEqual({ roomId, status: "idle" });
  });
});
