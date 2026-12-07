import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * GiftService.send 的资金去向：
 *   - 普通开播房：礼物流向房主（主播）
 *   - 导入频道（推拉流房）：房主只是「导入它的管理员账号」，打赏归平台账户
 *   - 不能给自己送礼（自己的钱转一圈净额为零，却能刷收礼榜 / 消费榜）
 *   - 超管账号不参与消费
 */
const redisMock = vi.hoisted(() => ({
  zrange: vi.fn(async () => []),
  hgetall: vi.fn(async () => ({ id: "g_rose", name: "玫瑰花", price: "5" })),
}));
vi.mock("../common/redis", () => ({
  redis: () => redisMock,
  redisPipeline: vi.fn(async (fn: (p: unknown) => void) => {
    fn({ hset: vi.fn(), zadd: vi.fn(), hget: vi.fn() });
    return [];
  }),
}));

const roomStore = vi.hoisted(() => ({ getRoom: vi.fn() }));
vi.mock("../common/room-store", () => roomStore);

const wallet = vi.hoisted(() => ({
  PLATFORM_USER_ID: "platform",
  getBalance: vi.fn(async () => ({ coins: 10_000 })),
  transferCoins: vi.fn(async () => ({ fromAfter: 0, toAfter: 0 })),
}));
vi.mock("../common/wallet-store", () => wallet);

const admin = vi.hoisted(() => ({
  resolveAdmin: vi.fn(async () => ({ isSuperAdmin: false, permissions: [] as string[] })),
}));
vi.mock("../common/admin", () => admin);

vi.mock("../common/lock", () => ({
  acquireLock: vi.fn(async () => vi.fn(async () => undefined)),
}));

vi.mock("../common/event-bus", () => ({ EVT: { GIFT: "gift" }, publishEvent: vi.fn() }));

const liveSession = vi.hoisted(() => ({
  addGiftToLiveSession: vi.fn(async () => undefined),
}));
vi.mock("../common/live-session-store", () => liveSession);

import { ErrorCode } from "@starlive/shared";
import { GiftService } from "./gift.service";

const NORMAL = { id: "room_n", ownerId: "u_streamer", roomType: "normal", status: "active" };
const REDIRECT = { id: "room_r", ownerId: "u_importer", roomType: "redirect", status: "active" };

const input = (roomId: string, userId = "u_fan") => ({
  roomId,
  giftId: "g_rose",
  count: 2,
  userId,
  name: "粉丝",
});

beforeEach(() => {
  vi.clearAllMocks();
  redisMock.hgetall.mockResolvedValue({ id: "g_rose", name: "玫瑰花", price: "5" });
  admin.resolveAdmin.mockResolvedValue({ isSuperAdmin: false, permissions: [] });
});

describe("GiftService.send 资金去向", () => {
  it("普通开播房：礼物流向房主，并按实际到账全额累计到场次收益", async () => {
    roomStore.getRoom.mockResolvedValue(NORMAL);
    await new GiftService().send(input("room_n"));
    expect(wallet.transferCoins.mock.calls[0].slice(0, 3)).toEqual(["u_fan", "u_streamer", 10]);
    expect(liveSession.addGiftToLiveSession).toHaveBeenCalledWith("room_n", 10);
  });

  it("导入频道：打赏归平台账户，不进导入它的管理员个人钱包，也不计入主播场次", async () => {
    roomStore.getRoom.mockResolvedValue(REDIRECT);
    await new GiftService().send(input("room_r"));
    expect(wallet.transferCoins.mock.calls[0].slice(0, 3)).toEqual(["u_fan", "platform", 10]);
    expect(liveSession.addGiftToLiveSession).not.toHaveBeenCalled();
  });

  it("不能给自己送礼", async () => {
    roomStore.getRoom.mockResolvedValue(NORMAL);
    await expect(new GiftService().send(input("room_n", "u_streamer"))).rejects.toMatchObject({
      code: ErrorCode.FORBIDDEN,
    });
    expect(wallet.transferCoins).not.toHaveBeenCalled();
  });

  it("超管账号不能送礼", async () => {
    roomStore.getRoom.mockResolvedValue(NORMAL);
    admin.resolveAdmin.mockResolvedValue({ isSuperAdmin: true, permissions: ["*"] });
    await expect(new GiftService().send(input("room_n", "u_admin"))).rejects.toMatchObject({
      code: ErrorCode.FORBIDDEN,
    });
    expect(wallet.transferCoins).not.toHaveBeenCalled();
  });

  it("余额不足：不转账", async () => {
    roomStore.getRoom.mockResolvedValue(NORMAL);
    wallet.getBalance.mockResolvedValue({ coins: 1 });
    await expect(new GiftService().send(input("room_n"))).rejects.toMatchObject({
      code: ErrorCode.INSUFFICIENT_BALANCE,
    });
    expect(wallet.transferCoins).not.toHaveBeenCalled();
  });
});
