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
  normalizePlaybackUrl,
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

describe("normalizePlaybackUrl：播放/推流地址归一化", () => {
  it("scheme/host 小写、去 query/hash、去末尾斜杠、路径解码", () => {
    expect(normalizePlaybackUrl("HTTPS://CDN.Example.com/Live/1.m3u8?sign=abc&t=1#x")).toBe(
      "https://cdn.example.com/Live/1.m3u8",
    );
    expect(normalizePlaybackUrl("http://cdn.example.com/live/1.m3u8/")).toBe(
      "http://cdn.example.com/live/1.m3u8",
    );
    // 带 query 签名 / 只有大小写/末尾斜杠不同 → 同一个归一化地址
    expect(normalizePlaybackUrl("https://cdn.example.com/live/1.m3u8?sign=old")).toBe(
      normalizePlaybackUrl("HTTPS://CDN.EXAMPLE.COM/live/1.m3u8/?sign=new"),
    );
    // 路径百分号编码解码后比较
    expect(normalizePlaybackUrl("http://a/%E4%B8%AD%E6%96%87/1.flv")).toBe(
      normalizePlaybackUrl("http://a/中文/1.flv"),
    );
  });

  it("rtmp 同样处理；默认端口归一", () => {
    expect(normalizePlaybackUrl("RTMP://Live.Example.com:1935/live/room1?token=1")).toBe(
      "rtmp://live.example.com:1935/live/room1",
    );
    expect(normalizePlaybackUrl("http://a.example.com:80/x")).toBe("http://a.example.com/x");
    expect(normalizePlaybackUrl("https://a.example.com:443/x")).toBe("https://a.example.com/x");
  });

  it("无法解析的地址按原字符串 trim 比较（不做改名/猜测）", () => {
    expect(normalizePlaybackUrl("  custom://not a url  ")).toBe("custom://not a url");
    expect(normalizePlaybackUrl("")).toBe("");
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

  it("全局按地址判重：不同名字、同归一化地址（忽略 query/大小写/末尾斜杠）也命中", () => {
    const idx = new ChannelDedupeIndex();
    idx.add("甲台", "https://cdn.example.com/live/1.m3u8?sign=a", "room_1");
    expect(idx.matchUrl("HTTPS://CDN.EXAMPLE.COM/live/1.m3u8?sign=b")).toEqual({ roomId: "room_1" });
    expect(idx.matchUrl("https://cdn.example.com/live/1.m3u8/?sign=c")).toEqual({ roomId: "room_1" });
    // 不同地址不误判
    expect(idx.matchUrl("https://cdn.example.com/live/2.m3u8")).toBeNull();
  });

  it("只登记地址（外部源表）：无频道名也能挡住同址导入；换地址后旧地址释放", () => {
    const idx = new ChannelDedupeIndex();
    idx.addUrl("http://src.example.com/a.flv?sign=1", "room_ext");
    expect(idx.matchUrl("http://src.example.com/a.flv?sign=2")).toEqual({ roomId: "room_ext" });
    // 同一间房换到新地址：旧地址不再占用，新地址占用
    idx.addUrl("http://src.example.com/b.flv", "room_ext");
    expect(idx.matchUrl("http://src.example.com/a.flv")).toBeNull();
    expect(idx.matchUrl("http://src.example.com/b.flv")).toEqual({ roomId: "room_ext" });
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

  it("不同名字同地址（query 签名/大小写/末尾斜杠不同）：只建一个房，其余计 duplicated", async () => {
    const text = [
      "综合,#genre#",
      "甲台,https://cdn.example.com/live/1.m3u8?sign=a",
      "乙台,https://CDN.EXAMPLE.COM/live/1.m3u8?sign=b",
      "丙台,https://cdn.example.com/live/1.m3u8/?sign=c",
      "丁台,https://cdn.example.com/live/2.m3u8",
    ].join("\n");
    await stubFetchWith(text);
    const svc = makeSvc();
    const r = await svc.ingestSub("admin1", {
      name: "订阅-不同名同址",
      subUrl: "https://sub.example.com/same-url.txt",
    });
    vi.unstubAllGlobals();
    // 甲台先入；乙/丙是同一归一化地址 → 跳过；丁台是另一路流 → 正常建
    expect(r.imported).toBe(2);
    expect(r.duplicated).toBe(2);
    expect(r.skipped).toBe(0);
    expect(roomStore.createRedirectRoom).toHaveBeenCalledTimes(2);
    expect(db.redirectRooms.map((x) => x.title).sort()).toEqual(["丁台", "甲台"]);
  });

  it("跨订阅不同名同址（签名轮换）：第二次导入只计重复，不建新房", async () => {
    await stubFetchWith("甲台,https://cdn.example.com/live/1.m3u8?sign=a");
    const svc = makeSvc();
    await svc.ingestSub("admin1", { name: "订阅A", subUrl: "https://sub.example.com/a.txt" });
    await stubFetchWith("乙台,https://cdn.example.com/live/1.m3u8/?sign=b");
    const r2 = await svc.ingestSub("admin1", { name: "订阅B", subUrl: "https://sub.example.com/b.txt" });
    vi.unstubAllGlobals();
    expect(r2.imported).toBe(0);
    expect(r2.duplicated).toBe(1);
    expect(roomStore.createRedirectRoom).toHaveBeenCalledTimes(1);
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
