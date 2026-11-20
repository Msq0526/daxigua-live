import { describe, expect, it } from "vitest";
import {
  detectPlatformForTest,
  needsTranscode,
  isExtPlatformInput,
} from "./stream-resolver";

/**
 * 多平台解析器（huya/douyu/douyin）纯函数单测：
 * 平台识别 / 转码策略 / isExtPlatformInput 均无网络依赖，确定性可重复。
 * 实时抓流逻辑已在本机网络冒烟验证（虎牙/斗鱼均解析出真实 FLV 地址，
 * 抖音返回 offline 而非风控拒绝），此处仅保留 CI 可跑的纯逻辑用例。
 */
describe("stream-resolver 平台识别", () => {
  it("识别虎牙链接（www / 带路径）", () => {
    expect(detectPlatformForTest("https://www.huya.com/12345")).toEqual({
      platform: "huya",
      roomId: "12345",
    });
    expect(detectPlatformForTest("https://huya.com/660000")).toEqual({
      platform: "huya",
      roomId: "660000",
    });
  });

  it("识别斗鱼链接（含 /room/ 前缀与别名）", () => {
    expect(detectPlatformForTest("https://www.douyu.com/9999")).toEqual({
      platform: "douyu",
      roomId: "9999",
    });
    expect(detectPlatformForTest("https://www.douyu.com/room/9999")).toEqual({
      platform: "douyu",
      roomId: "9999",
    });
  });

  it("识别抖音数字房间号链接", () => {
    expect(detectPlatformForTest("https://live.douyin.com/123456")).toEqual({
      platform: "douyin",
      roomId: "123456",
    });
  });

  it("非数字抖音首页/推荐页不识别（回落 bili/普通 URL）", () => {
    expect(detectPlatformForTest("https://live.douyin.com/")).toBeNull();
    expect(detectPlatformForTest("https://live.douyin.com/recommend")).toBeNull();
  });

  it("普通 URL / 纯数字 / 无效输入不识别（不误伤 B站路径）", () => {
    expect(detectPlatformForTest("https://example.com/a.m3u8")).toBeNull();
    expect(detectPlatformForTest("12345")).toBeNull();
    expect(detectPlatformForTest("not a url")).toBeNull();
    expect(detectPlatformForTest("")).toBeNull();
  });
});

describe("stream-resolver 转码策略", () => {
  it("B站/抖音带 B 帧必须转码", () => {
    expect(needsTranscode("bilibili")).toBe(true);
    expect(needsTranscode("douyin")).toBe(true);
  });
  it("虎牙/斗鱼先试直拷，运行期 DTS 报错再升级", () => {
    expect(needsTranscode("huya")).toBe(false);
    expect(needsTranscode("douyu")).toBe(false);
    expect(needsTranscode(undefined)).toBe(false);
  });
});

describe("stream-resolver isExtPlatformInput", () => {
  it("三种平台链接均识别", () => {
    expect(isExtPlatformInput("https://www.huya.com/1")).toBe(true);
    expect(isExtPlatformInput("https://www.douyu.com/2")).toBe(true);
    expect(isExtPlatformInput("https://live.douyin.com/3")).toBe(true);
  });
  it("普通源/B站不误判", () => {
    expect(isExtPlatformInput("https://example.com/x.m3u8")).toBe(false);
    expect(isExtPlatformInput("https://live.bilibili.com/4")).toBe(false);
  });
});
