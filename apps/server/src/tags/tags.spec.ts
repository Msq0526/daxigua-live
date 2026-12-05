import { beforeEach, describe, expect, it, vi } from "vitest";
import { ErrorCode } from "@starlive/shared";

/**
 * 标签 CRUD + 标签过滤 单测（不连真实 MySQL/Redis）：
 * - tags 表内存化；admin tags controller create/rename/delete/list
 * - 内置标签不可删改；重名 409；删除级联清 content_tags
 * - vod list ?tag= 过滤；plaza wonderful ?tag= 过滤（ids 下推 SQL）
 */
const db = vi.hoisted(() => {
  const state = {
    tags: [
      { id: "tag_movie", name: "电影", created_at: 0 },
      { id: "tag_tv", name: "电视剧", created_at: 0 },
    ] as Array<{ id: string; name: string; created_at: number }>,
    contentTags: [] as Array<{ content_type: string; content_id: string; tag_id: string }>,
    vodSources: [
      { id: "vod_1", name: "片1", url: "https://a/1.mp4", cover: null, category: "电影", sort: 1, play_count: 0, created_at: 1 },
      { id: "vod_2", name: "片2", url: "https://a/2.mp4", cover: null, category: "电视剧", sort: 2, play_count: 0, created_at: 2 },
    ] as Array<Record<string, unknown>>,
    lastListRoomsIds: null as string[] | null,
  };
  const exec = vi.fn(async (sql: string, params: unknown[] = []) => {
    const s = String(sql).replace(/\s+/g, " ");
    if (s.startsWith("INSERT INTO tags")) {
      state.tags.push({ id: String(params[0]), name: String(params[1]), created_at: Number(params[2]) });
      return { affectedRows: 1 };
    }
    if (s.startsWith("UPDATE tags SET name")) {
      const t = state.tags.find((x) => x.id === String(params[1]));
      if (t) t.name = String(params[0]);
      return { affectedRows: t ? 1 : 0 };
    }
    if (s.startsWith("DELETE FROM tags WHERE id")) {
      const before = state.tags.length;
      state.tags = state.tags.filter((x) => x.id !== String(params[0]));
      return { affectedRows: before - state.tags.length };
    }
    if (s.startsWith("DELETE FROM content_tags WHERE tag_id")) {
      const before = state.contentTags.length;
      state.contentTags = state.contentTags.filter((x) => x.tag_id !== String(params[0]));
      return { affectedRows: before - state.contentTags.length };
    }
    if (s.startsWith("DELETE FROM content_tags WHERE content_type")) {
      state.contentTags = state.contentTags.filter(
        (x) => !(x.content_type === String(params[0]) && x.content_id === String(params[1])),
      );
      return { affectedRows: 1 };
    }
    if (s.startsWith("INSERT IGNORE INTO content_tags")) {
      state.contentTags.push({
        content_type: String(params[0]),
        content_id: String(params[1]),
        tag_id: String(params[2]),
      });
      return { affectedRows: 1 };
    }
    return { affectedRows: 0 };
  });
  const q = vi.fn(async (sql: string, params: unknown[] = []) => {
    const s = String(sql).replace(/\s+/g, " ");
    if (s.startsWith("SELECT id, name, created_at FROM tags ORDER BY")) {
      return [...state.tags].sort((a, b) => a.created_at - b.created_at || a.id.localeCompare(b.id));
    }
    if (s.startsWith("SELECT id, name, url, cover, category, sort, play_count, created_at FROM vod_sources")) {
      // 排序口径与真实 SQL 一致：sort ASC
      return [...state.vodSources].sort((a, b) => Number(a.sort) - Number(b.sort));
    }
    if (s.startsWith("SELECT content_id, tag_id FROM content_tags")) {
      const ct = String(params[0]);
      return state.contentTags.filter((x) => x.content_type === ct);
    }
    if (s.startsWith("SELECT content_id FROM content_tags WHERE content_type = ? AND tag_id = ?")) {
      return state.contentTags
        .filter((x) => x.content_type === String(params[0]) && x.tag_id === String(params[1]))
        .map((x) => ({ content_id: x.content_id }));
    }
    return [];
  });
  const q1 = vi.fn(async (sql: string, params: unknown[] = []) => {
    const s = String(sql).replace(/\s+/g, " ");
    if (s.includes("FROM tags WHERE name = ?")) {
      return state.tags.find((x) => x.name === String(params[0])) ?? null;
    }
    if (s.includes("FROM tags WHERE id = ?")) {
      return state.tags.find((x) => x.id === String(params[0])) ?? null;
    }
    return null;
  });
  return { state, exec, q, q1 };
});
vi.mock("../common/mysql", () => ({ q: db.q, q1: db.q1, exec: db.exec }));

// 影视卡片补全封面地址要用站点地址：固定住，不读配置
vi.mock("../common/runtime-config", () => ({ getAppBaseUrl: async () => "https://site" }));

vi.mock("../common/audit", () => ({
  genId: (p: string) => `${p}n1`,
  writeAdminAuditLog: vi.fn(async () => undefined),
}));

const roomStoreMod = vi.hoisted(() => ({ listRooms: vi.fn() }));
vi.mock("../common/room-store", async (orig) => {
  const mod = await orig<typeof import("../common/room-store")>();
  return {
    ...mod,
    listRooms: roomStoreMod.listRooms,
    countViewersBatch: vi.fn(async () => new Map()),
    setRoomStatus: vi.fn(async () => undefined),
  };
});
vi.mock("../stream/stream.service", () => ({ StreamService: class {} }));
vi.mock("../mix/mix.service", () => ({
  MixService: class {},
  mixPlaybackUrl: () => "",
  mixStreamKey: () => "",
}));

import { AdminTagsController } from "../tags/tags.controller";
import { VodController } from "../vod/vod.controller";
import { RoomsService } from "../rooms/rooms.service";
import { deleteContentTags, setContentTags } from "../tags/tag-store";

const adminReq = { user: { sub: "admin1" } } as never;

beforeEach(() => {
  db.state.tags = [
    { id: "tag_movie", name: "电影", created_at: 0 },
    { id: "tag_tv", name: "电视剧", created_at: 0 },
  ];
  db.state.contentTags = [];
  roomStoreMod.listRooms.mockReset();
});

describe("标签后台 CRUD（AdminTagsController）", () => {
  const ctrl = new AdminTagsController();

  it("list：返回标签 + builtin 标记（标签全动态，builtin 恒 false）", async () => {
    const rows = (await ctrl.list()) as Array<{ id: string; name: string; builtin: boolean }>;
    expect(rows.map((r) => r.name)).toEqual(["电影", "电视剧"]);
    expect(rows.every((r) => r.builtin === false)).toBe(true);
  });

  it("create：成功建标签；重名 409", async () => {
    const row = (await ctrl.create(adminReq, { name: "纪录片" })) as { id: string; name: string };
    expect(row.name).toBe("纪录片");
    await expect(ctrl.create(adminReq, { name: "纪录片" })).rejects.toMatchObject({ code: ErrorCode.CONFLICT });
    await expect(ctrl.create(adminReq, { name: "" })).rejects.toMatchObject({ code: ErrorCode.INVALID_AMOUNT });
  });

  it("rename：改名成功；重名 409；不存在 404", async () => {
    await ctrl.create(adminReq, { name: "短剧" });
    const row = (await ctrl.rename(adminReq, { id: "tag_n1", name: "微短剧" })) as { name: string };
    expect(row.name).toBe("微短剧");
    // 全动态：原预置标签也可改名（无内置限制）
    const movie = (await ctrl.rename(adminReq, { id: "tag_movie", name: "大片" })) as { name: string };
    expect(movie.name).toBe("大片");
    await expect(ctrl.rename(adminReq, { id: "tag_none", name: "X" })).rejects.toMatchObject({
      code: ErrorCode.NOT_FOUND,
    });
  });

  it("delete：删标签级联清映射", async () => {
    await ctrl.create(adminReq, { name: "纪录片" });
    await setContentTags("vod", "vod_1", ["tag_n1"]);
    expect(db.state.contentTags).toHaveLength(1);
    const r = (await ctrl.remove(adminReq, { id: "tag_n1" })) as { ok: boolean };
    expect(r.ok).toBe(true);
    expect(db.state.contentTags).toHaveLength(0);
    // 全动态：原预置标签也可删除（无内置限制）
    const movie = (await ctrl.remove(adminReq, { id: "tag_movie" })) as { ok: boolean };
    expect(movie.ok).toBe(true);
  });
});

describe("标签过滤：vod list ?tag=", () => {
  const vip = { isVipActive: async () => true };
  const ctrl = new VodController(vip as never, {} as never);
  const req = { user: { sub: "u1" }, headers: {} } as never;

  it("?tag= 命中标签 → 只回该标签下的卡片（仍无 url 字段）", async () => {
    await setContentTags("vod", "vod_1", ["tag_movie"]);
    const cards = (await ctrl.list(req, "tag_movie")) as Array<Record<string, unknown>>;
    expect(cards.map((c) => c.id)).toEqual(["vod_1"]);
    for (const c of cards) expect(c).not.toHaveProperty("url");
  });

  it("?tag= 无命中的标签 → 空数组（不回退全量）", async () => {
    await setContentTags("vod", "vod_1", ["tag_movie"]);
    const cards = (await ctrl.list(req, "tag_tv")) as unknown[];
    expect(cards).toEqual([]);
  });

  it("不带 tag → 全量列表（原有口径不变）", async () => {
    const cards = (await ctrl.list(req, undefined)) as unknown[];
    expect(cards).toHaveLength(2);
  });
});

describe("标签过滤：plaza wonderful ?tag=", () => {
  const svc = new RoomsService({} as never, { hasActiveMix: () => false } as never, {} as never);

  it("标签命中房间 id 集合下推 listRooms（ids 参数），死链/分页口径不变", async () => {
    // 直接造映射（getTagById 走 q1 内存表，tag_movie 是预置标签）
    await setContentTags("tvbox_channel", "room_red1", ["tag_movie"]);
    roomStoreMod.listRooms.mockImplementation(async (opts: { ids?: string[] }) =>
      (opts.ids ?? []).map((id) => ({
        id,
        title: id,
        ownerId: "a",
        isPublic: true,
        status: "idle",
        announcement: "",
        playbackUrl: "http://x/x.m3u8",
        banned: false,
        roomType: "redirect",
        createdAt: 1,
      })),
    );
    const out = await svc.plaza({ tab: "wonderful", tag: "tag_movie" });
    // ids 下推 SQL 的参数 = 标签命中的房间 id
    expect(roomStoreMod.listRooms.mock.calls[0][0].ids).toEqual(["room_red1"]);
    expect(out.rooms.map((r) => r.id)).toEqual(["room_red1"]);
    expect(out.hasMore).toBe(false);
  });

  it("标签下无内容 → 空页（不回退全量 redirect）", async () => {
    roomStoreMod.listRooms.mockImplementation(async () => []);
    const out = await svc.plaza({ tab: "wonderful", tag: "tag_tv" });
    expect(roomStoreMod.listRooms.mock.calls[0][0].ids).toEqual([]);
    expect(out.rooms).toEqual([]);
    expect(out.hasMore).toBe(false);
  });

  it("tag 只在 wonderful 生效：其他 tab 传 tag 不触发标签查询", async () => {
    roomStoreMod.listRooms.mockResolvedValue([]);
    await svc.plaza({ tab: "entertainment", tag: "tag_movie" });
    expect(roomStoreMod.listRooms.mock.calls[0][0].ids).toBeUndefined();
  });
});

describe("映射维护", () => {
  it("setContentTags 覆盖式：旧映射清空换成新集合", async () => {
    await setContentTags("vod", "vod_1", ["tag_movie"]);
    await setContentTags("vod", "vod_1", ["tag_tv"]);
    expect(db.state.contentTags).toEqual([{ content_type: "vod", content_id: "vod_1", tag_id: "tag_tv" }]);
  });

  it("deleteContentTags 删内容的全部映射", async () => {
    await setContentTags("vod", "vod_1", ["tag_movie", "tag_tv"]);
    await deleteContentTags("vod", "vod_1");
    expect(db.state.contentTags).toHaveLength(0);
  });
});
