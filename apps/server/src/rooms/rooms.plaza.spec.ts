import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * 直播广场的数据口径（用户拍板：没有「全部」，只有一行细分标签）：
 *   返回 = 申请了直播权限、自己开播的房间（在播，按人气）在前 + 当前标签下「广场池」里的导入直播间。
 *   tags / tag 来自 PlazaPoolService（这里用一个假的池子）。
 * mock ../common/mysql + stream/mix，不连真实依赖。
 */
const db = vi.hoisted(() => {
  const state = {
    rooms: [] as Array<Record<string, unknown>>,
    /** 房间 id → 在线人数 */
    viewerOf: new Map<string, number>(),
  };
  return { state };
});
vi.mock("../common/mysql", () => ({ q: vi.fn(), q1: vi.fn(), exec: vi.fn() }));
vi.mock("../stream/stream.service", () => ({ StreamService: class {} }));
vi.mock("../mix/mix.service", () => ({
  MixService: class {},
  mixPlaybackUrl: () => "",
  mixStreamKey: () => "",
}));

vi.mock("../common/room-store", async (orig) => {
  const actual = await orig<typeof import("../common/room-store")>();
  return {
    ...actual,
    listRooms: vi.fn(async (opts: {
      roomType?: string;
      status?: string;
      limit?: number;
      offset?: number;
      ids?: string[];
      excludeCheckFailed?: boolean;
    }) => {
      let rows = db.state.rooms;
      if (opts.roomType) rows = rows.filter((r) => r.room_type === opts.roomType);
      if (opts.status) rows = rows.filter((r) => r.status === opts.status);
      if (opts.excludeCheckFailed) rows = rows.filter((r) => !r.last_check_failed);
      if (opts.ids) rows = rows.filter((r) => opts.ids!.includes(String(r.id)));
      return rows
        .sort((a, b) => Number(b.created_at) - Number(a.created_at))
        .slice(opts.offset ?? 0, (opts.offset ?? 0) + (opts.limit ?? 200))
        .map((r) => ({
          id: String(r.id),
          title: String(r.title),
          ownerId: String(r.owner_id),
          isPublic: Boolean(r.is_public),
          category: r.category as string | undefined,
          status: r.status as "idle" | "active",
          announcement: r.announcement as string,
          playbackUrl: r.playback_url as string | null,
          banned: Boolean(r.banned),
          roomType: (r.room_type as "normal" | "redirect") ?? "normal",
          createdAt: Number(r.created_at),
          isPaid: Boolean(r.is_paid),
          pricePerMinCoins: Number(r.price_per_min_coins ?? 0),
          checkFailed: Boolean(r.last_check_failed),
        }));
    }),
    countViewersBatch: vi.fn(async (ids: string[]) => {
      const map = new Map<string, { viewerCount: number; registeredCount: number; guestCount: number }>();
      for (const id of ids) {
        const n = db.state.viewerOf.get(id) ?? 0;
        map.set(id, { viewerCount: n, registeredCount: n, guestCount: 0 });
      }
      return map;
    }),
    setRoomStatus: vi.fn(async () => undefined),
  };
});

import { dedupeByPlaybackAddress, RoomsService } from "./rooms.service";
import { restreamPath } from "./on-demand-pull.service";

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

/** 假的广场池：ids 已按人气排好；byTag 是标签 → 房间 id 列表 */
function fakePool(pool: { ids: string[]; byTag: [string, string[]][] }) {
  const snapshot = {
    ids: pool.ids,
    byTag: new Map(pool.byTag),
    tags: pool.byTag.map(([id, ids]) => ({ id, name: id.replace(/^t_/, ""), count: ids.length })),
    updatedAt: Date.now(),
  };
  const svc = {
    snapshot: () => snapshot,
    refreshIfNeeded: async () => undefined,
  };
  return svc;
}

describe("RoomsService.plaza：自己的在前 + 广场池里的导入直播间", () => {
  let svc: RoomsService;

  beforeEach(() => {
    vi.clearAllMocks();
    db.state.rooms = [];
    db.state.viewerOf = new Map();
    svc = new RoomsService({} as never, { hasActiveMix: () => false } as never, {} as never, fakePool({ ids: [], byTag: [] }) as never);
  });

  it("默认：自己开播的（按人气）排最前，导入的跟在后面（按池里的顺序）；tags / tag 来自池子；不分页", async () => {
    db.state.rooms = [
      roomRow("n_low", { status: "active", created_at: 300 }),
      roomRow("n_top", { status: "active", created_at: 200 }),
      roomRow("n_idle", { status: "idle", created_at: 400 }),
      roomRow("imp1", { room_type: "redirect", status: "active", playback_url: "http://src/1.m3u8", created_at: 100 }),
      roomRow("imp2", { room_type: "redirect", status: "active", playback_url: "http://src/2.flv", created_at: 99 }),
      roomRow("imp_idle", { room_type: "redirect", status: "idle", playback_url: "http://src/3.m3u8", created_at: 98 }),
    ];
    db.state.viewerOf.set("n_low", 2).set("n_top", 88).set("imp1", 5).set("imp2", 50);
    const pool = fakePool({ ids: ["imp2", "imp1"], byTag: [["t_game", ["imp2", "imp1"]]] });
    svc = new RoomsService({} as never, { hasActiveMix: () => false } as never, {} as never, pool as never);

    const out = await svc.plaza({ page: 3, pageSize: 5 });
    expect(out.rooms.map((r) => r.id)).toEqual(["n_top", "n_low", "imp2", "imp1"]);
    expect(out.hasMore).toBe(false);
    expect(out.tags).toEqual([{ id: "t_game", name: "game", count: 2 }]);
    expect(out.tag).toBe("t_game"); // 没传 tag：服务端选第一个
  });

  it("导入频道的播放地址是服务器转推出来的地址，不暴露源站地址；卡片里没有 banned / checkFailed", async () => {
    db.state.rooms = [roomRow("imp1", { room_type: "redirect", status: "active", playback_url: "http://src/1.m3u8?sign=secret" })];
    const pool = fakePool({ ids: ["imp1"], byTag: [["t_a", ["imp1"]]] });
    svc = new RoomsService({} as never, { hasActiveMix: () => false } as never, {} as never, pool as never);
    const out = await svc.plaza({});
    expect(out.rooms[0]!.playbackUrl).toBe(restreamPath("imp1"));
    expect(out.rooms[0]!.playbackUrl).not.toContain("src");
    expect(out.rooms[0]).not.toHaveProperty("banned");
    expect(out.rooms[0]).not.toHaveProperty("checkFailed");
  });

  it("历史重复数据兜底：同一归一化播放地址只展示一个（优先人气高的）", async () => {
    db.state.rooms = [
      roomRow("dup_popular", {
        room_type: "redirect",
        status: "active",
        playback_url: "https://cdn.example.com/live/1.m3u8?sign=new",
        created_at: 1,
      }),
      roomRow("dup_old", {
        room_type: "redirect",
        status: "active",
        playback_url: "https://CDN.EXAMPLE.COM/live/1.m3u8/?sign=old",
        created_at: 2,
      }),
      roomRow("other", {
        room_type: "redirect",
        status: "active",
        playback_url: "https://cdn.example.com/live/2.m3u8",
        created_at: 3,
      }),
    ];
    db.state.viewerOf.set("dup_popular", 30).set("dup_old", 1).set("other", 5);
    const pool = fakePool({
      ids: ["dup_old", "dup_popular", "other"], // 池子里历史上两条都在
      byTag: [["t_game", ["dup_old", "dup_popular", "other"]]],
    });
    svc = new RoomsService({} as never, { hasActiveMix: () => false } as never, {} as never, pool as never);
    const out = await svc.plaza({ tag: "t_game" });
    // 同一路流只留人气高的 dup_popular；另一路流 normal 展示
    expect(out.rooms.map((r) => r.id)).toEqual(["dup_popular", "other"]);
    // 对外仍给服务器转推地址（不泄露源站签名）
    expect(out.rooms[0]!.playbackUrl).toBe(restreamPath("dup_popular"));
  });

  it("tag= 指定标签：只回这个标签下的导入直播间；池子里没有的标签 → 导入的为空（不回退到别的标签）", async () => {
    db.state.rooms = ["imp1", "imp2", "imp3"].map((id, i) =>
      roomRow(id, { room_type: "redirect", status: "active", playback_url: `http://src/${i}.m3u8`, created_at: 10 - i }),
    );
    const pool = fakePool({
      ids: ["imp1", "imp2", "imp3"],
      byTag: [
        ["t_game", ["imp1", "imp3"]],
        ["t_food", ["imp2"]],
      ],
    });
    svc = new RoomsService({} as never, { hasActiveMix: () => false } as never, {} as never, pool as never);

    const game = await svc.plaza({ tag: "t_game" });
    expect(game.rooms.map((r) => r.id)).toEqual(["imp1", "imp3"]);
    expect(game.tag).toBe("t_game");

    // 池子里没有这个标签：不查导入房间（不会回退成全量导入直播间）
    const { listRooms } = await import("../common/room-store");
    const callsBefore = vi.mocked(listRooms).mock.calls.length;
    const none = await svc.plaza({ tag: "t_nope" });
    expect(none.rooms).toEqual([]);
    const redirectCalls = vi.mocked(listRooms).mock.calls.slice(callsBefore).filter((c) => c[0]?.roomType === "redirect");
    expect(redirectCalls).toEqual([]);
    // 指定有效标签时：把这个标签下的房间 id 下推给 listRooms，并排除死链
    const callsBefore2 = vi.mocked(listRooms).mock.calls.length;
    await svc.plaza({ tag: "t_game" });
    const pushed = vi.mocked(listRooms).mock.calls.slice(callsBefore2).find((c) => c[0]?.roomType === "redirect")?.[0];
    expect(pushed).toMatchObject({ ids: ["imp1", "imp3"], excludeCheckFailed: true, status: "active" });
  });

  it("旧版客户端的 tab：entertainment 只看自己的；wonderful 只看导入的；hot 自己的按人气取前 50", async () => {
    db.state.rooms = [
      ...Array.from({ length: 55 }, (_, i) => roomRow(`n${i}`, { status: "active", created_at: 1000 - i })),
      roomRow("imp1", { room_type: "redirect", status: "active", playback_url: "http://src/1.m3u8" }),
    ];
    for (let i = 0; i < 55; i++) db.state.viewerOf.set(`n${i}`, i);
    const pool = fakePool({ ids: ["imp1"], byTag: [["t_x", ["imp1"]]] });
    svc = new RoomsService({} as never, { hasActiveMix: () => false } as never, {} as never, pool as never);

    const ent = await svc.plaza({ tab: "entertainment" });
    expect(ent.rooms.every((r) => r.roomType !== "redirect")).toBe(true);
    expect(ent.rooms).toHaveLength(55);

    const wonder = await svc.plaza({ tab: "wonderful", tag: "t_x" });
    expect(wonder.rooms.map((r) => r.id)).toEqual(["imp1"]);

    const hot = await svc.plaza({ tab: "hot" });
    expect(hot.rooms).toHaveLength(50);
    expect(hot.rooms[0]!.id).toBe("n54");
    expect(hot.rooms[49]!.id).toBe("n5");
  });

  it("被判死链的导入频道不上广场（excludeCheckFailed + 只认池里的房间）", async () => {
    db.state.rooms = [
      roomRow("imp_dead", { room_type: "redirect", status: "active", playback_url: "http://src/d.m3u8", last_check_failed: 1 }),
      roomRow("imp_live", { room_type: "redirect", status: "active", playback_url: "http://src/l.m3u8" }),
    ];
    // 死链的那个即使还留在池子里（池子 10 秒才重算一次），查询时也被 excludeCheckFailed 挡掉
    const pool = fakePool({ ids: ["imp_dead", "imp_live"], byTag: [["t_x", ["imp_dead", "imp_live"]]] });
    svc = new RoomsService({} as never, { hasActiveMix: () => false } as never, {} as never, pool as never);
    const out = await svc.plaza({});
    expect(out.rooms.map((r) => r.id)).toEqual(["imp_live"]);
  });
});

describe("dedupeByPlaybackAddress：输出按归一化播放地址去重", () => {
  it("同一路流只留分数最高的一个，保持原顺序；空地址互不影响", () => {
    const items = [
      { id: "a", url: "https://cdn.example.com/live/1.m3u8?sign=a", score: 1 },
      { id: "b", url: "https://CDN.EXAMPLE.COM/live/1.m3u8/?sign=b", score: 9 },
      { id: "c", url: "https://cdn.example.com/live/2.m3u8", score: 2 },
      { id: "d", url: "", score: 100 },
      { id: "e", url: null, score: 100 },
    ];
    const out = dedupeByPlaybackAddress(items, (x) => x.url, (x) => x.score);
    expect(out.map((x) => x.id)).toEqual(["b", "c", "d", "e"]);
  });
});
