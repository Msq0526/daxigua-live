import { beforeEach, describe, expect, it, vi } from "vitest";
import { ErrorCode } from "@starlive/shared";

/**
 * 统一内容导入（单一 /api/content/import 入口）单测：mock 全局 fetch + 全部存储，不打真网不落库。
 * 覆盖：txt 多格式解析（TVBox/m3u/纯URL/混排）、json 解析（存活过滤）、混合上传（txt+json）、
 *       kind 归类（auto 扩展名猜/url 级别判断/显式 live/vod）、订阅自动建、
 *       全 dead 取消、超限（>4 文件 / >500 频道）、vod 不建房写点播源、live 建 redirect 房。
 */
const db = vi.hoisted(() => {
  const state = {
    existingRedirectRooms: [] as Array<{ title: string; playback_url: string | null }>,
    contentTags: [] as Array<{ content_type: string; content_id: string; tag_id: string }>,
  };
  const q = vi.fn(async (sql: string) => {
    const s = String(sql).replace(/\s+/g, " ");
    // ingestChannels：全局 redirect 房间去重索引
    if (s.includes("FROM rooms WHERE room_type = 'redirect'")) {
      return state.existingRedirectRooms;
    }
    return [];
  });
  const q1 = vi.fn(async (sql: string, params: unknown[] = []) => {
    const s = String(sql).replace(/\s+/g, " ");
    // tag-store.getTagById：回假标签让映射 INSERT 放行
    if (s.includes("FROM tags WHERE id = ?")) {
      return { id: String(params[0]), name: "t", created_at: 0 };
    }
    // tag-store.getTagByName：自动归类 ensure 用，id 确定性派生便于断言
    if (s.includes("FROM tags WHERE name = ?")) {
      return { id: "tag_" + String(params[0]), name: String(params[0]), created_at: 0 };
    }
    return null;
  });
  const exec = vi.fn(async (sql: string, params: unknown[] = []) => {
    const s = String(sql).replace(/\s+/g, " ");
    if (s.startsWith("INSERT IGNORE INTO content_tags")) {
      state.contentTags.push({
        content_type: String(params[0]),
        content_id: String(params[1]),
        tag_id: String(params[2]),
      });
    }
    // vod_sources INSERT（vod 入库）：返回假影响行
    return { affectedRows: 1 };
  });
  return { state, q, q1, exec };
});
vi.mock("../common/mysql", () => ({ q: db.q, q1: db.q1, exec: db.exec }));

vi.mock("../common/audit", () => ({
  genId: (p: string) => `${p}${++genCounter.n}`,
  writeAdminAuditLog: vi.fn(async () => undefined),
}));
const genCounter = vi.hoisted(() => ({ n: 0 }));

/** 探测桩：URL 含 dead → false，其余 true；记录每次探测的 URL */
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

const tvboxStore = vi.hoisted(() => ({
  createTvboxSub: vi.fn(async (input: { id: string; name: string; subUrl: string; channelCount: number }) => ({
    id: input.id,
    name: input.name,
    subUrl: input.subUrl,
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
vi.mock("../tvbox/tvbox-sub-store", () => tvboxStore);

const mixMock = vi.hoisted(() => ({ hasActiveMix: () => false }));
vi.mock("../mix/mix.service", () => ({
  MixService: class {
    hasActiveMix = mixMock.hasActiveMix;
  },
}));

/** mock vod-store：记录 createVodSource 调用，供断言（vod 不建房） */
const vodStore = vi.hoisted(() => ({
  createCalls: [] as Array<Record<string, unknown>>,
  createVodSource: vi.fn(async (input: Record<string, unknown>) => {
    vodStore.createCalls.push(input);
    return { id: `vod_${vodStore.createCalls.length}`, ...input };
  }),
}));
vi.mock("../vod/vod-store", () => ({
  createVodSource: vodStore.createVodSource,
}));

import { ContentImportService, classifyKind, classifyUrl, defaultContentSubName, localSubUrlFor, nameFromUrl, parseContentFiles } from "./content-import.service";
import { TvboxService } from "../tvbox/tvbox.service";

/** 构造 multer 内存文件对象 */
function upFile(text: string, name = "streams.txt") {
  return { originalname: name, mimetype: "text/plain", size: Buffer.byteLength(text), buffer: Buffer.from(text, "utf8") };
}
function upJson(text: string, name = "results.json") {
  return { originalname: name, mimetype: "application/json", size: Buffer.byteLength(text), buffer: Buffer.from(text, "utf8") };
}

function newService(): ContentImportService {
  return new ContentImportService(new TvboxService(mixMock as never));
}

beforeEach(() => {
  genCounter.n = 0;
  probe.calls = [];
  db.state.existingRedirectRooms = [];
  db.state.contentTags = [];
  vodStore.createCalls = [];
  vi.clearAllMocks();
});

describe("kind 归类（纯函数）", () => {
  it("auto：按扩展名猜 — .m3u8/.flv→live，.mp4/.mkv→vod", () => {
    expect(classifyKind("auto", "https://x.com/live/a.m3u8")).toBe("live");
    expect(classifyKind("auto", "https://x.com/live/a.flv")).toBe("live");
    expect(classifyKind("auto", "https://x.com/movie/a.mp4")).toBe("vod");
    expect(classifyKind("auto", "https://x.com/movie/a.mkv")).toBe("vod");
    expect(classifyKind("auto", "https://x.com/movie/a.avi")).toBe("vod");
  });

  it("auto：无扩展名 url → live（TVBox 直播源地址常无扩展名）", () => {
    expect(classifyUrl("https://x.com/live/stream")).toBe("live");
    expect(classifyUrl("https://x.com/live?id=1")).toBe("live");
  });

  it("显式 live/vod 覆盖 auto 猜测", () => {
    expect(classifyKind("live", "https://x.com/movie/a.mp4")).toBe("live");
    expect(classifyKind("vod", "https://x.com/live/a.m3u8")).toBe("vod");
  });

  it("query/hash 不干扰扩展名判定", () => {
    expect(classifyUrl("https://x.com/a.m3u8?token=1#frag")).toBe("live");
    expect(classifyUrl("https://x.com/a.mp4?token=1#frag")).toBe("vod");
  });
});

describe("名称与订阅名（纯函数）", () => {
  it("nameFromUrl：路径末段剥扩展名 → 域名 → 第N行", () => {
    expect(nameFromUrl("https://x.com/live/cctv5.m3u8")).toBe("cctv5");
    expect(nameFromUrl("https://no.path.example/")).toBe("no.path.example");
    expect(nameFromUrl("bad url", 3)).toBe("第3行");
  });

  it("defaultContentSubName：去路径去 .txt/.json，空回退固定名", () => {
    expect(defaultContentSubName("我的清单.txt")).toBe("我的清单");
    expect(defaultContentSubName("/tmp/abc.json")).toBe("abc");
    expect(defaultContentSubName(undefined)).toBe("上传导入");
  });

  it("localSubUrlFor：local://<文件名> 哨兵", () => {
    expect(localSubUrlFor("综合频道.txt")).toBe("local://综合频道.txt");
    expect(localSubUrlFor(undefined)).toBe("local://upload");
  });
});

describe("parseContentFiles：txt 多格式 + json 存活过滤", () => {
  it("txt：TVBox「分类,#genre#」+「名称,url」解析", () => {
    const txt = `综合频道,#genre#\n央视一套,http://a.example.com/cctv1.m3u8\n体育频道,#genre#\n五星体育,http://b.example.com/sport.flv`;
    const files = parseContentFiles([upFile(txt, "tvbox.txt")]);
    expect(files).toHaveLength(2);
    expect(files[0]).toMatchObject({ name: "央视一套", url: "http://a.example.com/cctv1.m3u8", genre: "综合频道", fromJson: false });
    expect(files[1]).toMatchObject({ name: "五星体育", url: "http://b.example.com/sport.flv", genre: "体育频道", fromJson: false });
  });

  it("txt：m3u #EXTINF 与纯 URL 行混排", () => {
    const txt = `#EXTM3U\n#EXTINF:-1 group-title="g",测试台\nhttp://a.example.com/live.ts\nhttp://bare.example.com/cctv2.flv`;
    const files = parseContentFiles([upFile(txt, "mix.m3u")]);
    expect(files).toHaveLength(2);
    expect(files[0]).toMatchObject({ name: "测试台", url: "http://a.example.com/live.ts" });
    // 纯 URL 行：路径末段命名
    expect(files[1].url).toBe("http://bare.example.com/cctv2.flv");
    expect(files[1].name).toBe("cctv2");
  });

  it("json：测活 results.json 存活过滤（死链被解析层滤除）", () => {
    const json = JSON.stringify({
      "http://ok.example.com/live.m3u8": { kind: "m3u8", verdict: "LIVE_PLAYABLE" },
      "http://dead.example.com/gone.m3u8": { kind: "dead" },
    });
    const files = parseContentFiles([upJson(json, "iptv_results.json")]);
    expect(files).toHaveLength(1);
    expect(files[0]).toMatchObject({ name: "live", url: "http://ok.example.com/live.m3u8", fromJson: true });
  });

  it("混合上传：txt + json 一起解析（来源标记正确区分）", () => {
    const txt = `台A,http://x.example.com/a.m3u8`;
    const json = JSON.stringify({
      "http://y.example.com/b.flv": { kind: "flv", verdict: "LIVE_PLAYABLE" },
    });
    const files = parseContentFiles([upFile(txt, "list.txt"), upJson(json, "probe.json")]);
    expect(files).toHaveLength(2);
    const fromTxt = files.filter((f) => !f.fromJson);
    const fromJson = files.filter((f) => f.fromJson);
    expect(fromTxt).toHaveLength(1);
    expect(fromJson).toHaveLength(1);
    expect(fromJson[0].url).toBe("http://y.example.com/b.flv");
  });

  it("坏 json 跳过不阻断整体（其他文件仍解析）", () => {
    const files = parseContentFiles([upJson("{oops", "bad.json"), upFile("台A,http://x.example.com/a.m3u8", "ok.txt")]);
    expect(files).toHaveLength(1);
    expect(files[0].url).toBe("http://x.example.com/a.m3u8");
  });
});

describe("ContentImportService.importContent：链路", () => {
  it("txt live 导入：解析→探活→去重→建 redirect 房（归精彩直播）→自动建订阅", async () => {
    const txt = `综合,#genre#\n台A,http://x.example.com/a.m3u8\n台B,http://x.example.com/b.flv`;
    const r = await newService().importContent("admin1", {
      files: [upFile(txt, "综合清单.txt")],
    });
    expect(r.kind).toBe("live");
    expect(r.imported).toBe(2);
    expect(r.vodImported).toBe(0);
    expect(r.dead).toBe(0);
    // 探活调用两次
    expect(probe.calls).toEqual(["http://x.example.com/a.m3u8", "http://x.example.com/b.flv"]);
    // 建 redirect 房 ×2，归「精彩直播」（统一上传归类分区）
    expect(roomStore.createRedirectRoom).toHaveBeenCalledTimes(2);
    expect(roomStore.createRedirectRoom.mock.calls[0][0].category).toBe("精彩直播");
    expect(roomStore.createRedirectRoom.mock.calls[1][0].category).toBe("精彩直播");
    // 自动建订阅（用户拍板）：name + local://首文件名，channelCount=导入数
    expect(tvboxStore.createTvboxSub).toHaveBeenCalledWith(
      expect.objectContaining({ name: "综合清单", subUrl: "local://综合清单.txt", channelCount: 2 }),
    );
    expect(r.subscription.channelCount).toBe(2);
  });

  it("json 导入：存活条目经统一探活后走管道（json 层已滤死链 + 探活验证）", async () => {
    const json = JSON.stringify({
      "http://ok.example.com/live.m3u8": { kind: "m3u8", verdict: "LIVE_PLAYABLE" },
    });
    const r = await newService().importContent("admin1", { files: [upJson(json, "测活.json")] });
    expect(r.imported).toBe(1);
    expect(r.dead).toBe(0);
    // json 存活条目也过一遍内置探活（与 json-import 原管道预检同语义）
    expect(probe.calls).toEqual(["http://ok.example.com/live.m3u8"]);
    expect(roomStore.createRedirectRoom).toHaveBeenCalledTimes(1);
    expect(tvboxStore.createTvboxSub).toHaveBeenCalledWith(
      expect.objectContaining({ name: "测活", subUrl: "local://测活.json", channelCount: 1 }),
    );
  });

  it("kind=vod：.mp4 直链写 vod_sources，不建 redirect 房；自动建订阅（vod-only 补登记）", async () => {
    const txt = `电影A,http://x.example.com/movie/a.mp4\n电影B,http://x.example.com/movie/b.mkv`;
    const r = await newService().importContent("admin1", {
      files: [upFile(txt, "点播清单.txt")],
      kind: "vod",
    });
    expect(r.kind).toBe("vod");
    expect(r.vodImported).toBe(2);
    expect(r.imported).toBe(0);
    expect(roomStore.createRedirectRoom).not.toHaveBeenCalled();
    expect(vodStore.createVodSource).toHaveBeenCalledTimes(2);
    // vod-only：手动补登记订阅（tvbox-sub-store.createTvboxSub）
    expect(tvboxStore.createTvboxSub).toHaveBeenCalledWith(
      expect.objectContaining({ name: "点播清单", subUrl: "local://点播清单.txt", channelCount: 2 }),
    );
    expect(r.subscription.channelCount).toBe(2);
  });

  it("混合 kind：auto 归类后 live 建房 + vod 写点播（同一文件里 mp4 + m3u8 分流）", async () => {
    const txt = `直播台,http://x.example.com/live/a.m3u8\n电影,http://x.example.com/movie/a.mp4`;
    const r = await newService().importContent("admin1", { files: [upFile(txt)] });
    expect(r.imported).toBe(1); // live → 建房
    expect(r.vodImported).toBe(1); // vod → 写点播源
    expect(roomStore.createRedirectRoom).toHaveBeenCalledTimes(1);
    expect(vodStore.createVodSource).toHaveBeenCalledTimes(1);
    // 订阅 channelCount = live 建房数 + vod 数
    expect(r.subscription.channelCount).toBe(2);
  });

  it("探活失败跳过（dead 计数）；全 dead → 取消导入", async () => {
    const txt = `台A,http://ok.example.com/a.m3u8\n台B,http://dead.example.com/b.flv`;
    const r = await newService().importContent("admin1", { files: [upFile(txt)] });
    expect(r.imported).toBe(1);
    expect(r.dead).toBe(1);
    expect(roomStore.createRedirectRoom).toHaveBeenCalledTimes(1);

    // 清空 mock 后测全 dead 场景（不残留上一个子场景的建房调用）
    vi.clearAllMocks();
    const allDead = `台X,http://dead1.example.com/x.m3u8\n台Y,http://dead2.example.com/y.flv`;
    await expect(
      newService().importContent("admin1", { files: [upFile(allDead)] }),
    ).rejects.toMatchObject({ code: ErrorCode.INVALID_AMOUNT, message: /全部 2 条频道探活失败/ });
    expect(roomStore.createRedirectRoom).not.toHaveBeenCalled();
    expect(tvboxStore.createTvboxSub).not.toHaveBeenCalled();
  });

  it("跨订阅去重：与库内 redirect 房同归一名同址 → duplicated，不建新房", async () => {
    db.state.existingRedirectRooms = [
      { title: "台A", playback_url: "http://x.example.com/a.m3u8" },
    ];
    const txt = `台A,http://x.example.com/a.m3u8`;
    const r = await newService().importContent("admin1", { files: [upFile(txt)] });
    expect(r.duplicated).toBe(1);
    expect(r.imported).toBe(0);
    expect(roomStore.createRedirectRoom).not.toHaveBeenCalled();
  });

  it("标签绑定：tagIds 按房间 id 写 tvbox_channel 映射（自动归类标签随房绑定）", async () => {
    const txt = `台A,http://x.example.com/a.m3u8`;
    await newService().importContent("admin1", { files: [upFile(txt)], tagIds: ["tag_sports"] });
    // 手动 tag_sports + 自动归类（「台A」无关键词命中 → 其他 → id 按名派生 tag_其他）
    expect(db.state.contentTags).toEqual([
      { content_type: "tvbox_channel", content_id: roomStore.createRedirectRoom.mock.calls[0][0].id, tag_id: "tag_sports" },
      { content_type: "tvbox_channel", content_id: roomStore.createRedirectRoom.mock.calls[0][0].id, tag_id: "tag_其他" },
    ]);
  });

  it("缺文件 / 超 4 个文件 → 400", async () => {
    const svc = newService();
    await expect(svc.importContent("admin1", { files: [undefined] })).rejects.toMatchObject({
      message: /缺少导入文件/,
    });
    const five = [upFile("a,http://x.com/a.m3u8", "1.txt"), upFile("b,http://x.com/b.m3u8", "2.txt"), upFile("c,http://x.com/c.m3u8", "3.txt"), upFile("d,http://x.com/d.m3u8", "4.txt"), upFile("e,http://x.com/e.m3u8", "5.txt")];
    await expect(svc.importContent("admin1", { files: five })).rejects.toMatchObject({
      message: /一次最多导入 4 个文件/,
    });
  });

  it("解析不出任何频道（空 txt / 全坏 json）→ 业务错误取消导入", async () => {
    const svc = newService();
    await expect(svc.importContent("admin1", { files: [upFile("##注释行\n#EXTM3U\n", "空.txt")] })).rejects.toMatchObject({
      code: ErrorCode.INVALID_AMOUNT,
      message: /解析不出任何频道/,
    });
    await expect(svc.importContent("admin1", { files: [upJson("{bad json", "坏.json")] })).rejects.toMatchObject({
      code: ErrorCode.INVALID_AMOUNT,
    });
  });
});
