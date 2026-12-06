import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * 源目录里的文件 → 频道清单（source-file.ts）：
 * - 格式自动识别：TVBox txt / M3U / config.json / 测活 JSON；HLS 流自身的索引、乱码都识别不出
 * - 订阅链接展开：.txt / .m3u 结尾的地址走导入管道已有的展开；单独一行的其它地址先当清单试拉一次
 * - 直播 / 点播分开、按地址去重、截到单源上限
 * - 文件名约定：隐藏文件和说明文档不读、_ 开头是暂停、订阅名取文件名
 * 不打真网：需要联网的地方全部注入桩或替换全局 fetch。
 */
const db = vi.hoisted(() => ({
  q: vi.fn(async () => []),
  q1: vi.fn(async () => null),
  exec: vi.fn(async () => ({ affectedRows: 1 })),
}));
vi.mock("../common/mysql", () => db);
vi.mock("../common/audit", () => ({
  genId: (p: string) => `${p}x`,
  writeAdminAuditLog: vi.fn(async () => undefined),
}));
vi.mock("../common/room-store", () => ({
  createRedirectRoom: vi.fn(async () => undefined),
  deleteRoomsBatch: vi.fn(async () => undefined),
  getRoom: vi.fn(async () => null),
  setRoomStatus: vi.fn(async () => undefined),
}));
vi.mock("../rooms/room-health.service", () => ({
  probePlayable: vi.fn(async () => true),
  PROBE_UA: "test-ua",
}));

import {
  displayNameOf,
  isPausedSourceFile,
  isSourceFile,
  parseSourceText,
  resolveSourceFile,
  sourceDisplayName,
  sourceFileKey,
  SOURCE_MAX_CHANNELS,
  type SourceEntry,
} from "./source-file";

/** 不展开任何订阅行的桩：原样当直链 */
const noExpand = async (entries: SourceEntry[]) => ({
  direct: entries,
  expanded: [],
  subExpanded: 0,
  subFailed: [],
  nestedSkipped: 0,
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("parseSourceText：格式自动识别（纯函数）", () => {
  it("TVBox txt：分组行之后的频道带分组", () => {
    const r = parseSourceText(
      "\uFEFF央视频道,#genre#\nCCTV1,http://a/1.m3u8\n卫视频道,#genre#\n湖南卫视,http://b/2.flv\n",
    );
    expect(r.format).toBe("txt");
    expect(r.entries).toEqual([
      { name: "CCTV1", url: "http://a/1.m3u8", genre: "央视频道" },
      { name: "湖南卫视", url: "http://b/2.flv", genre: "卫视频道" },
    ]);
  });

  it("M3U：名称取最后一个逗号之后，分组取 group-title", () => {
    const r = parseSourceText('#EXTM3U\n#EXTINF:-1 tvg-id="x" group-title="News",CCTV13\nhttp://a/13.m3u8\n');
    expect(r.format).toBe("m3u");
    expect(r.entries).toEqual([{ name: "CCTV13", url: "http://a/13.m3u8", genre: "News" }]);
  });

  it("TVBox config.json", () => {
    const r = parseSourceText(JSON.stringify({ lives: [{ name: "直播", urls: ["CCTV1,http://a/1.m3u8", "http://a/2.flv"] }] }));
    expect(r.format).toBe("config_json");
    expect(r.entries).toEqual([
      { name: "CCTV1", url: "http://a/1.m3u8", genre: "" },
      { name: "直播", url: "http://a/2.flv", genre: "" },
    ]);
  });

  it("测活 JSON：results.json（url → 探测结果）", () => {
    const r = parseSourceText(
      JSON.stringify({ "http://a/live.m3u8": { kind: "m3u8" }, "http://a/gone.m3u8": { kind: "m3u8", verdict: "DEAD" } }),
    );
    expect(r.format).toBe("livecheck_json");
    // kind === m3u8 即存活；两条都留着，能不能播由导入前的探活决定
    expect(r.entries.map((e) => e.url)).toEqual(["http://a/live.m3u8", "http://a/gone.m3u8"]);
  });

  it("识别不出：空文件、普通文字、HLS 流自己的索引（那是分片，不是频道）", () => {
    expect(parseSourceText("")).toEqual({ format: "unknown", entries: [] });
    expect(parseSourceText("hello world\n这是一段说明")).toEqual({ format: "unknown", entries: [] });
    const mediaPlaylist = "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:4\n#EXTINF:4.0,\nseg-1.ts\n";
    expect(parseSourceText(mediaPlaylist)).toEqual({ format: "unknown", entries: [] });
  });
});

describe("resolveSourceFile：变成最终清单", () => {
  it("「名称,地址」和纯地址行：直播 / 点播分开，按地址去重", async () => {
    const text = [
      "CCTV1,http://a/1.m3u8",
      "http://a/2.flv",
      "电影A,http://v/a.mp4",
      "CCTV1重复,http://a/1.m3u8",
      "",
    ].join("\n");
    const fetchList = vi.fn(async () => null);
    const r = await resolveSourceFile(text, { expand: noExpand, fetchList });
    expect(r.parsed).toBe(3);
    expect(r.live.map((e) => e.name)).toEqual(["CCTV1", "2"]);
    expect(r.vod.map((e) => e.name)).toEqual(["电影A"]);
    // 只有「单独一行、又不像是流本身」的地址才会去试拉：.flv 是流，不拉
    expect(fetchList).not.toHaveBeenCalled();
  });

  it("单独一行的地址可能是订阅链接：拉回来是清单就展开，原地址不再当频道", async () => {
    const text = "http://example.com/list\nCCTV1,http://a/1.m3u8\n";
    const fetchList = vi.fn(async (url: string) =>
      url === "http://example.com/list" ? [{ name: "X", url: "http://x/1.flv", genre: "分组" }] : null,
    );
    const r = await resolveSourceFile(text, { expand: noExpand, fetchList });
    expect(fetchList).toHaveBeenCalledTimes(1);
    // 带分组的名已是「分组-名称」（和上传导入同一口径）
    expect(r.live).toEqual([
      { name: "分组-X", url: "http://x/1.flv", genre: "分组" },
      { name: "CCTV1", url: "http://a/1.m3u8", genre: "" },
    ]);
  });

  it("入库用的名称：带分组的拼成「分组-名称」，没有分组的原样；名字为空的留空", async () => {
    // 频道C 写在任何分组行之前：没有分组
    const text = ["频道C,http://a/3.flv", "分组一,#genre#", "频道A,http://a/1.m3u8", "分组二,#genre#", "频道B,http://a/2.flv"].join("\n");
    const r = await resolveSourceFile(text, { expand: noExpand, fetchList: async () => null });
    expect(r.live.map((e) => [e.name, e.genre])).toEqual([
      ["频道C", ""],
      ["分组一-频道A", "分组一"],
      ["分组二-频道B", "分组二"],
    ]);
    // 解析本身不改名（最终清单这一步才拼）
    expect(parseSourceText(text).entries.map((e) => e.name)).toEqual(["频道C", "频道A", "频道B"]);
  });

  it("displayNameOf：名字为空的留空（对比时按地址认），不硬凑成「分组-」", () => {
    expect(displayNameOf({ name: "CCTV1", genre: "央视频道" })).toBe("央视频道-CCTV1");
    expect(displayNameOf({ name: "CCTV1", genre: "" })).toBe("CCTV1");
    expect(displayNameOf({ name: "", genre: "央视频道" })).toBe("");
    expect(displayNameOf({ name: " 湖南卫视 ", genre: " 卫视 " })).toBe("卫视-湖南卫视");
  });

  it("试拉后不是清单（流、拉不到、拉的时候出错）：照旧当一条频道", async () => {
    const url = "http://example.com/stream";
    for (const fetchList of [async () => null, async () => { throw new Error("ECONNRESET"); }]) {
      const r = await resolveSourceFile(url, { expand: noExpand, fetchList });
      expect(r.live.map((e) => e.url)).toEqual([url]);
    }
  });

  it("以 .txt / .m3u 结尾的订阅地址走导入管道已有的展开；拉失败计入 linkFailed", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (u: string) =>
        String(u).includes("ok.txt")
          ? new Response("D1,http://d/1.flv\n", { status: 200 })
          : new Response("nope", { status: 404 }),
      ),
    );
    const r = await resolveSourceFile("http://example.com/ok.txt\nhttp://example.com/missing.m3u\n", {});
    expect(r.linkFailed).toBe(1);
    // 拉成功的展开成频道；拉失败的只计数（导入管道的既有口径）
    expect(r.live.map((e) => e.url)).toEqual(["http://d/1.flv"]);
  });

  it("超过单源上限：截到上限，截掉的条数如实报告", async () => {
    const text = Array.from({ length: SOURCE_MAX_CHANNELS + 5 }, (_, i) => `频道${i},http://a/${i}.flv`).join("\n");
    const r = await resolveSourceFile(text, { expand: noExpand, fetchList: async () => null });
    expect(r.parsed).toBe(SOURCE_MAX_CHANNELS + 5);
    expect(r.live).toHaveLength(SOURCE_MAX_CHANNELS);
    expect(r.truncated).toBe(5);
  });
});

describe("文件名约定", () => {
  it("隐藏文件、说明文档、图片 / 视频 / 压缩包不读；文本类的扩展名和没有扩展名的都读", () => {
    expect(isSourceFile(".hidden.txt")).toBe(false);
    expect(isSourceFile("README.md")).toBe(false);
    expect(isSourceFile("readme.txt")).toBe(false);
    expect(isSourceFile("cover.png")).toBe(false);
    expect(isSourceFile("movie.mp4")).toBe(false);
    expect(isSourceFile("backup.zip")).toBe(false);
    expect(isSourceFile("notes.log")).toBe(false);
    expect(isSourceFile("央视.txt")).toBe(true);
    expect(isSourceFile("直播.m3u")).toBe(true);
    expect(isSourceFile("配置.json")).toBe(true);
    expect(isSourceFile("tv.conf")).toBe(true);
    expect(isSourceFile("没有扩展名")).toBe(true);
  });

  it("_ 开头是暂停；去掉下划线才是源的身份；订阅名取文件名（去 _ 和扩展名）", () => {
    expect(isPausedSourceFile("_央视.txt")).toBe(true);
    expect(isPausedSourceFile("央视.txt")).toBe(false);
    // 暂停前后是同一个源
    expect(sourceFileKey("_央视.txt")).toBe("央视.txt");
    expect(sourceFileKey("央视.txt")).toBe("央视.txt");
    expect(sourceDisplayName("_央视.txt")).toBe("央视");
    expect(sourceDisplayName("我的.清单.m3u")).toBe("我的.清单");
    // 没有扩展名的文件名原样当名字
    expect(sourceDisplayName("_没有扩展名")).toBe("没有扩展名");
    expect(sourceDisplayName("_x".repeat(80) + ".txt")).toHaveLength(64);
  });
});
