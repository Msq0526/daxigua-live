import { describe, expect, it } from "vitest";

import {
  parseConfigJson,
  parseM3u,
  parseSubscription,
  parseTxt,
} from "./tvbox-sub-parser";

/**
 * TVBox 订阅解析三格式（用户拍板：TXT「名称,url」/ M3U #EXTINF / config.json）：
 * 全部纯函数直测；容错约定 = 单条失败跳过、不阻断。
 */

describe("TVBox 订阅解析 parseTxt", () => {
  it("标准 TXT：分组行跳过，数据行解析出名称+地址", () => {
    const text = [
      "央视频道,#genre#",
      "CCTV1,http://a.example.com/cctv1.m3u8",
      "CCTV5,rtmp://b.example.com/live/cctv5",
    ].join("\n");
    const out = parseTxt(text);
    expect(out).toEqual([
      { name: "CCTV1", url: "http://a.example.com/cctv1.m3u8" },
      { name: "CCTV5", url: "rtmp://b.example.com/live/cctv5" },
    ]);
  });

  it("容错：坏行跳过不阻断（缺逗号/无 url/空行）", () => {
    const text = [
      "卫视频道,#genre#",
      "没有地址的行",
      "Good,http://ok.example.com/live.m3u8",
      "BadName,",
      "",
      "多候选,备用#http://c.example.com/a.m3u8#备用2#http://x.example.com/b.m3u8",
    ].join("\n");
    const out = parseTxt(text);
    expect(out).toEqual([
      { name: "Good", url: "http://ok.example.com/live.m3u8" },
      { name: "多候选", url: "http://c.example.com/a.m3u8" },
    ]);
  });
});

describe("TVBox 订阅解析 parseM3u", () => {
  it("标准 M3U：#EXTINF 行取逗号后频道名，其后非 # 行为地址", () => {
    const text = [
      "#EXTM3U",
      '#EXTINF:-1 tvg-logo="x.png" group-title="央视频道",CCTV-1',
      "http://m.example.com/cctv1.m3u8",
      "#EXTINF:-1,湖南卫视",
      "http://m.example.com/hntv.m3u8",
    ].join("\n");
    const out = parseM3u(text);
    expect(out).toEqual([
      { name: "CCTV-1", url: "http://m.example.com/cctv1.m3u8" },
      { name: "湖南卫视", url: "http://m.example.com/hntv.m3u8" },
    ]);
  });

  it("容错：地址不是 url 的条目跳过；空名兜底「未命名频道」", () => {
    const text = [
      "#EXTM3U",
      "#EXTINF:-1,坏条目",
      "not-a-url",
      "#EXTINF:-1,",
      "http://m.example.com/anon.m3u8",
    ].join("\n");
    const out = parseM3u(text);
    expect(out).toEqual([{ name: "未命名频道", url: "http://m.example.com/anon.m3u8" }]);
  });
});

describe("TVBox 订阅解析 parseConfigJson", () => {
  it("标准 config.json（lives 数组，url 单串）", () => {
    const text = JSON.stringify({
      lives: [{ name: "央视频道", url: "http://c.example.com/master.m3u8" }],
    });
    const out = parseConfigJson(text);
    expect(out).toEqual([{ name: "央视频道", url: "http://c.example.com/master.m3u8" }]);
  });

  it("config.json urls 数组与「名称,url」内联形式", () => {
    const text = JSON.stringify({
      lives: [
        { name: "综合包", urls: ["CCTV1,http://c1.example.com/a.m3u8", "http://plain.example.com/b.m3u8"] },
      ],
    });
    const out = parseConfigJson(text);
    expect(out).toEqual([
      { name: "CCTV1", url: "http://c1.example.com/a.m3u8" },
      { name: "综合包", url: "http://plain.example.com/b.m3u8" },
    ]);
  });

  it("容错：非 JSON / 空对象返回空数组不抛错", () => {
    expect(parseConfigJson("not json at all")).toEqual([]);
    expect(parseConfigJson("{}")).toEqual([]);
  });
});

describe("TVBox 订阅解析 parseSubscription 自动探测", () => {
  it("探测 TXT", () => {
    const r = parseSubscription("分组,#genre#\nCCTV1,http://a.com/1.m3u8\n");
    expect(r.format).toBe("txt");
    expect(r.channels).toHaveLength(1);
  });

  it("探测 M3U（#EXTM3U 头）", () => {
    const r = parseSubscription("#EXTM3U\n#EXTINF:-1,CCTV1\nhttp://a.com/1.m3u8\n");
    expect(r.format).toBe("m3u");
    expect(r.channels).toEqual([{ name: "CCTV1", url: "http://a.com/1.m3u8" }]);
  });

  it("探测 config.json", () => {
    const r = parseSubscription(
      JSON.stringify({ lives: [{ group: "g", channels: [{ name: "CCTV1", urls: ["http://a.com/1.m3u8"] }] }] }),
    );
    expect(r.format).toBe("config_json");
    expect(r.channels).toEqual([{ name: "CCTV1", url: "http://a.com/1.m3u8" }]);
  });

  it("全坏内容返回空频道列表（调用方转为业务错误）", () => {
    const r = parseSubscription("随便一段文字，没有任何有效内容");
    expect(r.channels).toEqual([]);
  });
});
