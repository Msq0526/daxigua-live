import { beforeEach, describe, expect, it, vi } from "vitest";
import { ErrorCode } from "@starlive/shared";

/**
 * 标签 CRUD + 标签过滤 + 空标签自动清理 单测（不连真实 MySQL/Redis）：
 * - tags / content_tags 内存化；admin tags controller create / rename（改名 = 合并）/ delete / list / cleanup / reclassify
 * - vod list ?tag= 过滤、vod tags 标签行
 * - TagCleanupService：连续两轮为空才删；手动清理
 */
const db = vi.hoisted(() => {
  const state = {
    tags: [] as Array<{ id: string; name: string; created_at: number }>,
    contentTags: [] as Array<{ content_type: string; content_id: string; tag_id: string }>,
    vodSources: [
      { id: "vod_1", name: "片1", url: "https://a/1.mp4", cover: null, category: "电影", sort: 1, play_count: 0, created_at: 1 },
      { id: "vod_2", name: "片2", url: "https://a/2.mp4", cover: null, category: "电视剧", sort: 2, play_count: 0, created_at: 2 },
    ] as Array<Record<string, unknown>>,
    /** 导入的直播间（reclassify 要按标题重新归类） */
    rooms: [] as Array<{ id: string; title: string; playback_url: string }>,
    audits: [] as Array<{ action: string; detail: unknown }>,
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
    // reclassify：只换导入频道的标签（SQL 里直接写了 'tvbox_channel'，参数只有房间 id）
    if (s.startsWith("DELETE FROM content_tags WHERE content_type = 'tvbox_channel' AND content_id = ?")) {
      state.contentTags = state.contentTags.filter(
        (x) => !(x.content_type === "tvbox_channel" && x.content_id === String(params[0])),
      );
      return { affectedRows: 1 };
    }
    if (s.startsWith("INSERT IGNORE INTO content_tags (content_type, content_id, tag_id) VALUES ('tvbox_channel', ?, ?)")) {
      const [contentId, tagId] = [String(params[0]), String(params[1])];
      if (!state.contentTags.some((x) => x.content_type === "tvbox_channel" && x.content_id === contentId && x.tag_id === tagId)) {
        state.contentTags.push({ content_type: "tvbox_channel", content_id: contentId, tag_id: tagId });
      }
      return { affectedRows: 1 };
    }
    if (s.startsWith("DELETE FROM content_tags WHERE content_type")) {
      state.contentTags = state.contentTags.filter(
        (x) => !(x.content_type === String(params[0]) && x.content_id === String(params[1])),
      );
      return { affectedRows: 1 };
    }
    if (s.startsWith("INSERT IGNORE INTO content_tags (content_type, content_id, tag_id) SELECT")) {
      // 合并：把 fromId 下的映射改挂到 toId（内容已经在 toId 下的不重复）
      const [toId, fromId] = [String(params[0]), String(params[1])];
      for (const row of state.contentTags.filter((x) => x.tag_id === fromId)) {
        if (!state.contentTags.some((x) => x.tag_id === toId && x.content_type === row.content_type && x.content_id === row.content_id)) {
          state.contentTags.push({ content_type: row.content_type, content_id: row.content_id, tag_id: toId });
        }
      }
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
    if (s.startsWith("SELECT t.id, t.name, COUNT(*) AS n FROM tags t JOIN content_tags")) {
      // 影视页标签行：每个标签下有几个视频
      return state.tags
        .map((t) => ({
          id: t.id,
          name: t.name,
          n: new Set(
            state.contentTags.filter((x) => x.tag_id === t.id && x.content_type === "vod").map((x) => x.content_id),
          ).size,
        }))
        .filter((r) => r.n > 0);
    }
    if (s.includes("FROM vod_sources v WHERE NOT EXISTS")) {
      // 没打任何标签的视频
      return [...state.vodSources]
        .filter((v) => !state.contentTags.some((x) => x.content_type === "vod" && x.content_id === v.id))
        .sort((a, b) => Number(a.sort) - Number(b.sort));
    }
    if (s.startsWith("SELECT id, name, url, cover, category, sort, play_count, created_at FROM vod_sources")) {
      // 排序口径与真实 SQL 一致：sort ASC
      return [...state.vodSources].sort((a, b) => Number(a.sort) - Number(b.sort));
    }
    if (s.startsWith("SELECT ct.tag_id AS tag_id")) {
      // 每个标签下的直播间数（tvbox_channel）/ 视频数（vod）
      const out: Array<{ tag_id: string; rooms: number; vod: number }> = [];
      for (const t of state.tags) {
        const mine = state.contentTags.filter((x) => x.tag_id === t.id);
        const rooms = new Set(mine.filter((x) => x.content_type === "tvbox_channel").map((x) => x.content_id)).size;
        const vod = new Set(mine.filter((x) => x.content_type === "vod").map((x) => x.content_id)).size;
        if (rooms > 0 || vod > 0) out.push({ tag_id: t.id, rooms, vod });
      }
      return out;
    }
    if (s.startsWith("SELECT t.id FROM tags t")) {
      const minCreatedAt = Number(params[0]);
      return state.tags
        .filter((t) => t.created_at <= minCreatedAt && !state.contentTags.some((x) => x.tag_id === t.id))
        .sort((a, b) => a.created_at - b.created_at)
        .map((t) => ({ id: t.id }));
    }
    if (s.startsWith("SELECT r.id, r.title, r.playback_url")) {
      return state.rooms.map((r) => {
        const names = state.contentTags
          .filter((x) => x.content_type === "tvbox_channel" && x.content_id === r.id)
          .map((x) => state.tags.find((t) => t.id === x.tag_id)?.name ?? "")
          .filter(Boolean)
          .sort();
        return { id: r.id, title: r.title, playback_url: r.playback_url, tags: names.join("|") };
      });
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
    if (s.includes("SELECT COUNT(*) AS n FROM vod_sources v")) {
      return {
        n: state.vodSources.filter((v) => !state.contentTags.some((x) => x.content_type === "vod" && x.content_id === v.id))
          .length,
      };
    }
    return null;
  });
  return { state, exec, q, q1 };
});
vi.mock("../common/mysql", () => ({ q: db.q, q1: db.q1, exec: db.exec }));

// 影视卡片补全封面地址要用站点地址：固定住，不读配置
vi.mock("../common/runtime-config", () => ({ getAppBaseUrl: async () => "https://site" }));

// 影视库开关（后台功能开关，存在 Redis）：这里当成开着，开关本身的用例在 vod.controller.spec
const features = vi.hoisted(() => ({ hget: vi.fn(async (): Promise<string | null> => "true") }));
vi.mock("../common/redis", () => ({ redis: () => ({ hget: features.hget }) }));

const ids = vi.hoisted(() => ({ n: 0 }));
vi.mock("../common/audit", () => ({
  // 第一个建出来的标签叫 tag_n1，之后依次 tag_n2、tag_n3……
  genId: (p: string) => `${p}n${++ids.n}`,
  writeAdminAuditLog: vi.fn(async (action: string, _adminId: string, detail?: unknown) => {
    db.state.audits.push({ action, detail });
  }),
}));

// 「按规则重新归类」要用 ensureTag（在 tvbox.service 里）：按真实的语义写成「有就叫出来、没有才建」
vi.mock("../tvbox/tvbox.service", async () => {
  const store = await import("../tags/tag-store");
  return {
    ensureTag: async (raw: string) =>
      (await store.getTagByName(store.normalizeTagName(raw).slice(0, 30))) ?? (await store.createTag(raw)),
  };
});

import { classifyChannel } from "../content-import/auto-classify";
import { AdminTagsController } from "../tags/tags.controller";
import { TagCleanupService } from "../tags/tag-cleanup.service";
import { mergeTagInto, normalizeTagName, tagUsageCounts } from "../tags/tag-store";
import { VodController } from "../vod/vod.controller";
import { deleteContentTags, setContentTags } from "../tags/tag-store";

const adminReq = { user: { sub: "admin1" } } as never;

beforeEach(() => {
  ids.n = 0;
  db.state.tags = [
    { id: "tag_movie", name: "电影", created_at: 0 },
    { id: "tag_tv", name: "电视剧", created_at: 0 },
  ];
  db.state.contentTags = [];
  db.state.rooms = [];
  db.state.audits = [];
});

describe("标签后台 CRUD（AdminTagsController）", () => {
  const ctrl = new AdminTagsController({ cleanupNow: async () => 0 } as never);

  it("list：返回标签 + builtin 恒 false + 每个标签下的直播间数 / 视频数", async () => {
    await setContentTags("vod", "vod_1", ["tag_movie"]);
    await setContentTags("tvbox_channel", "room_a", ["tag_movie"]);
    await setContentTags("tvbox_channel", "room_b", ["tag_movie"]);
    const rows = (await ctrl.list()) as Array<{ id: string; name: string; builtin: boolean; rooms: number; vod: number }>;
    expect(rows.map((r) => r.name)).toEqual(["电影", "电视剧"]);
    expect(rows.every((r) => r.builtin === false)).toBe(true);
    expect(rows.find((r) => r.id === "tag_movie")).toMatchObject({ rooms: 2, vod: 1 });
    expect(rows.find((r) => r.id === "tag_tv")).toMatchObject({ rooms: 0, vod: 0 });
  });

  it("create：成功建标签；名字规范化（首尾空白去掉、中间空白压成一个）；重名 409", async () => {
    const row = (await ctrl.create(adminReq, { name: "  纪录   片 " })) as { id: string; name: string };
    expect(row.name).toBe("纪录 片");
    // 「游戏　区」和「游戏 区」是同一个标签
    expect(normalizeTagName("游戏 \t 区")).toBe("游戏 区");
    await expect(ctrl.create(adminReq, { name: " 纪录  片" })).rejects.toMatchObject({ code: ErrorCode.CONFLICT });
    await expect(ctrl.create(adminReq, { name: "   " })).rejects.toMatchObject({ code: ErrorCode.INVALID_AMOUNT });
  });

  it("rename：改成没人用的名字 = 普通改名", async () => {
    await ctrl.create(adminReq, { name: "短剧" });
    const row = (await ctrl.rename(adminReq, { id: "tag_n1", name: "微短剧" })) as { name: string; merged: boolean };
    expect(row).toMatchObject({ name: "微短剧", merged: false });
    // 全动态：原预置标签也可改名（无内置限制）
    const movie = (await ctrl.rename(adminReq, { id: "tag_movie", name: "大片" })) as { name: string };
    expect(movie.name).toBe("大片");
    await expect(ctrl.rename(adminReq, { id: "tag_none", name: "X" })).rejects.toMatchObject({
      code: ErrorCode.NOT_FOUND,
    });
  });

  it("rename：改成一个已经存在的名字 = 合并（内容挪过去、原标签删掉、内容不丢）", async () => {
    await ctrl.create(adminReq, { name: "短剧" });
    await setContentTags("vod", "vod_1", ["tag_movie"]);
    await setContentTags("vod", "vod_2", ["tag_n1"]);
    await setContentTags("tvbox_channel", "room_x", ["tag_n1"]);

    const out = (await ctrl.rename(adminReq, { id: "tag_n1", name: "电影" })) as { merged: boolean; id: string };
    expect(out).toMatchObject({ merged: true, id: "tag_movie" });

    // 「短剧」没了，它下面的内容都挂到「电影」上
    expect(db.state.tags.map((t) => t.name).sort()).toEqual(["电影", "电视剧"].sort());
    expect(db.state.tags.find((t) => t.id === "tag_n1")).toBeUndefined();
    const movieIds = db.state.contentTags.filter((x) => x.tag_id === "tag_movie").map((x) => x.content_id).sort();
    expect(movieIds).toEqual(["room_x", "vod_1", "vod_2"]);
    expect(db.state.audits.some((a) => a.action === "tags.merge")).toBe(true);
  });

  it("mergeTagInto：合并到自身 / 标签不存在 → null（控制器报「不能合并到自身」）", async () => {
    expect(await mergeTagInto("tag_movie", "tag_movie")).toBeNull();
    expect(await mergeTagInto("tag_movie", "tag_none")).toBeNull();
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

  it("cleanup：立即清理空标签（创建不满一小时的不动），并记审计", async () => {
    const old = Date.now() - 2 * 3600_000;
    db.state.tags.push({ id: "tag_old_empty", name: "老空标签", created_at: old });
    db.state.tags.push({ id: "tag_new_empty", name: "刚建的", created_at: Date.now() - 60_000 });
    await setContentTags("vod", "vod_1", ["tag_movie"]);
    const svc = new TagCleanupService();
    const ctrlReal = new AdminTagsController(svc);
    const out = (await ctrlReal.cleanup(adminReq)) as { deleted: number };
    // 删掉两个老的空标签：tag_tv（创建时间为 0，早于一小时前）和 tag_old_empty；刚建的 tag_new_empty 保留
    expect(out.deleted).toBe(2);
    expect(db.state.tags.map((t) => t.id).sort()).toEqual(["tag_movie", "tag_new_empty"].sort());
    expect(db.state.audits.some((a) => a.action === "tags.cleanup")).toBe(true);
  });

  it("reclassify：导入的直播间按标题规则重新打标签（原来挂的多个标签换成一个）", async () => {
    await ctrl.create(adminReq, { name: "别的标签" });
    db.state.rooms = [
      { id: "room_game", title: "英雄联盟 LPL 总决赛", playback_url: "https://a/1.m3u8" },
      { id: "room_food", title: "深夜吃播 烧烤", playback_url: "https://a/2.m3u8" },
    ];
    await setContentTags("tvbox_channel", "room_game", ["tag_movie", "tag_n1"]);
    await setContentTags("tvbox_channel", "room_food", ["tag_movie"]);
    await setContentTags("vod", "vod_1", ["tag_movie", "tag_n1"]);

    const out = (await ctrl.reclassify(adminReq)) as { scanned: number; retagged: number };
    expect(out).toEqual({ scanned: 2, retagged: 2 });
    const namesOf = (roomId: string) =>
      db.state.contentTags
        .filter((x) => x.content_type === "tvbox_channel" && x.content_id === roomId)
        .map((x) => db.state.tags.find((t) => t.id === x.tag_id)?.name);
    expect(namesOf("room_game")).toEqual(["英雄联盟"]);
    expect(namesOf("room_food")).toEqual(["美食"]);
    // 视频上的标签不动（只重新归类导入的直播间）
    expect(db.state.contentTags.filter((x) => x.content_type === "vod")).toHaveLength(2);
    expect(db.state.audits.some((a) => a.action === "tags.reclassify")).toBe(true);
  });
});

describe("自动归类规则：按标题分到细分标签", () => {
  it("常见的几类都能分对，不再几乎全落到「其他」", () => {
    expect(classifyChannel("英雄联盟 LPL", "https://a/1.m3u8", "")).toBe("英雄联盟");
    expect(classifyChannel("王者荣耀 巅峰赛", "https://a/1.m3u8", "")).toBe("王者荣耀");
    expect(classifyChannel("户外钓鱼 赶海", "https://a/1.m3u8", "")).toBe("户外");
    expect(classifyChannel("小姐姐 舞蹈", "https://a/1.m3u8", "")).toBe("颜值舞蹈");
    expect(classifyChannel("深夜电台 聊天", "https://a/1.m3u8", "")).toBe("聊天电台");
    expect(classifyChannel("湖南卫视 高清直播", "https://a/1.m3u8", "")).toBe("电视频道");
    // 具体的分类排在笼统的前面：体育频道按内容归「体育」，不归「电视频道」
    expect(classifyChannel("CCTV5 体育 赛事直播", "https://a/1.m3u8", "")).toBe("体育");
    expect(classifyChannel("CBA 篮球比赛", "https://a/1.m3u8", "")).toBe("体育");
    // 名字里直接写了的福利内容，还是归「福利视频」
    expect(classifyChannel("性感热舞", "https://a/1.m3u8", "")).toBe("福利视频");
    expect(classifyChannel("完全认不出来是什么", "https://a/1.m3u8", "")).toBe("其他");
  });

  it("清单自带的分组仍然优先；域名指纹的福利源最优先", () => {
    expect(classifyChannel("随便什么", "https://a/1.m3u8", "电影")).toBe("电影");
    expect(classifyChannel("CCTV1", "https://x.suancaihu.eu.org/1.m3u8", "电视")).toBe("福利视频");
  });
});

describe("TagCleanupService：空标签自动清理", () => {
  it("第一轮只记下、不删；连续两轮都是空的才删；中途有了内容就不删", async () => {
    const old = Date.now() - 2 * 3600_000;
    db.state.tags.push({ id: "tag_e1", name: "空标签1", created_at: old });
    db.state.tags.push({ id: "tag_e2", name: "空标签2", created_at: old });
    await setContentTags("vod", "vod_1", ["tag_movie"]);
    await setContentTags("vod", "vod_2", ["tag_tv"]);
    const svc = new TagCleanupService();

    expect(await svc.tick()).toBe(0);
    expect(db.state.tags.map((t) => t.id)).toContain("tag_e1");

    // 两轮之间 e2 被用上了
    await setContentTags("vod", "vod_other", ["tag_e2"]);
    expect(await svc.tick()).toBe(1); // 只删 e1
    expect(db.state.tags.map((t) => t.id)).toEqual(["tag_movie", "tag_tv", "tag_e2"]);
    expect(db.state.audits.filter((a) => a.action === "tags.auto_cleanup")).toHaveLength(1);
    expect(db.state.audits.find((a) => a.action === "tags.auto_cleanup")?.detail).toEqual({ count: 1 });

    // 没有可删的了
    expect(await svc.tick()).toBe(0);
  });

  it("刚建的标签（不满一小时）即使连着两轮为空也不删", async () => {
    db.state.tags.push({ id: "tag_fresh", name: "刚建的", created_at: Date.now() - 60_000 });
    await setContentTags("vod", "vod_1", ["tag_movie"]);
    await setContentTags("vod", "vod_2", ["tag_tv"]);
    const svc = new TagCleanupService();
    expect(await svc.tick()).toBe(0);
    expect(await svc.tick()).toBe(0);
    expect(db.state.tags.map((t) => t.id)).toContain("tag_fresh");
  });

  it("数据库出错：这一轮跳过、不抛出", async () => {
    const svc = new TagCleanupService();
    db.q.mockRejectedValueOnce(new Error("db down"));
    expect(await svc.tick()).toBe(0);
  });
});

describe("tagUsageCounts：只统计真实存在的内容", () => {
  it("映射指向已不存在的标签时不计数", async () => {
    db.state.contentTags.push({ content_type: "vod", content_id: "vod_1", tag_id: "tag_ghost" });
    const counts = await tagUsageCounts();
    expect(counts.has("tag_ghost")).toBe(false);
  });
});

describe("标签过滤：vod list ?tag= 与标签行", () => {
  const vip = { isVipActive: async () => true };
  const ctrl = new VodController(vip as never, {} as never);
  const req = { user: { sub: "u1" }, headers: {} } as never;

  it("?tag= 命中标签 → 只回该标签下的卡片（仍无 url 字段）", async () => {
    await setContentTags("vod", "vod_1", ["tag_movie"]);
    const cards = (await ctrl.list(req, "tag_movie")) as Array<Record<string, unknown>>;
    expect(cards.map((c) => c.id)).toEqual(["vod_1"]);
    for (const c of cards) expect(c).not.toHaveProperty("url");
  });

  it("?tag=__untagged → 只回没打任何标签的视频", async () => {
    await setContentTags("vod", "vod_1", ["tag_movie"]);
    const cards = (await ctrl.list(req, "__untagged")) as Array<Record<string, unknown>>;
    expect(cards.map((c) => c.id)).toEqual(["vod_2"]);
  });

  it("vod tags：只列下面还有视频的标签；有没打标签的视频时带一个「未分类」", async () => {
    await setContentTags("vod", "vod_1", ["tag_movie"]);
    const rows = (await ctrl.tags()) as Array<{ id: string; name: string; count: number }>;
    expect(rows).toEqual([{ id: "tag_movie", name: "电影", count: 1 }, { id: "__untagged", name: "未分类", count: 1 }]);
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
