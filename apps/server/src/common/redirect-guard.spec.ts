import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * 引流观看房（room_type=redirect）服务端强制封锁：
 * 礼物 403 / 弹幕 403 / 连麦申请 403，文案「该直播间仅可观看」。
 * room-store / redis / wallet / level-store 全 mock，不连真实依赖。
 */
const roomStore = vi.hoisted(() => ({
  getRoom: vi.fn(),
  listRooms: vi.fn(async () => []),
}));

vi.mock("../common/room-store", () => roomStore);

const wallet = vi.hoisted(() => ({
  PLATFORM_USER_ID: "platform",
  getBalance: vi.fn(async () => ({ coins: 100000, totalRecharged: 0, totalWithdrawn: 0, frozenCoins: 0 })),
  transferCoins: vi.fn(async () => undefined),
}));

vi.mock("../common/wallet-store", () => wallet);

const redisMock = vi.hoisted(() => {
  const giftDef = { id: "g_1", name: "小心心", icon: "❤️", price: "1" };
  const inner = {
    exists: vi.fn(async () => 0),
    smembers: vi.fn(async () => [] as string[]),
    eval: vi.fn(async () => 1),
    zrange: vi.fn(async () => [] as string[]),
    zrevrange: vi.fn(async () => [] as string[]),
    zadd: vi.fn(async () => 1),
    hgetall: vi.fn(async () => giftDef),
  };
  return { inner };
});

vi.mock("../common/redis", () => ({
  redis: () => redisMock.inner,
  redisPipeline: vi.fn(async (fn: (p: unknown) => void) => {
    const p = new Proxy(
      {},
      {
        get: () => () => undefined,
      },
    ) as unknown;
    fn(p);
    return [];
  }),
}));

vi.mock("../common/lock", () => ({
  acquireLock: vi.fn(async () => async () => undefined),
}));

vi.mock("../common/cache", () => ({
  cached: vi.fn(async (_k: string, _ttl: number, fn: () => unknown) => fn()),
  invalidateCache: vi.fn(),
}));

vi.mock("../common/user-store", () => ({
  getUserById: vi.fn(async () => null),
}));

vi.mock("../common/runtime-config", () => ({
  runtimeConfig: vi.fn(async () => "false"),
}));

vi.mock("../common/event-bus", () => ({
  EVT: { GIFT: "gift", DANMAKU: "danmaku", MIC_UPDATED: "mic.updated" },
  publishEvent: vi.fn(),
}));

import { ErrorCode } from "@starlive/shared";
import { BizException } from "../common/errors";
import { DanmakuService } from "../danmaku/danmaku.service";
import { GiftService } from "../gift/gift.service";
import { MicService } from "../mic/mic.service";

function room(over: Record<string, unknown> = {}) {
  return {
    id: "room_ext1",
    title: "测试观看房",
    ownerId: "admin1",
    isPublic: true,
    status: "active",
    roomType: "redirect",
    banned: false,
    createdAt: Date.now(),
    ...over,
  };
}

const system = { getConfig: vi.fn(async () => ({ mic_enabled: "true", mic_price_coins: "0", mic_max_seats: "3" })) };

describe("引流观看房（redirect）全局封锁", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    roomStore.getRoom.mockImplementation(async (id: string) =>
      id === "room_normal1" ? room({ id, roomType: "normal" }) : room(),
    );
  });

  it("礼物：redirect 房开放打赏（归平台账户），normal 房同样放行（归房主）", async () => {
    const gift = new GiftService();
    // redirect 房：打赏放行，但钱归平台账户——房主只是导入它的管理员，不是主播
    await expect(
      gift.send({ roomId: "room_ext1", giftId: "g_1", count: 1, userId: "u_1", name: "测试" }),
    ).resolves.toBeTruthy();
    expect(wallet.transferCoins.mock.calls[0][1]).toBe("platform");

    wallet.transferCoins.mockClear();
    await expect(
      gift.send({ roomId: "room_normal1", giftId: "g_1", count: 1, userId: "u_1", name: "测试" }),
    ).resolves.toBeTruthy();
    expect(wallet.transferCoins.mock.calls[0][1]).toBe("admin1");
  });

  it("弹幕：redirect 房 403「该直播间仅可观看」，normal 房放行", async () => {
    const danmaku = new DanmakuService();
    await expect(
      danmaku.send({ roomId: "room_ext1", content: "你好", userId: "u_1", name: "测试" }),
    ).rejects.toMatchObject({ code: ErrorCode.FORBIDDEN, message: "该直播间仅可观看" });

    await expect(
      danmaku.send({ roomId: "room_normal1", content: "你好", userId: "u_1", name: "测试" }),
    ).resolves.toBeTruthy();
  });

  it("连麦申请：redirect 房 403「该直播间仅可观看」且不产生扣费记录", async () => {
    const mic = new MicService(system as never);
    await expect(mic.apply("room_ext1", "u_1", "测试")).rejects.toMatchObject({
      code: ErrorCode.FORBIDDEN,
      message: "该直播间仅可观看",
    });
    expect(wallet.transferCoins).not.toHaveBeenCalled();
  });

  it("BizException 语义：业务错误 HTTP 200 + code（沿用全站约定）", async () => {
    const gift = new GiftService();
    try {
      // redirect 房礼物已放行——改用不存在的礼物触发 BizException 验证错误语义
      await gift.send({ roomId: "room_ext1", giftId: "g_1", count: 0, userId: "u_1", name: "测试" });
      throw new Error("should not reach");
    } catch (e) {
      expect(e).toBeInstanceOf(BizException);
    }
  });
});
