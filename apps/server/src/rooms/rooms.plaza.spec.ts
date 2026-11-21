import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * 广场四标签聚合（用户拍板）：RoomsService.plaza 的数据口径。
 *   entertainment = room_type=normal 且 status=active
 *   hot          = 全部直播房按观看数 top50 降序
 *   wonderful    = room_type=redirect，DB 分页（每页 50，+1 探测 hasMore）
 *   all          = normal active 排最前，redirect 随后
 * mock ../common/mysql（SQL 文本分流）+ stream/mix，不连真实依赖。
 */
const db = vi.hoisted(() => {
  const norm = (sql: string) => sql.replace(/\s+/g, " ");

  const state = {
    rooms: [] as Array<Record<string, unknown>>,
  };

  const q = vi.fn(async (sql: string, params: unknown[] = []) => {
    const s = norm(String(sql));
    if (s.includes("FROM rooms")) {
      const roomType = String(params[0]);
      const status = String(params[1]);
      const limit = Number(params[params.length - 1]);
      const offset = s.includes("OFFSET") ? Number(params[params.length]) : 0;
      let rows = state.rooms;
      if (roomType !== "undefined") rows = rows.filter((r) => r.room_type === roomType);
      if (status !== "undefined") rows = rows.filter((r) => r.status === status);
      return rows
        .sort((a, b) => Number(b.created_at) - Number(a.created_at))
        .slice(offset, offset + limit);
    }
    return [];
  });
  const q1 = vi.fn(async () => null as unknown);
  const exec = vi.fn(async () => ({ affectedRows: 1 }));

  return { state, q, q1, exec };
});

vi.mock("../common/mysql", () => ({ q: db.q, q1: db.q1, exec: db.exec }));
vi.mock("../stream/stream.service", () => ({ StreamService: class {} }));
vi.mock("../mix/mix.service", () => ({
  MixService: class {},
  mixPlaybackUrl: () => "",
  mixStreamKey: () => "",
}));
vi.mock("../common/room-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../common/room-store")>();
  const toRow = (r: Record<string, unknown>) => ({
    id: r.id,
    title: r.title,
    ownerId: r.owner_id,
    isPublic: Boolean(r.is_public),
    category: r.category,
    status: r.status,
    announcement: r.announcement,
    playbackUrl: r.playback_url,
    banned: Boolean(r.banned),
    roomType: r.room_type ?? "normal",
    createdAt: Number(r.created_at),
    streamId: r.stream_id,
    provider: r.provider,
    playbackId: r.playback_id,
  });
  return {
    ...actual,
    listRooms: vi.fn(async (opts: { roomType?: string; status?: string; limit?: number; offset?: number }) => {
      let rows = db.state.rooms;
      if (opts.roomType) rows = rows.filter((r) => r.room_type === opts.roomType);
      if (opts.status) rows = rows.filter((r) => r.status === opts.status);
      const limit = opts.limit ?? 200;
      const offset = opts.offset ?? 0;
      return rows
        .sort((a, b) => Number(b.created_at) - Number(a.created_at))
        .slice(offset, offset + limit)
        .map(toRow);
    }),
    countViewersBatch: vi.fn(async () => new Map()),
    setRoomStatus: vi.fn(async () => undefined),
  };
});

import { RoomsService } from "./rooms.service";
import type { StreamService } from "../stream/stream.service";

function roomRow(id: string, over: Record<string, unknown> = {}) {
  return {
    id,
    title: id,
    owner_id: "admin1",
    is_public: 1,
    category: "娱乐直播",
    status: "idle",
    announcement: "",
    playback_url: "",
    banned: 0,
    created_at: 1,
    stream_id: null,
    provider: "selfhosted",
    room_type: "normal",
    ...over,
  };
}

describe("RoomsService.plaza 广场四标签聚合", () => {
  let svc: RoomsService;

  beforeEach(() => {
    vi.clearAllMocks();
    db.state.rooms = [];
    svc = new RoomsService({} as StreamService, {
      hasActiveMix: () => false,
    } as never);
  });

  it("entertainment：仅 normal active 房", async () => {
    db.state.rooms = [
      roomRow("n_active", { status: "active" }),
      roomRow("n_idle", { status: "idle" }),
      roomRow("r_red", { room_type: "redirect", status: "active" }),
    ];
    const out = await svc.plaza({ tab: "entertainment" });
    expect(out.rooms.map((r) => r.id)).toEqual(["n_active"]);
    expect(out.hasMore).toBe(false);
  });

  it("hot：按 viewerCount 降序 top50，只保留直播中", async () => {
    db.state.rooms = Array.from({ length: 60 }, (_, i) =>
      roomRow(`r${i}`, { status: "active", created_at: 100 - i }),
    );
    // 注入 viewerCount（enrich 的 countsMap 为空 → 0，这里改为直接给 enrich 返回计数）
    const { countViewersBatch } = await import("../common/room-store");
    const map = new Map<string, { viewerCount: number; registeredCount: number; guestCount: number }>();
    for (let i = 0; i < 60; i++) {
      map.set(`r${i}`, { viewerCount: i, registeredCount: i, guestCount: 0 });
    }
    (countViewersBatch as unknown as ReturnType<typeof vi.fn>).mockResolvedValue(map);
    const out = await svc.plaza({ tab: "hot" });
    expect(out.rooms).toHaveLength(50);
    // 降序校验：viewerCount 从大到小
    for (let i = 1; i < out.rooms.length; i++) {
      expect(out.rooms[i - 1].viewerCount).toBeGreaterThanOrEqual(out.rooms[i].viewerCount);
    }
    // 最大观看数房排第一
    expect(out.rooms[0].id).toBe("r59");
  });

  it("wonderful：仅 redirect 房，分页每页 50 且 hasMore 正确", async () => {
    db.state.rooms = Array.from({ length: 120 }, (_, i) =>
      roomRow(`red${i}`, { room_type: "redirect", status: "active", created_at: 100 - i }),
    );
    const p1 = await svc.plaza({ tab: "wonderful", page: 1, pageSize: 50 });
    expect(p1.rooms).toHaveLength(50);
    expect(p1.hasMore).toBe(true);
    const p3 = await svc.plaza({ tab: "wonderful", page: 3, pageSize: 50 });
    expect(p3.rooms).toHaveLength(20);
    expect(p3.hasMore).toBe(false);
  });

  it("all：normal active 排最前，redirect 殿后（idle 未开播房自动下架）", async () => {
    db.state.rooms = [
      roomRow("r_red", { room_type: "redirect", status: "active", created_at: 100 }),
      roomRow("n_active", { status: "active", created_at: 50 }),
      roomRow("n_idle", { status: "idle", created_at: 10 }),
    ];
    const out = await svc.plaza({ tab: "all" });
    expect(out.rooms.map((r) => r.id)).toEqual(["n_active", "r_red"]);
  });

  it("all/wonderful：离线（idle）redirect 房不上广场——拉流失败的源不再展示给观众", async () => {
    db.state.rooms = [
      roomRow("r_idle", { room_type: "redirect", status: "idle", created_at: 100 }),
      roomRow("r_live", { room_type: "redirect", status: "active", created_at: 90 }),
    ];
    const all = await svc.plaza({ tab: "all" });
    expect(all.rooms.map((r) => r.id)).toEqual(["r_live"]);
    const wonderful = await svc.plaza({ tab: "wonderful" });
    expect(wonderful.rooms.map((r) => r.id)).toEqual(["r_live"]);
  });

  it("默认 tab 缺省为 all", async () => {
    db.state.rooms = [roomRow("n_active", { status: "active" })];
    const out = await svc.plaza({});
    expect(out.rooms.map((r) => r.id)).toEqual(["n_active"]);
  });
});
