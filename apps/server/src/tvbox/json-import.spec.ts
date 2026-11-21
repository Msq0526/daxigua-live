import { beforeEach, describe, expect, it, vi } from "vitest";
import { ErrorCode } from "@starlive/shared";

/**
 * 本地 JSON 文件导入（直播源测活输出）单测：mock 全局 fetch + 全部存储，不打真网不落库。
 * 覆盖：格式 A 解析（kind/verdict 存活过滤、URL 末段命名、域名兜底）、
 * 格式 B 解析（streams+results 成对、l1==='ok' 过滤、平台名-标题、重复地址去重、
 * 仅 results.json 域名命名）、全 dead → 空列表、坏 json → 400、
 * streams 缺 results → 400、service 链路（预检+去重+建房+绑标签+订阅登记）。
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
vi.mock("./tvbox-sub-store", () => tvboxStore);

const mixMock = vi.hoisted(() => ({ hasActiveMix: () => false }));
vi.mock("../mix/mix.service", () => ({
  MixService: class {
    hasActiveMix = mixMock.hasActiveMix;
  },
}));

import {
  defaultSubName,
  hostFromUrl,
  JsonImportService,
  localSubUrl,
  parseLivecheckJson,
  titleFromUrl,
} from "./json-import.service";
import { TvboxService } from "./tvbox.service";

/** 构造 multer 内存文件对象 */
function upFile(text: string, name = "results.json") {
  return { originalname: name, mimetype: "application/json", size: Buffer.byteLength(text), buffer: Buffer.from(text, "utf8") };
}

beforeEach(() => {
  genCounter.n = 0;
  probe.calls = [];
  db.state.existingRedirectRooms = [];
  db.state.contentTags = [];
  vi.clearAllMocks();
});

describe("parseLivecheckJson：格式探测与存活过滤（纯函数）", () => {
  it("格式 A：IPTV results.json — kind=m3u8 / verdict=LIVE_PLAYABLE 存活，dead 过滤", () => {
    const json = JSON.stringify({
      "http://a.example.com/bigtits.m3u8": { status: 0, kind: "dead", ctype: "", sniff: "" },
      "http://b.example.com/live.m3u8": {
        status: 200,
        kind: "m3u8",
        ctype: "application/vnd.apple.mpegurl",
        verdict: "LIVE_PLAYABLE",
        n_segments: 21,
      },
      "http://c.example.com/cuckold.m3u8": {
        status: 200,
        kind: "m3u8",
        verdict: "LIVE_PLAYABLE",
        type: "true_live",
        n_segments: 21,
      },
    });
    const r = parseLivecheckJson(json);
    expect(r.format).toBe("iptv_results");
    expect(r.channels.map((c) => c.url).sort()).toEqual([
      "http://b.example.com/live.m3u8",
      "http://c.example.com/cuckold.m3u8",
    ]);
  });

  it("格式 A 命名：URL 路径末段剥扩展名；无路径段回退域名", () => {
    expect(titleFromUrl("http://live.redtraffic.xyz/bigtits.m3u8")).toBe("bigtits");
    expect(titleFromUrl("http://cdn.example.com/live/cn/cctv5.flv")).toBe("cctv5");
    expect(titleFromUrl("http://no.path.example/")).toBe("no.path.example");
    const json = JSON.stringify({
      "http://live.redtraffic.xyz/bigtits.m3u8": { kind: "m3u8", verdict: "LIVE_PLAYABLE" },
      "http://no.path.example/": { kind: "m3u8", verdict: "LIVE_PLAYABLE" },
    });
    const r = parseLivecheckJson(json);
    expect(r.channels.map((c) => c.name)).toEqual(["bigtits", "no.path.example"]);
  });

  it("格式 B 成对：streams.json+results.json — l1==='ok' 过滤 + 平台名-标题 + 重复地址去重", () => {
    const streams = JSON.stringify({
      platforms: [{ code: "kawayi", name: "卡哇伊" }],
      streams: [
        {
          title: "芋泥波^^",
          address: "http://x.example.com/live/cx_1.flv",
          platform: "卡哇伊",
          code: "kawayi",
        },
        {
          title: "换名同址（应去重）",
          address: "http://x.example.com/live/cx_1.flv",
          platform: "卡哇伊",
          code: "kawayi",
        },
        { title: "死链台", address: "http://dead.example.com/live/cx_2.flv", platform: "卡哇伊" },
        { title: "无 results 记录（按死链处理）", address: "http://y.example.com/live/cx_3.flv" },
      ],
    });
    const results = JSON.stringify({
      "http://x.example.com/live/cx_1.flv": { l1: "ok", bytes: 2900480, rate_mbps: 4.64 },
      "http://dead.example.com/live/cx_2.flv": { l1: "err", bytes: 100 },
    });
    const r = parseLivecheckJson(streams, results);
    expect(r.format).toBe("streams_full");
    expect(r.channels).toEqual([
      { name: "卡哇伊-芋泥波^^", url: "http://x.example.com/live/cx_1.flv" },
    ]);
  });

  it("格式 B 仅 results.json（缺 streams）：存活过滤 + 名称用域名", () => {
    const results = JSON.stringify({
      "http://01apoiloveajetkala.htadim.com/live/cx_385515.flv": { l1: "ok", bytes: 2900480 },
      "http://dead.host.example/live/cx_2.flv": { l1: "err", bytes: 1 },
    });
    const r = parseLivecheckJson(results);
    expect(r.format).toBe("streams_results_only");
    expect(r.channels).toEqual([
      { name: "01apoiloveajetkala.htadim.com", url: "http://01apoiloveajetkala.htadim.com/live/cx_385515.flv" },
    ]);
    expect(hostFromUrl("http://a.b.example/x.flv")).toBe("a.b.example");
  });

  it("全 dead → 存活列表为空（service 层转业务错误取消导入）", () => {
    const json = JSON.stringify({
      "http://d1.example.com/a.m3u8": { kind: "dead" },
      "http://d2.example.com/b.m3u8": { kind: "dead", verdict: "DEAD" },
    });
    const r = parseLivecheckJson(json);
    expect(r.channels).toEqual([]);
    const streamsOnly = JSON.stringify({
      "http://d3.example.com/c.flv": { l1: "err" },
    });
    expect(parseLivecheckJson(streamsOnly).channels).toEqual([]);
  });

  it("坏 JSON → 400（BadRequestException）；顶层非对象同样 400", () => {
    expect(() => parseLivecheckJson("{not valid json")).toThrow(/不是有效的 JSON/);
    expect(() => parseLivecheckJson("[1,2,3]")).toThrow(/顶层必须是对象/);
  });

  it("无法识别的结构 → 400 提示两种支持的格式", () => {
    expect(() => parseLivecheckJson(JSON.stringify({ foo: "bar", n: 1 }))).toThrow(
      /JSON 结构无法识别/,
    );
  });

  it("streams.json 单传（无 results）→ 放宽为全部候选走预检（不再 400）", () => {
    const streams = JSON.stringify({
      platforms: [],
      streams: [{ title: "t", address: "http://x.example.com/a.flv" }],
    });
    const r = parseLivecheckJson(streams);
    expect(r.format).toBe("streams_full");
    expect(r.channels).toHaveLength(1);
    expect(r.channels[0].url).toBe("http://x.example.com/a.flv");
  });
});

describe("JsonImportService：解析 → 管道（预检/去重/建房/绑标签/登记）", () => {
  function newService(): JsonImportService {
    return new JsonImportService(new TvboxService(mixMock as never));
  }

  it("格式 A 链路：存活条目逐条预检（死链已由解析层过滤，skipped 只计预检失败）→ 建房+登记订阅", async () => {
    // 注意口径：格式 A 的死链在【解析层】就被过滤（isAliveIptv），到预检环节只剩存活候选；
    // skipped>0 只会出现在「测活后源又挂了」的情况 → 这里用 dead URL 模拟该场景
    const json = JSON.stringify({
      "https://ok1.example.com/a.m3u8": { kind: "m3u8", verdict: "LIVE_PLAYABLE", n_segments: 21 },
      "https://ok2.example.com/c.m3u8": { kind: "m3u8", verdict: "LIVE_PLAYABLE", n_segments: 3 },
    });
    const svc = newService();
    const r = await svc.importJson("admin1", {
      file: upFile(json, "iptv_results.json"),
      name: "IPTV 测活",
    });
    expect(r.imported).toBe(2);
    expect(r.skipped).toBe(0);
    expect(r.duplicated).toBe(0);
    expect(r.channelCount).toBe(2);
    expect(r.name).toBe("IPTV 测活");
    expect(r.format).toBe("iptv_results");
    expect(probe.calls.sort()).toEqual(["https://ok1.example.com/a.m3u8", "https://ok2.example.com/c.m3u8"]);
    expect(roomStore.createRedirectRoom).toHaveBeenCalledTimes(2);
    // 登记订阅：sub_url 用 local://<文件名> 哨兵（NOT NULL 列），channelCount 只计入库频道
    expect(tvboxStore.createTvboxSub).toHaveBeenCalledWith(
      expect.objectContaining({ name: "IPTV 测活", subUrl: "local://iptv_results.json", channelCount: 2 }),
    );
    expect(tvboxStore.bindSubRooms).toHaveBeenCalledTimes(1);
  });

  it("预检兜底：测活之后源又挂了 → 预检跳过不入库，计入 skipped", async () => {
    const json = JSON.stringify({
      "https://ok.example.com/live.m3u8": { kind: "m3u8", verdict: "LIVE_PLAYABLE" },
      "https://dead.example.com/gone.m3u8": { kind: "m3u8", verdict: "LIVE_PLAYABLE" }, // 测活存活但现在已挂
    });
    const r = await newService().importJson("admin1", { file: upFile(json) });
    expect(r.imported).toBe(1);
    expect(r.skipped).toBe(1);
    expect(roomStore.createRedirectRoom).toHaveBeenCalledTimes(1);
    expect(roomStore.createRedirectRoom.mock.calls[0][0].title).toBe("live");
  });

  it("跨订阅去重：与库内 redirect 房同归一名同址 → duplicated，不建新房", async () => {
    // 格式 A 名称 = URL 路径末段：库内房 title 'bigtits' ↔ 上传 JSON 同名同址
    db.state.existingRedirectRooms = [
      { title: "bigtits", playback_url: "https://ok1.example.com/bigtits.m3u8" },
    ];
    const json = JSON.stringify({
      "https://ok1.example.com/bigtits.m3u8": { kind: "m3u8", verdict: "LIVE_PLAYABLE" },
    });
    const r = await newService().importJson("admin1", { file: upFile(json) });
    expect(r.duplicated).toBe(1);
    expect(r.imported).toBe(0);
    expect(roomStore.createRedirectRoom).not.toHaveBeenCalled();
    // 全部重复也照常登记订阅行（channelCount=0），与订阅导入口径一致
    expect(tvboxStore.createTvboxSub).toHaveBeenCalledWith(
      expect.objectContaining({ channelCount: 0 }),
    );
  });

  it("标签绑定：tagIds 按房间 id 写 tvbox_channel 映射", async () => {
    const json = JSON.stringify({
      "https://ok.example.com/a.m3u8": { kind: "m3u8", verdict: "LIVE_PLAYABLE" },
    });
    // db.q1 工厂已放行 getTagById（FROM tags WHERE id = ?）→ addContentTag 落映射
    await newService().importJson("admin1", {
      file: upFile(json),
      tagIds: ["tag_sports"],
    });
    expect(db.state.contentTags).toEqual([
      { content_type: "tvbox_channel", content_id: roomStore.createRedirectRoom.mock.calls[0][0].id, tag_id: "tag_sports" },
    ]);
  });

  it("全 dead JSON → 业务错误取消导入，不建房不登记订阅", async () => {
    const json = JSON.stringify({
      "https://dead1.example.com/a.m3u8": { kind: "dead" },
      "https://dead2.example.com/b.m3u8": { kind: "dead", verdict: "TIMEOUT" },
    });
    await expect(
      newService().importJson("admin1", { file: upFile(json) }),
    ).rejects.toMatchObject({ code: ErrorCode.INVALID_AMOUNT, message: /没有存活源/ });
    expect(roomStore.createRedirectRoom).not.toHaveBeenCalled();
    expect(tvboxStore.createTvboxSub).not.toHaveBeenCalled();
  });

  it("坏 JSON / 缺文件 → 400；缺 name 时订阅名取文件名去 .json；B 成对走通", async () => {
    const svc = newService();
    await expect(
      svc.importJson("admin1", { file: upFile("{oops") }),
    ).rejects.toMatchObject({ message: /不是有效的 JSON/ });
    await expect(svc.importJson("admin1", { file: undefined })).rejects.toMatchObject({
      message: /缺少 JSON 文件/,
    });

    // 缺 name → 文件名兜底（此时无任何探测发生）
    const ok = JSON.stringify({
      "https://ok.example.com/a.m3u8": { kind: "m3u8", verdict: "LIVE_PLAYABLE" },
    });
    const r = await svc.importJson("admin1", { file: upFile(ok, "我的测活.json") });
    expect(r.name).toBe("我的测活");
    expect(defaultSubName("我的测活.json")).toBe("我的测活");
    expect(localSubUrl(undefined)).toBe("local://upload.json");
    expect(probe.calls).toEqual(["https://ok.example.com/a.m3u8"]);

    // B 成对：file=streams.json + results=results.json → 走通；探测仅发生在新增的存活条目上
    probe.calls = [];
    const streams = JSON.stringify({
      platforms: [{ code: "mihu", name: "咪狐" }],
      streams: [
        { title: "小花", address: "https://s.example.com/live/1.flv", platform: "咪狐", code: "mihu" },
        { title: "死链", address: "https://dead.example.com/live/2.flv", platform: "咪狐" },
      ],
    });
    const results = JSON.stringify({
      "https://s.example.com/live/1.flv": { l1: "ok", bytes: 1024000, rate_mbps: 5.1 },
      "https://dead.example.com/live/2.flv": { l1: "timeout", bytes: 0 },
    });
    const rb = await svc.importJson("admin1", {
      file: upFile(streams, "streams.json"),
      resultsFile: upFile(results, "results.json"),
    });
    expect(rb.format).toBe("streams_full");
    expect(rb.imported).toBe(1);
    expect(rb.skipped).toBe(0); // 测活 ok 的源预检也通过；死链已由解析层过滤
    expect(probe.calls).toEqual(["https://s.example.com/live/1.flv"]);
    // 同一测试内第二次导入：取最后一次建房调用（第一次导入 ok.json 的房在 calls[0]）
    expect(roomStore.createRedirectRoom.mock.calls.at(-1)![0].title).toBe("咪狐-小花");
  });
});
