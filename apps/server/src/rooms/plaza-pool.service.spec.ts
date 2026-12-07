import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * 广场导入直播间池（PlazaPoolService）：
 * - 从「在播、没被判死链」的导入直播间里按人气挑前 50 个
 * - 排序：人气 → 最近恢复 → 创建时间
 * - 标签行只列这些直播间身上有的标签；没打标签的归「未分类」
 * - 多个请求同时到只重算一次；重算失败沿用上一份
 * 不连真实 MySQL / Redis。
 */
const db = vi.hoisted(() => {
  const state = {
    /** 候选房间（SQL 的 WHERE 条件由各用例自己用 active 标记表达） */
    rooms: [] as Array<{
      id: string;
      active: boolean;
      created_at: number;
      last_ok_at: number | null;
      viewers: number;
      playback_url?: string | null;
    }>,
    /** 房间 id → 标签 id 列表 */
    tagsOf: new Map<string, string[]>(),
    tagNames: new Map<string, string>(),
    /** 让下一次查询报错（测「失败沿用上一份」） */
    failNext: false,
    candidateQueries: 0,
  };
  const q = vi.fn(async (sql: string, params: unknown[] = []) => {
    if (state.failNext) {
      state.failNext = false;
      throw new Error("db down");
    }
    const s = String(sql).replace(/\s+/g, " ");
    if (s.includes("FROM rooms r")) {
      state.candidateQueries += 1;
      return state.rooms
        .filter((r) => r.active)
        .sort((a, b) => b.created_at - a.created_at)
        .slice(0, Number(params[0]))
        .map((r) => ({
          id: r.id,
          created_at: r.created_at,
          last_ok_at: r.last_ok_at,
          playback_url: r.playback_url ?? null,
        }));
    }
    if (s.includes("FROM content_tags ct JOIN tags t")) {
      const ids = params.map(String);
      const out: Array<{ contentId: string; id: string; name: string }> = [];
      for (const roomId of ids) {
        for (const tagId of state.tagsOf.get(roomId) ?? []) {
          out.push({ contentId: roomId, id: tagId, name: state.tagNames.get(tagId) ?? tagId });
        }
      }
      return out;
    }
    return [];
  });
  return { state, q };
});
vi.mock("../common/mysql", () => ({ q: db.q }));

const viewers = vi.hoisted(() => ({ map: new Map<string, { viewerCount: number; registeredCount: number; guestCount: number }>() }));
vi.mock("../common/room-store", () => ({
  countViewersBatch: vi.fn(async (ids: string[]) => {
    const out = new Map<string, { viewerCount: number; registeredCount: number; guestCount: number }>();
    for (const id of ids) {
      out.set(id, viewers.map.get(id) ?? { viewerCount: 0, registeredCount: 0, guestCount: 0 });
    }
    return out;
  }),
}));

import { PLAZA_IMPORTED_LIMIT, PlazaPoolService, UNTAGGED_TAG_ID } from "./plaza-pool.service";

function room(
  id: string,
  opts: {
    viewers?: number;
    okAt?: number;
    createdAt?: number;
    active?: boolean;
    tags?: string[];
    playbackUrl?: string;
  } = {},
) {
  db.state.rooms.push({
    id,
    active: opts.active ?? true,
    created_at: opts.createdAt ?? 1,
    last_ok_at: opts.okAt ?? null,
    viewers: opts.viewers ?? 0,
    playback_url: opts.playbackUrl,
  });
  if (opts.tags) db.state.tagsOf.set(id, opts.tags);
  if (opts.viewers !== undefined) {
    viewers.map.set(id, { viewerCount: opts.viewers, registeredCount: opts.viewers, guestCount: 0 });
  }
}

beforeEach(() => {
  db.state.rooms = [];
  db.state.tagsOf = new Map();
  db.state.tagNames = new Map();
  db.state.failNext = false;
  db.state.candidateQueries = 0;
  viewers.map = new Map();
});

describe("PlazaPoolService：广场导入直播间池", () => {
  it("按人气挑前 50 个；人气相同按最近恢复、再按创建时间", async () => {
    for (let i = 0; i < 60; i++) room(`r${i}`, { viewers: i % 7, okAt: i, createdAt: 1000 - i });
    const svc = new PlazaPoolService();
    await svc.refresh();
    const { ids, tags } = svc.snapshot();
    expect(ids).toHaveLength(PLAZA_IMPORTED_LIMIT);
    expect(ids).toHaveLength(50);
    // 第一个 = 人气最高的那些里最近恢复的：viewers 6 且 okAt 最大的是 r55
    expect(ids[0]).toBe("r55");
    // 被挤掉的 10 个全是人气最低（0 人气）的：r0、r7、r14…
    for (const gone of ["r0", "r7", "r14", "r56"]) expect(ids).not.toContain(gone);
    // 都没打标签 → 全在「未分类」里
    expect(tags).toEqual([{ id: UNTAGGED_TAG_ID, name: "未分类", count: 50 }]);
  });

  it("在播的不足 50 个：有多少放多少", async () => {
    room("a", { viewers: 3 });
    room("b", { viewers: 9 });
    // 不在播 / 被判死链的不在候选里（SQL 的 WHERE 已过滤）
    room("dead", { viewers: 99, active: false });
    const svc = new PlazaPoolService();
    await svc.refresh();
    expect(svc.snapshot().ids).toEqual(["b", "a"]);
  });

  it("标签行：按标签归组、房间多的在前、一样多按名字；每个标签下的房间按人气排", async () => {
    db.state.tagNames.set("t_game", "游戏").set("t_food", "美食").set("t_news", "新闻");
    room("g1", { viewers: 50, tags: ["t_game"] });
    room("g2", { viewers: 40, tags: ["t_game"] });
    room("f1", { viewers: 45, tags: ["t_food"] });
    room("n1", { viewers: 30, tags: ["t_news"] });
    room("n2", { viewers: 20, tags: ["t_news"] });
    room("x1", { viewers: 60 }); // 没打标签
    const svc = new PlazaPoolService();
    await svc.refresh();
    const pool = svc.snapshot();
    expect(pool.tags).toEqual([
      { id: "t_news", name: "新闻", count: 2 },
      { id: "t_game", name: "游戏", count: 2 },
      { id: "t_food", name: "美食", count: 1 },
      { id: UNTAGGED_TAG_ID, name: "未分类", count: 1 },
    ]);
    expect(pool.byTag.get("t_game")).toEqual(["g1", "g2"]);
    expect(pool.byTag.get(UNTAGGED_TAG_ID)).toEqual(["x1"]);
    // 没有没打标签的房间时不出「未分类」
    db.state.rooms = db.state.rooms.filter((r) => r.id !== "x1");
    await svc.refresh();
    expect(svc.snapshot().tags.some((t) => t.id === UNTAGGED_TAG_ID)).toBe(false);
  });

  it("一个不能播了（不在候选里）→ 下一轮由第 51 名补上", async () => {
    for (let i = 1; i <= 51; i++) room(`r${i}`, { viewers: i });
    const svc = new PlazaPoolService();
    await svc.refresh();
    expect(svc.snapshot().ids).toHaveLength(50);
    expect(svc.snapshot().ids).not.toContain("r1"); // 人气最低的第 51 名没上广场

    // 人气最高的 r51 不能播了（被健康检查判下线，不再在候选里）
    db.state.rooms.find((r) => r.id === "r51")!.active = false;
    await svc.refresh();
    const ids = svc.snapshot().ids;
    expect(ids).toHaveLength(50);
    expect(ids).not.toContain("r51");
    expect(ids).toContain("r1");
    expect(ids[0]).toBe("r50");
  });

  it("同一归一化播放地址的重复房间只占一个名额（优先人气高的），不被历史重复数据占满广场", async () => {
    room("dup_low", { viewers: 3, playbackUrl: "https://cdn.example.com/live/1.m3u8?sign=a" });
    room("dup_high", { viewers: 30, playbackUrl: "https://CDN.EXAMPLE.COM/live/1.m3u8/?sign=b" });
    room("other", { viewers: 10, playbackUrl: "https://cdn.example.com/live/2.m3u8" });
    const svc = new PlazaPoolService();
    await svc.refresh();
    const pool = svc.snapshot();
    expect(pool.ids).toEqual(["dup_high", "other"]);
    // 标签计数也按去重后的房间算
    expect(pool.tags).toEqual([{ id: UNTAGGED_TAG_ID, name: "未分类", count: 2 }]);
  });

  it("refreshIfNeeded：10 秒内只算一次，多个请求同时到共用同一次；失败沿用上一份", async () => {
    room("a", { viewers: 1 });
    const svc = new PlazaPoolService();
    await Promise.all([svc.refreshIfNeeded(), svc.refreshIfNeeded(), svc.refreshIfNeeded()]);
    expect(db.state.candidateQueries).toBe(1);
    expect(svc.snapshot().ids).toEqual(["a"]);
    // 一个周期内再请求：不重算
    await svc.refreshIfNeeded();
    expect(db.state.candidateQueries).toBe(1);

    // 池子过期（超过 10 秒）后重算，但这轮数据库出错：还是用上一份，不抛
    db.state.failNext = true;
    const stale = svc.snapshot();
    svc.snapshot().updatedAt = Date.now() - 60_000;
    await expect(svc.refreshIfNeeded()).resolves.toBeUndefined();
    expect(svc.snapshot()).toBe(stale);
    expect(svc.snapshot().ids).toEqual(["a"]);
  });
});
