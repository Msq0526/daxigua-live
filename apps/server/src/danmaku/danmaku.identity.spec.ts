import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * DanmakuService.send 的发言身份：
 * 已登录用户的昵称/头像必须取库里的值——昵称若采信客户端自报值，任何账号都能冒充主播或「官方」发言。
 */
const mocks = vi.hoisted(() => ({
  getRoom: vi.fn(),
  getUserById: vi.fn(),
  runtimeConfig: vi.fn(),
  publishEvent: vi.fn(),
  zadd: vi.fn(),
}));

vi.mock("../common/redis", () => {
  const client = {
    exists: vi.fn(async () => 0),
    smembers: vi.fn(async () => []),
    eval: vi.fn(async () => 1), // 限频计数：恒未超限
  };
  const pipeline = (fn: (p: unknown) => void) => {
    fn({ zadd: mocks.zadd, zremrangebyrank: vi.fn(), set: vi.fn() });
  };
  return { redis: () => client, redisPipeline: pipeline };
});
vi.mock("../common/room-store", () => ({ getRoom: mocks.getRoom }));
vi.mock("../common/user-store", () => ({ getUserById: mocks.getUserById }));
vi.mock("../common/runtime-config", () => ({ runtimeConfig: mocks.runtimeConfig }));
vi.mock("../common/event-bus", () => ({ EVT: { DANMAKU: "danmaku" }, publishEvent: mocks.publishEvent }));

import { DanmakuService } from "./danmaku.service";

const normalRoom = { id: "room_1", ownerId: "owner_1", roomType: "normal", status: "active" };

describe("DanmakuService.send 发言身份", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getRoom.mockResolvedValue(normalRoom);
    mocks.runtimeConfig.mockResolvedValue("false");
    mocks.zadd.mockClear();
  });

  it("已登录用户：昵称与头像以库为准，忽略客户端自报的「官方」昵称和外部头像", async () => {
    mocks.getUserById.mockResolvedValue({
      id: "u_1",
      name: "真实昵称",
      username: "u1",
      avatarUrl: "/avatars/u1.png",
      banned: "false",
      muted: "false",
    });
    const msg = await new DanmakuService().send({
      roomId: "room_1",
      content: "hi",
      userId: "u_1",
      name: "【官方客服】",
      avatar: "https://evil.example/pixel.png",
    });
    expect(msg.name).toBe("真实昵称");
    expect(msg.avatar).toBe("/avatars/u1.png");
    expect(msg.userId).toBe("u_1");
    // 广播出去的也是库里的身份
    expect(mocks.publishEvent).toHaveBeenCalledWith("danmaku", expect.objectContaining({ name: "真实昵称" }));
  });

  it("已登录用户库中无头像：不带头像，不回落到客户端自报值", async () => {
    mocks.getUserById.mockResolvedValue({
      id: "u_1",
      name: "真实昵称",
      username: "u1",
      banned: "false",
      muted: "false",
    });
    const msg = await new DanmakuService().send({
      roomId: "room_1",
      content: "hi",
      userId: "u_1",
      name: "【官方客服】",
      avatar: "https://evil.example/pixel.png",
    });
    expect(msg.avatar).toBeUndefined();
  });

  it("游客：沿用客户端给的昵称（行为不变）", async () => {
    mocks.getUserById.mockResolvedValue(null);
    const msg = await new DanmakuService().send({
      roomId: "room_1",
      content: "hi",
      guestId: "g_1",
      name: "游客_1234",
    });
    expect(msg.name).toBe("游客_1234");
    expect(msg.guestId).toBe("g_1");
  });
});
