import { beforeEach, describe, expect, it, vi } from "vitest";
import { ErrorCode } from "@starlive/shared";

/**
 * 本地 txt 文件导入（TVBox txt / m3u / 纯 URL 行）单测：mock 全局 fetch 与全部存储，
 * 不打真网不落库。覆盖：
 * - 解析：TVBox txt 三行格式（分类/名称/url）、genre 拼接防重名、m3u 混合（EXTINF+URL 行对）、
 *   纯 URL 行（路径末段→域名→行号兜底命名）、多候选取第一个、BOM 容错
 * - 探活：内置 probePlayable 逐条验活只留存活（mock 桩按 URL 关键字判死）、
 *   全挂 → 取消导入不写库、并发与 5s 超时参数传递
 * - 管道：skipProbe（不重复预检）→ 去重 → 建房+绑标签+登记订阅、超上限 400
 * - external 版：逐条结果（成功带 sourceId/roomId，失败带 error 不中断）、50 条上限
 */
const db = vi.hoisted(() => {
  const state = {
    existingRedirectRooms: [] as Array<{ title: string; playback_url: string | null }>,
    contentTags: [] as Array<{ content_type: string; content_id: string; tag_id: string }>,
  };
  const q = vi.fn(async (sql: string) => {
    const s = String(sql).replace(/\s+/g, " ");
    if (s.includes("FROM rooms WHERE room_type = 'redirect'")) {
      return state.existingRedirectRooms;
    }
    return [];
  });
  const q1 = vi.fn(async (sql: string, params: unknown[] = []) => {
    const s = String(sql).replace(/\s+/g, " ");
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

/** 探测桩：URL 含 dead → false，其余 true；记录每次探测的 URL 与超时参数 */
const probe = vi.hoisted(() => ({ calls: [] as string[], lastTimeout: undefined as number | undefined }));
vi.mock("../rooms/room-health.service", () => ({
  probePlayable: vi.fn(async (url: string, timeoutMs?: number) => {
    probe.calls.push(url);
    probe.lastTimeout = timeoutMs;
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
  applyGenrePrefix,
  dedupeByUrl,
  defaultTxtSubName,
  nameFromBareUrl,
  parseTvboxTxt,
  probeTxtEntries,
  TxtImportService,
  txtSubUrl,
} from "./txt-import.service";
import { TvboxService } from "./tvbox.service";
import { ExternalTxtImportService } from "../external/external-txt-import.service";

/** 构造 multer 内存文件对象 */
function upFile(text: string, name = "sources.txt") {
  return { originalname: name, mimetype: "text/plain", size: Buffer.byteLength(text), buffer: Buffer.from(text, "utf8") };
}

beforeEach(() => {
  genCounter.n = 0;
  probe.calls = [];
  probe.lastTimeout = undefined;
  db.state.existingRedirectRooms = [];
  db.state.contentTags = [];
  vi.clearAllMocks();
});

describe("parseTvboxTxt：三格式解析（纯函数）", () => {
  it("TVBox txt 三行格式：分类行 + 名称,url 频道行，分类随行切换", () => {
    const txt = [
      "央视频道,#genre#",
      "CCTV1,http://a.example.com/cctv1.m3u8",
      "CCTV5,http://a.example.com/cctv5.m3u8",
      "卫视频道,#genre#",
      "湖南卫视,http://b.example.com/hntv.m3u8",
    ].join("\n");
    const r = parseTvboxTxt(txt);
    expect(r).toEqual([
      { name: "CCTV1", url: "http://a.example.com/cctv1.m3u8", genre: "央视频道" },
      { name: "CCTV5", url: "http://a.example.com/cctv5.m3u8", genre: "央视频道" },
      { name: "湖南卫视", url: "http://b.example.com/hntv.m3u8", genre: "卫视频道" },
    ]);
  });

  it("m3u 混合：#EXTINF 行取最后一个逗号后名称 + 下一行 URL；与 txt 行混排都能解析", () => {
    const txt = [
      "#EXTM3U",
      '#EXTINF:-1 tvg-logo="x.png" group-title="华语",东风卫视',
      "http://m.example.com/df.m3u8",
      "#EXTINF:-1,台湾台,中天新闻",
      "http://m.example.com/zhongtian.m3u8",
      "混合行,http://m.example.com/mixed.flv",
    ].join("\n");
    const r = parseTvboxTxt(txt);
    expect(r.map((e) => e.name)).toEqual(["东风卫视", "中天新闻", "混合行"]);
    expect(r.map((e) => e.url)).toEqual([
      "http://m.example.com/df.m3u8",
      "http://m.example.com/zhongtian.m3u8",
      "http://m.example.com/mixed.flv",
    ]);
  });

  it("纯 URL 行：无名称，路径末段剥扩展名 → 域名 → 第N行 兜底", () => {
    const txt = [
      "http://cdn.example.com/live/cctv1.m3u8",
      "http://no.path.example/",
      "not-a-url-line",
    ].join("\n");
    const r = parseTvboxTxt(txt);
    expect(r.map((e) => e.name)).toEqual(["cctv1", "no.path.example"]);
    expect(nameFromBareUrl("http://x.example/a/b.ts?token=1", 9)).toBe("b");
    expect(nameFromBareUrl("::garbage::", 9)).toBe("第9行");
  });

  it("多候选取第一个 url；BOM 容错；坏行跳过不阻断", () => {
    const txt = `\uFEFF多候选,http://a.example.com/1.m3u8#http://b.example.com/2.m3u8\n坏行,abc\n`;
    const r = parseTvboxTxt(txt);
    expect(r).toEqual([{ name: "多候选", url: "http://a.example.com/1.m3u8", genre: "" }]);
  });

  it("genre 拼接：applyGenrePrefix 有分类拼「genre-name」，无分类保持原名", () => {
    expect(
      applyGenrePrefix([
        { name: "CCTV1", url: "http://a/1", genre: "央视频道" },
        { name: "裸台", url: "http://a/2", genre: "" },
      ]),
    ).toEqual([
      { name: "央视频道-CCTV1", url: "http://a/1" },
      { name: "裸台", url: "http://a/2" },
    ]);
  });

  it("dedupeByUrl：不同名字、签名 query/大小写/末尾斜杠不同，视为同一路流只留首条", () => {
    const out = dedupeByUrl([
      { name: "甲台", url: "https://cdn.example.com/live/1.m3u8?sign=a" },
      { name: "乙台", url: "https://CDN.EXAMPLE.COM/live/1.m3u8/?sign=b" },
      { name: "丙台", url: "https://cdn.example.com/live/2.m3u8" },
      { name: "丁台", url: "https://cdn.example.com/live/2.m3u8?sign=c" },
    ]);
    expect(out).toEqual([
      { name: "甲台", url: "https://cdn.example.com/live/1.m3u8?sign=a" },
      { name: "丙台", url: "https://cdn.example.com/live/2.m3u8" },
    ]);
  });
});

describe("probeTxtEntries：内置探活", () => {
  it("逐条探活只留存活；超时参数透传（默认 5000/并发 8）", async () => {
    const chans = [
      { name: "a", url: "http://ok.example/1.m3u8" },
      { name: "b", url: "http://dead.example/2.m3u8" },
      { name: "c", url: "http://ok.example/3.flv" },
      { name: "d", url: "http://dead.example/4.flv" },
    ];
    const r = await probeTxtEntries(chans);
    expect(r.alive.map((c) => c.url)).toEqual(["http://ok.example/1.m3u8", "http://ok.example/3.flv"]);
    expect(r.dead.map((c) => c.url)).toEqual(["http://dead.example/2.m3u8", "http://dead.example/4.flv"]);
    expect(probe.lastTimeout).toBe(5000);
    expect(probe.calls).toHaveLength(4);
  });

  it("探活异常按死链处理（桩抛错不炸批次）", async () => {
    const spy = vi.spyOn(await import("../rooms/room-health.service"), "probePlayable");
    // 上面 spy 拿到的是 mock 后的引用；直接覆盖行为
    const { probePlayable } = await import("../rooms/room-health.service");
    (probePlayable as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => {
      throw new Error("boom");
    });
    const r = await probeTxtEntries([{ name: "x", url: "http://ok.example/x.m3u8" }]);
    expect(r.alive).toEqual([]);
    expect(r.dead).toHaveLength(1);
    spy.mockRestore();
  });
});

describe("TxtImportService：解析 → 内置探活 → 管道（skipProbe/去重/建房/登记）", () => {
  function newService(): TxtImportService {
    return new TxtImportService(new TvboxService(mixMock as never));
  }

  it("TVBox txt 全链路：解析 3 条 → 探活过滤死链 → 建房+绑标签+登记订阅，响应含 parsed/alive/dead", async () => {
    const txt = [
      "央视频道,#genre#",
      "CCTV1,http://ok.example.com/cctv1.m3u8",
      "CCTV5,http://dead.example.com/cctv5.m3u8",
      "卫视频道,#genre#",
      "湖南卫视,http://ok.example.com/hntv.m3u8",
    ].join("\n");
    const r = await newService().importTxt("admin1", {
      files: [upFile(txt, "央视清单.txt")],
      name: "TXT 导入",
    });
    expect(r.format).toBe("txt");
    expect(r.parsed).toBe(3);
    expect(r.alive).toBe(2);
    expect(r.dead).toBe(1);
    expect(r.imported).toBe(2);
    expect(r.skipped).toBe(0);
    expect(r.duplicated).toBe(0);
    expect(r.channelCount).toBe(2);
    // skipProbe：探活只在 txt-import 内置做一遍（管道内不再重复预检）
    expect(probe.calls.sort()).toEqual([
      "http://dead.example.com/cctv5.m3u8",
      "http://ok.example.com/cctv1.m3u8",
      "http://ok.example.com/hntv.m3u8",
    ]);
    // genre 拼接防重名
    const titles = roomStore.createRedirectRoom.mock.calls.map((c) => c[0].title);
    expect(titles.sort()).toEqual(["卫视频道-湖南卫视", "央视频道-CCTV1"]);
    // 登记订阅：sub_url 用 local://<文件名> 哨兵，channelCount 只计入库频道
    expect(tvboxStore.createTvboxSub).toHaveBeenCalledWith(
      expect.objectContaining({ name: "TXT 导入", subUrl: "local://央视清单.txt", channelCount: 2 }),
    );
    expect(tvboxStore.bindSubRooms).toHaveBeenCalledTimes(1);
  });

  it("多文件导入：file 字段多个 txt 合并解析，同 URL 去重只探一次", async () => {
    const t1 = "分组A,#genre#\n台1,http://ok.example.com/1.m3u8";
    const t2 = "分组B,#genre#\n台1备,http://ok.example.com/1.m3u8\n台2,http://ok.example.com/2.m3u8";
    const r = await newService().importTxt("admin1", { files: [upFile(t1, "a.txt"), upFile(t2, "b.txt")] });
    expect(r.parsed).toBe(2); // 同 URL 去重后 2 条
    expect(r.imported).toBe(2);
    expect(probe.calls.filter((u) => u === "http://ok.example.com/1.m3u8")).toHaveLength(1);
    // 多文件合并解析（同格式去重合并 channels；配对文件用 originalname 匹配已入库 URL）
    expect(r.name).toBe("a"); // 缺省订阅名取第一个文件名去 .txt
    expect(defaultTxtSubName("我的清单.txt")).toBe("我的清单");
    expect(txtSubUrl(undefined)).toBe("local://upload.txt");
  });

  it("探活全挂 → 业务错误取消导入，不建房不登记订阅", async () => {
    const txt = [
      "分组,#genre#",
      "台1,http://dead.example.com/1.m3u8",
      "台2,http://dead.example.com/2.m3u8",
    ].join("\n");
    await expect(
      newService().importTxt("admin1", { files: [upFile(txt)] }),
    ).rejects.toMatchObject({ code: ErrorCode.INVALID_AMOUNT, message: /探活失败/ });
    expect(roomStore.createRedirectRoom).not.toHaveBeenCalled();
    expect(tvboxStore.createTvboxSub).not.toHaveBeenCalled();
  });

  it("跨订阅去重：与库内 redirect 房同归一名同址 → duplicated 不建新房", async () => {
    db.state.existingRedirectRooms = [
      { title: "央视频道-CCTV1", playback_url: "http://ok.example.com/cctv1.m3u8" },
    ];
    const txt = "央视频道,#genre#\nCCTV1,http://ok.example.com/cctv1.m3u8";
    const r = await newService().importTxt("admin1", { files: [upFile(txt)] });
    expect(r.duplicated).toBe(1);
    expect(r.imported).toBe(0);
    expect(roomStore.createRedirectRoom).not.toHaveBeenCalled();
    expect(tvboxStore.createTvboxSub).toHaveBeenCalledWith(
      expect.objectContaining({ channelCount: 0 }),
    );
  });

  it("标签绑定：tagIds 按房间 id 写 tvbox_channel 映射", async () => {
    const txt = "分组,#genre#\n台1,http://ok.example.com/1.m3u8";
    await newService().importTxt("admin1", { files: [upFile(txt)], tagIds: ["tag_sports"] });
    expect(db.state.contentTags).toEqual([
      {
        content_type: "tvbox_channel",
        content_id: roomStore.createRedirectRoom.mock.calls[0][0].id,
        tag_id: "tag_sports",
      },
    ]);
  });

  it("缺文件 / 解析不出频道 / 超上限 500 → 400/业务错误", async () => {
    const svc = newService();
    await expect(svc.importTxt("admin1", { files: [] })).rejects.toMatchObject({
      message: /缺少 txt 文件/,
    });
    await expect(
      svc.importTxt("admin1", { files: [upFile("垃圾文本\n没有url")] }),
    ).rejects.toMatchObject({ message: /解析不出任何频道/ });
    const many = Array.from(
      { length: 501 },
      (_, i) => `台${i},http://ok.example.com/${i}.m3u8`,
    ).join("\n");
    await expect(svc.importTxt("admin1", { files: [upFile(many, "big.txt")] })).rejects.toMatchObject({
      message: /超过单次上限/,
    });
  });
});

describe("ExternalTxtImportService：txt → 探活 → 逐条建源建房（external 版）", () => {
  function newService(): ExternalTxtImportService {
    return new ExternalTxtImportService();
  }

  function fakeExternal(added: Array<{ name: string }> = []): {
    external: ExternalService;
    created: { name: string; sourceUrl: string }[];
  } {
    const created: { name: string; sourceUrl: string }[] = [];
    const external = {
      create: vi.fn(async (_userId: string, input: { name: string; sourceUrl: string }) => {
        created.push({ name: input.name, sourceUrl: input.sourceUrl });
        added.push(input);
        return {
          id: `src_${created.length}`,
          roomId: `room_${created.length}`,
          sourceUrl: input.sourceUrl,
          consent: true,
          status: "pulling" as const,
          createdBy: "u1",
          createdAt: 1,
          playbackUrl: `/hls/ext_src_${created.length}/index.m3u8`,
        };
      }),
    } as unknown as ExternalService;
    return { external, created };
  }

  it("逐条建源：存活源全部 create 成功，返回逐条结果带 sourceId/roomId", async () => {
    const txt = [
      "分组,#genre#",
      "台1,http://ok.example.com/1.m3u8",
      "台2,http://ok.example.com/2.flv",
    ].join("\n");
    const { external, created } = fakeExternal();
    const r = await newService().importTxt("u1", external, { files: [upFile(txt)] });
    expect(r.format).toBe("txt");
    expect(r.parsed).toBe(2);
    expect(r.alive).toBe(2);
    expect(r.dead).toBe(0);
    expect(r.imported).toBe(2);
    expect(r.results).toEqual([
      { name: "分组-台1", url: "http://ok.example.com/1.m3u8", ok: true, sourceId: "src_1", roomId: "room_1" },
      { name: "分组-台2", url: "http://ok.example.com/2.flv", ok: true, sourceId: "src_2", roomId: "room_2" },
    ]);
    expect(created.map((c) => c.sourceUrl)).toEqual([
      "http://ok.example.com/1.m3u8",
      "http://ok.example.com/2.flv",
    ]);
  });

  it("单条失败不中断：create 抛错 → 该条 ok=false 带 error，其余照常入库", async () => {
    const txt = [
      "分组,#genre#",
      "好台,http://ok.example.com/good.m3u8",
      "坏台,http://resolve-fail.example.com/bad.m3u8",
    ].join("\n");
    const { external } = fakeExternal();
    (external.create as ReturnType<typeof vi.fn>).mockImplementation(
      async (_uid: string, input: { name: string; sourceUrl: string }) => {
        if (input.sourceUrl.includes("resolve-fail")) {
          throw new Error("源无法访问，已取消添加");
        }
        return {
          id: "src_x",
          roomId: "room_x",
          sourceUrl: input.sourceUrl,
          consent: true,
          status: "pulling" as const,
          createdBy: "u1",
          createdAt: 1,
          playbackUrl: "/hls/ext_src_x/index.m3u8",
        };
      },
    );
    const r = await newService().importTxt("u1", external, { files: [upFile(txt)] });
    expect(r.imported).toBe(1);
    expect(r.results).toHaveLength(2);
    const bad = r.results.find((x) => !x.ok);
    expect(bad).toMatchObject({ name: "分组-坏台", ok: false });
    expect(bad?.error).toContain("源无法访问");
    expect(r.results.find((x) => x.ok)).toMatchObject({ sourceId: "src_x", roomId: "room_x" });
  });

  it("探活全挂 → 业务错误，未创建任何源；超过 50 条上限 → 400", async () => {
    const deadTxt = "分组,#genre#\n台1,http://dead.example.com/1.m3u8";
    const { external } = fakeExternal();
    await expect(
      newService().importTxt("u1", external, { files: [upFile(deadTxt)] }),
    ).rejects.toMatchObject({ code: ErrorCode.INVALID_AMOUNT, message: /探活失败/ });
    expect(external.create).not.toHaveBeenCalled();

    const many = Array.from(
      { length: 51 },
      (_, i) => `台${i},http://ok.example.com/${i}.m3u8`,
    ).join("\n");
    await expect(
      newService().importTxt("u1", external, { files: [upFile(many, "big.txt")] }),
    ).rejects.toMatchObject({ message: /超过单次上限/ });
    expect(external.create).not.toHaveBeenCalled();
  });

  it("缺文件 / 解析不出频道 → 400", async () => {
    const svc = newService();
    const { external } = fakeExternal();
    await expect(svc.importTxt("u1", external, { files: [] })).rejects.toMatchObject({
      message: /缺少 txt 文件/,
    });
    await expect(
      svc.importTxt("u1", external, { files: [upFile("没有地址的文本")] }),
    ).rejects.toMatchObject({ message: /解析不出任何频道/ });
  });
});
