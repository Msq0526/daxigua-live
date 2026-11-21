import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * douyin-discovery 单测（无网络）：
 * - discoverDouyinRooms 恒抛 DouyinDiscoveryError（明确降级提示，不硬编接口）
 * - parseDouyinRoomUrl：标准直链 / 带 live. 前缀 / 非直链返回 null
 * - parseDouyinRoomUrlBatch：多行解析、去重、空行/非法行跳过
 */

describe("douyin-discovery（降级方案）", () => {
  beforeEach(() => {
    vi.unstubAllGlobals();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("discoverDouyinRooms 恒抛明确 error（抖音无公开列表接口）", async () => {
    const m = await import("./douyin-discovery");
    await expect(m.discoverDouyinRooms({ pages: 1 })).rejects.toThrow("抖音无公开列表接口");
    await expect(m.discoverDouyinRooms()).rejects.toBeInstanceOf(m.DouyinDiscoveryError);
  });

  it("parseDouyinRoomUrl：标准直链与带 live. 前缀均可解析", async () => {
    const { parseDouyinRoomUrl } = await import("./douyin-discovery");
    expect(parseDouyinRoomUrl("https://live.douyin.com/123456789")).toEqual({
      roomId: "123456789",
      url: "https://live.douyin.com/123456789",
    });
    expect(parseDouyinRoomUrl("https://douyin.com/999")).toEqual({
      roomId: "999",
      url: "https://live.douyin.com/999",
    });
  });

  it("parseDouyinRoomUrl：非直链/非数字房间号返回 null", async () => {
    const { parseDouyinRoomUrl } = await import("./douyin-discovery");
    expect(parseDouyinRoomUrl("https://live.douyin.com/abc")).toBeNull();
    expect(parseDouyinRoomUrl("https://www.huya.com/123")).toBeNull();
    expect(parseDouyinRoomUrl("123456")).toBeNull();
    expect(parseDouyinRoomUrl("")).toBeNull();
  });

  it("parseDouyinRoomUrlBatch：多行解析 + 去重 + 非法行跳过", async () => {
    const { parseDouyinRoomUrlBatch } = await import("./douyin-discovery");
    const text = [
      "https://live.douyin.com/111",
      "",
      "  https://live.douyin.com/222  ",
      "https://live.douyin.com/111", // 重复
      "不是链接",
      "https://live.douyin.com/abc", // 非法
    ].join("\n");
    expect(parseDouyinRoomUrlBatch(text)).toEqual([
      { roomId: "111", url: "https://live.douyin.com/111" },
      { roomId: "222", url: "https://live.douyin.com/222" },
    ]);
  });

  it("parseDouyinRoomUrlBatch：全非法输入返回空数组", async () => {
    const { parseDouyinRoomUrlBatch } = await import("./douyin-discovery");
    expect(parseDouyinRoomUrlBatch("foo\nbar")).toEqual([]);
    expect(parseDouyinRoomUrlBatch("")).toEqual([]);
  });
});
