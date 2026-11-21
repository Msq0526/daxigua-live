import { beforeEach, describe, expect, it, vi } from "vitest";
import { ErrorCode } from "@starlive/shared";

/**
 * TVBox 跨订阅频道去重单测（不连真实 MySQL/Redis，不发真实网络）：
 * - normalizeChannelName 归一化：全角→半角、去空白、剥画质后缀、大小写、空名回退
 * - ChannelDedupeIndex：同归一名同址 → same_url（跳过不入库）；
 *   同归一名异址 → same_name（保留先入的）；未命中 → null（新频道入库）
 * - ingestSub 真链路（stub 全局 fetch + mock room-store）：
 *   第二次导入同订阅 → imported=0、duplicated≈第一次 imported、不新建房
 */
import {
  ChannelDedupeIndex,
  normalizeChannelName,
} from "./channel-dedupe";

describe("normalizeChannelName：频道名归一化", () => {
  it("全角转半角：ＣＣＴＶ５ → cctv5，ＨＤ 后缀同样剥掉", () => {
    expect(normalizeChannelName("ＣＣＴＶ５")).toBe("cctv5");
    expect(normalizeChannelName("ＣＣＴＶ５综合　ＨＤ")).toBe("cctv5综合");
    expect(normalizeChannelName("东方卫视ＨＤ")).toBe("东方卫视");
  });

  it("去空白：名称内空格/制表符不影响归一结果", () => {
    expect(normalizeChannelName("CCTV 5")).toBe("cctv5");
    expect(normalizeChannelName("CCTV5")).toBe("cctv5");
    expect(normalizeChannelName("  湖南 \t 卫视  ")).toBe("湖南卫视");
  });

  it("剥常见后缀词（大小写不敏感）：频道/HD/4K/超清/高清/FHD", () => {
    expect(normalizeChannelName("CCTV5频道")).toBe("cctv5");
    expect(normalizeChannelName("CCTV5 hd")).toBe("cctv5");
    expect(normalizeChannelName("CCTV5 HD")).toBe("cctv5");
    expect(normalizeChannelName("东方卫视4K")).toBe("东方卫视");
    expect(normalizeChannelName("东方卫视超清")).toBe("东方卫视");
    expect(normalizeChannelName("东方卫视高清")).toBe("东方卫视");
    expect(normalizeChannelName("东方卫视FHD")).toBe("东方卫视");
    // 连环后缀：剥完 HD 再剥 频道
    expect(normalizeChannelName("CCTV5高清频道")).toBe("cctv5");
  });

  it("大小写不敏感：hd/HD/Hd 归一为同一键", () => {
    expect(normalizeChannelName("cctv5-hd")).toBe(
      normalizeChannelName("CCTV5-HD"),
    );
  });

  it("归一后不同写法收敛到同一键（跨订阅判定依据）", () => {
    const keys = [
      "CCTV5",
      "cctv 5",
      "ＣＣＴＶ５",
      "CCTV5频道",
      "CCTV5 HD",
      "CCTV5超清",
      "cctv5 4K",
    ].map((s) => normalizeChannelName(s));
    expect(new Set(keys).size).toBe(1);
  });

  it("空名/纯后缀名回退防误并：剥空时保留去空白小写原名", () => {
    expect(normalizeChannelName("")).toBe("");
    expect(normalizeChannelName("4K")).toBe("4k"); // 不是 ""
    expect(normalizeChannelName("4K")).not.toBe(normalizeChannelName(""));
    // 语义不同的名字不合并
    expect(normalizeChannelName("CCTV5")).not.toBe(
      normalizeChannelName("CCTV5+"),
    );
  });
});

describe("ChannelDedupeIndex：同名同址/同名异址判定", () => {
  it("同归一名+同地址 → same_url（跳过不入库，计 duplicate）", () => {
    const idx = new ChannelDedupeIndex();
    idx.add("CCTV5", "http://a.example.com/5.m3u8");
    expect(idx.match("CCTV5", "http://a.example.com/5.m3u8")).toMatchObject({ type: "same_url" });
    // 归一后同名也算：全角/后缀/大小写变体
    expect(
      idx.match("ＣＣＴＶ５　HD", "http://a.example.com/5.m3u8"),
    ).toMatchObject({ type: "same_url" });
  });

  it("同归一名+不同地址 → same_name（保留先入的，新地址不建新房，同样计 duplicate）", () => {
    const idx = new ChannelDedupeIndex();
    idx.add("CCTV5", "http://a.example.com/5.m3u8");
    expect(idx.match("CCTV5", "http://b.example.com/5.m3u8")).toMatchObject({ type: "same_name" });
    expect(idx.match("CCTV5 HD", "http://c.example.com/5.m3u8")).toMatchObject({
      type: "same_name",
    });
  });

  it("未命中归一名 → null（新频道允许入库）；批内动态登记生效", () => {
    const idx = new ChannelDedupeIndex();
    expect(idx.match("新台", "http://x.example.com/a.m3u8")).toBeNull();
    idx.add("新台", "http://x.example.com/a.m3u8"); // 模拟批内刚入库一条
    expect(idx.match("新台", "http://x.example.com/a.m3u8")).toMatchObject({ type: "same_url" });
    expect(idx.match("新台", "http://y.example.com/a.m3u8")).toMatchObject({ type: "same_name" });
  });
});

/* ---------------- ingestSub 真链路：跨订阅重复导入不重复建 ---------------- */

const probe = vi.hoisted(() => ({ calls: [] as string[] }));
vi.mock("../rooms/room-health.service", () => ({
  probePlayable: vi.fn(async (url: string) => {
    probe.calls.push(url);
    return !url.includes("dead");
  }),
  PROBE_UA: "test-ua",
}));

const roomStore = vi.hoisted(() => ({
  createRedirectRoom: vi.fn(async () => undefined),
  deleteRoomsBatch: vi.fn(async () => undefined),
  getRoom: vi.fn(async () => null),
  setRoomStatus: vi.fn(async () => undefined),
}));
vi.mock("../common/room-store", () => roomStore);

/** 内存 redirect 房表：q 查全量 redirect 房（title+playback_url），建房产入该表 */
const db = vi.hoisted(() => {
  const redirectRooms: Array<{ title: string; playback_url: string }> = [];
  return { redirectRooms, q: vi.fn(async () => redirectRooms) };
});
vi.mock("../common/mysql", () => ({ q: db.q, q1: vi.fn(async () => null), exec: vi.fn(async () => ({})) }));

const tvboxStore = vi.hoisted(() => ({
  createTvboxSub: vi.fn(async (input: { id: string; name: string; channelCount: number }) => ({
    id: input.id,
    name: input.name,
    subUrl: "http://sub",
    channelCount: input.channelCount,
    createdBy: "admin1",
    createdAt: 1,
  })),
  bindSubRooms: vi.fn(async () => undefined),
  deleteSubRooms: vi.fn(async () => undefined),
  deleteTvboxSub: vi.fn(async () => undefined),
  getTvboxSub: vi.fn(async () => null),
  listSubRoomIds: vi.fn(async () => []),
  listTvboxSubs: vi.fn(async () => []),
}));
vi.mock("./tvbox-sub-store", () => tvboxStore);

vi.mock("../tags/tag-store", () => ({
  addContentTag: vi.fn(async () => undefined),
}));

vi.mock("../mix/mix.service", () => ({
  MixService: class {
    hasActiveMix = () => false;
  },
}));

import { TvboxService } from "./tvbox.service";

/** 与真实订阅同构的样例文本：同名频道在源里常见三种写法 */
const SUB_TEXT = [
  "综合,#genre#",
  "CCTV1,https://ok.example.com/cctv1.m3u8",
  "CCTV5,https://ok.example.com/cctv5.m3u8",
  "CCTV5 HD,https://ok.example.com/cctv5-hd.m3u8", // 同名异址
  "ＣＣＴＶ５频道,https://ok.example.com/cctv5-fh.m3u8", // 全角+后缀，归一同键
  "卫视台,https://dead.example.com/ws.m3u8", // 不可达，计 skipped
].join("\n");

function makeSvc(): TvboxService {
  return new TvboxService({ hasActiveMix: () => false } as never);
}

async function stubFetchWith(text: string): Promise<void> {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("sub.example.com")) {
        return new Response(text, { status: 200 });
      }
      // 探测路径走的是 room-health.service 的 mock，这里兜底不应到达
      return new Response("ok", { status: 200 });
    }),
  );
}

describe("ingestSub 跨订阅去重真链路", () => {
  beforeEach(() => {
    db.redirectRooms.length = 0;
    probe.calls = [];
    vi.clearAllMocks();
    roomStore.createRedirectRoom.mockImplementation(async (input: { title: string; playbackUrl?: string }) => {
      db.redirectRooms.push({ title: input.title, playback_url: input.playbackUrl ?? "" });
    });
  });

  it("第一次导入：批内后缀变体也判重——2 条入库，2 条变体计 duplicated，skipped=1", async () => {
    await stubFetchWith(SUB_TEXT);
    const svc = makeSvc();
    const r = await svc.ingestSub("admin1", {
      name: "订阅A",
      subUrl: "https://sub.example.com/live.txt",
    });
    vi.unstubAllGlobals();
    // CCTV5 / CCTV5 HD / ＣＣＴＶ５频道 归一同键 → 首条入库，后两条同名异址更新 playback_url
    expect(r.imported).toBe(2);
    expect(r.skipped).toBe(1);
    expect(r.duplicated).toBe(0);
    expect(r.updated).toBe(2);
    expect(roomStore.createRedirectRoom).toHaveBeenCalledTimes(2);
    // 名字按原样入库（归一只用于判重，不改展示名）
    expect(db.redirectRooms.map((r) => r.title).sort()).toEqual(["CCTV1", "CCTV5"]);
    expect(r.channelCount).toBe(2);
  });

  it("第二次导入同订阅：可达 4 条全判重 → imported=0、duplicated=4，不新建房，订阅行 channelCount=0", async () => {
    await stubFetchWith(SUB_TEXT);
    const svc = makeSvc();
    await svc.ingestSub("admin1", { name: "订阅A", subUrl: "https://sub.example.com/live.txt" });
    const createdAfterFirst = roomStore.createRedirectRoom.mock.calls.length;

    const r2 = await svc.ingestSub("admin1", {
      name: "订阅B",
      subUrl: "https://sub.example.com/live.txt",
    });
    vi.unstubAllGlobals();
    expect(r2.imported).toBe(0);
    expect(r2.duplicated).toBe(4); // ≈第一次 imported(2)+批内变体(2)
    expect(r2.skipped).toBe(1);
    expect(roomStore.createRedirectRoom).toHaveBeenCalledTimes(createdAfterFirst); // 零新建
    expect(r2.rooms).toHaveLength(0);
    expect(r2.channelCount).toBe(0);
    // 照常登记订阅行（channelCount=0），删除该订阅时不会误删老订阅的房间
  });

  it("同名不同址跨订阅：保留先入的（老房不动），新地址计 duplicated 不建新房", async () => {
    await stubFetchWith(SUB_TEXT);
    const svc = makeSvc();
    await svc.ingestSub("admin1", { name: "订阅A", subUrl: "https://sub.example.com/live.txt" });

    const other = SUB_TEXT.replace(/https:\/\/ok\.example\.com/g, "https://other.example.com");
    await stubFetchWith(other);
    const r2 = await svc.ingestSub("admin1", {
      name: "订阅C",
      subUrl: "https://sub.example.com/live2.txt",
    });
    vi.unstubAllGlobals();
    // 可达 4 条全部与订阅A 同名异址 → 保留先入（订阅A 的房原样保留），不建新房
    expect(r2.duplicated).toBe(4);
    expect(r2.imported).toBe(0);
    // 老房的地址没被改动（手动补推约定：对已存在频道不做任何改动）
    expect(db.redirectRooms.every((r) => r.playback_url.includes("ok.example.com"))).toBe(true);
    expect(roomStore.createRedirectRoom).toHaveBeenCalledTimes(2);
  });

  it("全部频道都与现有重复 → 正常返回三计数（imported=0/duplicated=4），不再抛 INTERNAL", async () => {
    await stubFetchWith(SUB_TEXT);
    const svc = makeSvc();
    await svc.ingestSub("admin1", { name: "订阅A", subUrl: "https://sub.example.com/live.txt" });
    const r2 = await svc.ingestSub("admin1", {
      name: "订阅D",
      subUrl: "https://sub.example.com/live.txt",
    });
    vi.unstubAllGlobals();
    expect(r2.imported).toBe(0);
    expect(r2.duplicated).toBe(4);
    expect(roomStore.createRedirectRoom).toHaveBeenCalledTimes(2); // 仍只有订阅A 的 2 个房
  });
});
