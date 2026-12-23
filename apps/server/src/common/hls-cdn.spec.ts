import { describe, expect, it } from "vitest";
import {
  HLS_SHARED_TOKEN_BUCKET_S,
  hlsSharedToken,
  injectHlsAuth,
  verifyHlsSharedToken,
} from "./hls-cdn";

describe("HLS 分片共享凭据 / CDN 缓存", () => {
  const t0 = 1_700_000_000_000;

  it("同一路流同一时间桶内所有人的 st/sb 完全相同；不同流不同", () => {
    const a = hlsSharedToken("room_a", t0);
    const a2 = hlsSharedToken("room_a", t0 + 5_000);
    const b = hlsSharedToken("room_b", t0);
    expect(a).toEqual(a2);
    expect(a.st).not.toBe(b.st);
    // 过了时间桶后变新凭据
    const next = hlsSharedToken("room_a", t0 + HLS_SHARED_TOKEN_BUCKET_S * 1000);
    expect(next.sb).not.toBe(a.sb);
    expect(next.st).not.toBe(a.st);
  });

  it("校验：当前桶 / 上一个桶有效；过期、未来、换流、篡改都拒绝", () => {
    const { st, sb } = hlsSharedToken("room_a", t0);
    expect(verifyHlsSharedToken("room_a", st, sb, t0)).toBe(true);
    // 下一个桶里，上一个桶仍有效（播放列表刚下发、分片稍后请求）
    expect(verifyHlsSharedToken("room_a", st, sb, t0 + HLS_SHARED_TOKEN_BUCKET_S * 1000)).toBe(true);
    // 再下一个桶失效
    expect(verifyHlsSharedToken("room_a", st, sb, t0 + HLS_SHARED_TOKEN_BUCKET_S * 2000)).toBe(false);
    // 不同流不行
    expect(verifyHlsSharedToken("room_b", st, sb, t0)).toBe(false);
    // 篡改 / 空值 / 非法 sb
    expect(verifyHlsSharedToken("room_a", `${st}x`, sb, t0)).toBe(false);
    expect(verifyHlsSharedToken("room_a", st, String(Number(sb) + 1), t0)).toBe(false);
    expect(verifyHlsSharedToken("room_a", undefined, sb, t0)).toBe(false);
    expect(verifyHlsSharedToken("room_a", st, "abc", t0)).toBe(false);
    expect(verifyHlsSharedToken("room_a", st, undefined, t0)).toBe(false);
  });

  it("injectHlsAuth：子播放列表继续带个人 tok，分片带共享 st/sb，第三方绝对地址不动", () => {
    const manifest = [
      "#EXTM3U",
      "#EXT-X-VERSION:9",
      "#EXT-X-MEDIA:TYPE=VIDEO,GROUP-ID=\"v\",NAME=\"video\",URI=\"video_stream.m3u8\"",
      "#EXT-X-MAP:URI=\"init.mp4\"",
      "#EXTINF:1.0,",
      "segment0.mp4",
      "#EXT-X-PART:DURATION=0.2,URI=\"part0.mp4\"",
      "#EXT-X-PART:DURATION=0.2,URI=\"part1.mp4?_HLS_part=1\"",
      "https://third.example/live/seg.ts",
    ].join("\n");
    const out = injectHlsAuth(manifest, "sid-user-1", "room_a", t0);
    const { st, sb } = hlsSharedToken("room_a", t0);
    const shared = `st=${st}&sb=${sb}`;
    expect(out).toContain(`URI="video_stream.m3u8?tok=sid-user-1"`);
    expect(out).toContain(`URI="init.mp4?${shared}"`);
    expect(out).toContain(`segment0.mp4?${shared}`);
    expect(out).toContain(`URI="part0.mp4?${shared}"`);
    expect(out).toContain(`URI="part1.mp4?_HLS_part=1&${shared}"`);
    expect(out).toContain("https://third.example/live/seg.ts");
    expect(out).not.toContain("third.example/live/seg.ts?");
  });

  it("injectHlsAuth：两种观众拿到的分片 URL 完全一样（CDN 跨用户命中）", () => {
    const manifest = "segment1.mp4";
    const a = injectHlsAuth(manifest, "sid-a", "room_a", t0);
    const b = injectHlsAuth(manifest, "sid-b", "room_a", t0 + 1000);
    expect(a).toBe(b);
  });
});
