import { describe, expect, it, vi } from "vitest";
import { normalizeStreamHost, platformStreamUrl, whepUrlFor, withPlayToken } from "./play-token";

/**
 * 播放凭据怎么挂到流地址上：
 *   - 平台自己的流（/hls 相对路径、同源 /hls、指向流服务器的 /<key>/whep）→ 追加 ?tok=
 *   - 第三方直链（导入频道的 flv / m3u8）→ 原样，凭据不能泄露给外部服务器
 *   - 已带凭据 / 推流令牌的地址 → 不重复追加
 *   - localhost / 127.0.0.1 的流服务器地址 → 换成当前页面的主机名（别的设备打开网页也能连）
 */
const stubLocation = (origin: string) => {
  vi.stubGlobal("window", { location: { origin, hostname: new URL(origin).hostname } });
};

describe("withPlayToken", () => {
  it("平台 /hls 相对路径：追加凭据；已有查询串用 &", () => {
    stubLocation("http://live.test");
    expect(withPlayToken("/hls/room_1/index.m3u8", "SID")).toBe("/hls/room_1/index.m3u8?tok=SID");
    expect(withPlayToken("/hls/room_1/index.m3u8?_HLS_msn=3", "SID")).toBe("/hls/room_1/index.m3u8?_HLS_msn=3&tok=SID");
  });

  it("同源 /hls 绝对地址：追加凭据", () => {
    stubLocation("http://live.test");
    expect(withPlayToken("http://live.test/hls/room_1/index.m3u8", "SID")).toBe("http://live.test/hls/room_1/index.m3u8?tok=SID");
  });

  it("指向流服务器的 WHEP 地址（/<key>/whep）：追加凭据", () => {
    stubLocation("http://live.test");
    expect(withPlayToken("http://live.test:8889/room_1/whep", "SID")).toBe("http://live.test:8889/room_1/whep?tok=SID");
    expect(withPlayToken("http://localhost:8889/mic_1/whep", "SID")).toBe("http://localhost:8889/mic_1/whep?tok=SID");
  });

  /**
   * HTTPS 部署：WEBRTC_BASE_URL 配成站点地址，信令经反向代理与页面同域（https://域名/<流路径>/whep）。
   * Docker 容器里用真浏览器实测过：同源的 WHEP 只认 /hls/ → 不带凭据 → 被流服务器拒绝 → 播放器静默回落 HLS
   * （HTTP 部署下 WHEP 走另一个端口、是跨源的，所以一直没暴露）。
   */
  it("同源的 WHEP 地址（HTTPS 部署：信令经反向代理与站点同域）：也追加凭据", () => {
    stubLocation("https://live.test");
    expect(withPlayToken("https://live.test/room_1/whep", "SID")).toBe("https://live.test/room_1/whep?tok=SID");
    stubLocation("https://live.test:18443");
    expect(withPlayToken("https://live.test:18443/room_1/whep", "SID")).toBe("https://live.test:18443/room_1/whep?tok=SID");
    // 相对路径形态同样算
    expect(withPlayToken("/mic_1/whep", "SID")).toBe("/mic_1/whep?tok=SID");
    // 同源但不是流路径的地址：不带
    expect(withPlayToken("https://live.test:18443/something/else", "SID")).toBe("https://live.test:18443/something/else");
    expect(withPlayToken("https://live.test:18443/hls/room_1/index.m3u8", "SID")).toBe("https://live.test:18443/hls/room_1/index.m3u8?tok=SID");
  });

  it("第三方直链：不带凭据（flv 直链、外部 m3u8、任意第三方路径）", () => {
    stubLocation("http://live.test");
    const thirdParty = [
      "http://tv.example.com/live/channel.flv?sign=abc",
      "https://other-cdn.net/live/1000/index.m3u8",
      "http://live.test:8889/something/else",
    ];
    for (const url of thirdParty) expect(withPlayToken(url, "SID"), url).toBe(url);
  });

  it("已经带凭据的地址不重复追加（服务端下发的推流地址带推流令牌）", () => {
    stubLocation("http://live.test");
    const url = "http://live.test:8889/room_1/whip?tok=PUBTOKEN";
    expect(withPlayToken(url, "SID")).toBe(url);
  });

  it("没有凭据 / 没有地址：原样返回", () => {
    stubLocation("http://live.test");
    expect(withPlayToken("/hls/a/index.m3u8", undefined)).toBe("/hls/a/index.m3u8");
    expect(withPlayToken("/hls/a/index.m3u8", null)).toBe("/hls/a/index.m3u8");
    expect(withPlayToken(undefined, "SID")).toBeUndefined();
    expect(withPlayToken(null, "SID")).toBeUndefined();
  });

  it("凭据做 URL 编码（空格、& 等都不能原样进查询串，否则凭据会在 & 处被截断）", () => {
    stubLocation("http://live.test");
    expect(withPlayToken("/hls/a/index.m3u8", "a b&c")).toBe("/hls/a/index.m3u8?tok=a%20b%26c");
  });

  /**
   * 服务端按后台「站点地址」拼出绝对地址，用户实际访问的主机名可能不一样
   * （域名 vs IP、localhost vs 局域网 IP）。真机回归时实测：页面在 127.0.0.1、地址是 localhost →
   * 被当成第三方直链不带凭据 → 403 黑屏。
   */
  it("跨源的平台地址：改成当前页面的同源路径并带凭据", () => {
    stubLocation("http://192.168.1.104:3000");
    expect(withPlayToken("http://localhost:3000/hls/room_1/index.m3u8", "SID")).toBe("/hls/room_1/index.m3u8?tok=SID");
    expect(withPlayToken("http://127.0.0.1:3000/hls/room_1/index.m3u8?v=2", "SID")).toBe("/hls/room_1/index.m3u8?v=2&tok=SID");
  });

  it("服务端自管的流（外部源转推 / 按需转推 / 混流）：任何主机名下都是平台地址", () => {
    stubLocation("http://192.168.1.104:3000");
    expect(withPlayToken("http://live.example.com/hls/ext_9/index.m3u8", "SID")).toBe("/hls/ext_9/index.m3u8?tok=SID");
    expect(withPlayToken("http://live.example.com/hls/od_room_od/index.m3u8", "SID")).toBe("/hls/od_room_od/index.m3u8?tok=SID");
  });

  it("第三方的 m3u8 完全可能也带 /hls/ 路径：主机名对不上就不带凭据、不改写", () => {
    stubLocation("http://192.168.1.104:3000");
    expect(withPlayToken("https://other-cdn.net/hls/1000/index.m3u8", "SID")).toBe("https://other-cdn.net/hls/1000/index.m3u8");
    // 主画面没有固定前缀，光看地址分不清平台还是第三方：默认按第三方处理，由调用方用 platformStreamUrl 表态
    expect(withPlayToken("http://live.example.com/hls/room_1/index.m3u8", "SID")).toBe("http://live.example.com/hls/room_1/index.m3u8");
  });

  it("WHEP 地址不会被改成相对路径（它连的是流服务器的另一个端口）", () => {
    stubLocation("http://192.168.1.104:3000");
    expect(withPlayToken("http://localhost:8889/room_1/whep", "SID")).toBe("http://localhost:8889/room_1/whep?tok=SID");
  });
});

describe("platformStreamUrl：调用方确定是平台自己的流", () => {
  it("不管服务端拼成什么主机名，都按当前页面的同源路径带凭据", () => {
    stubLocation("http://192.168.1.104:3000");
    expect(platformStreamUrl("http://live.example.com/hls/room_1/index.m3u8", "SID")).toBe("/hls/room_1/index.m3u8?tok=SID");
    expect(platformStreamUrl("https://live.example.com/hls/od_room_od/index.m3u8?x=1", "SID")).toBe("/hls/od_room_od/index.m3u8?x=1&tok=SID");
    // 同源 / 相对地址：行为与 withPlayToken 一致
    expect(platformStreamUrl("/hls/room_1/index.m3u8", "SID")).toBe("/hls/room_1/index.m3u8?tok=SID");
    expect(platformStreamUrl("http://192.168.1.104:3000/hls/room_1/index.m3u8", "SID")).toBe("http://192.168.1.104:3000/hls/room_1/index.m3u8?tok=SID");
  });

  it("不是 HLS 路径的地址（第三方 flv 等）不会被改写；没有凭据时只改写成同源路径、不带 tok", () => {
    stubLocation("http://192.168.1.104:3000");
    expect(platformStreamUrl("http://tv.example.com/live.flv?sign=1", "SID")).toBe("http://tv.example.com/live.flv?sign=1");
    expect(platformStreamUrl("http://live.example.com/hls/room_1/index.m3u8", undefined)).toBe("/hls/room_1/index.m3u8");
    expect(platformStreamUrl(undefined, "SID")).toBeUndefined();
  });
});

describe("normalizeStreamHost", () => {
  it("localhost / 127.0.0.1 → 当前页面的主机名（端口保留）；其它主机名原样", () => {
    stubLocation("http://192.168.1.104:3000");
    expect(normalizeStreamHost("http://localhost:8889/room_1/whep")).toBe("http://192.168.1.104:8889/room_1/whep");
    expect(normalizeStreamHost("http://127.0.0.1:8889/room_1/whep?tok=X")).toBe("http://192.168.1.104:8889/room_1/whep?tok=X");
    expect(normalizeStreamHost("http://media.example.com:8889/room_1/whep")).toBe("http://media.example.com:8889/room_1/whep");
    expect(normalizeStreamHost(undefined)).toBeUndefined();
  });

  it("本机打开 localhost 页面时不改（本来就是对的）", () => {
    stubLocation("http://localhost:3000");
    expect(normalizeStreamHost("http://localhost:8889/room_1/whep")).toBe("http://localhost:8889/room_1/whep");
  });
});

describe("whepUrlFor", () => {
  it("修正主机名 + 带凭据", () => {
    stubLocation("http://192.168.1.104:3000");
    expect(whepUrlFor("http://localhost:8889/room_1/whep", "SID")).toBe("http://192.168.1.104:8889/room_1/whep?tok=SID");
    expect(whepUrlFor(undefined, "SID")).toBeUndefined();
  });
});
