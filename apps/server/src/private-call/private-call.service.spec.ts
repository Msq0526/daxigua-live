import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * PrivateCallService 单测（1v1 私密通话）——聚焦三类曾出过事故的约束：
 *   1. 隐私边界：非当事人拿不到 callId（callId 可拼出不鉴权的流地址）
 *   2. 发起者取 callId：双端按 myCall.callId 挂断/取消，服务端必须下发该字段
 *   3. 退款顺序：先退款后落状态——退款失败时状态保持 pending，可重试，用户不会丢钱
 * 全部依赖 mock，不连真实 DB/Redis。
 */
const store = vi.hoisted(() => ({
  createPrivateCall: vi.fn(),
  findActiveCallOfRoom: vi.fn(async () => undefined),
  findOpenCallOfUser: vi.fn(async () => undefined),
  getPrivateCall: vi.fn(),
  listActivePrivateCalls: vi.fn(async () => []),
  listRoomPrivateCalls: vi.fn(async () => []),
  setPrivateCallStatus: vi.fn(async () => undefined),
}));
vi.mock("./pv-store", () => store);

const roomStore = vi.hoisted(() => ({ getRoom: vi.fn() }));
vi.mock("../common/room-store", () => roomStore);

// refundToUser 在房间已删时回查入账流水（q1）找收款方——这里桩成「查不到」
vi.mock("../common/mysql", () => ({ q1: vi.fn(async () => null) }));

const userPerms = vi.hoisted(() => ({ hasPerm: vi.fn(async () => true) }));
vi.mock("../common/user-perms", () => userPerms);

const lock = vi.hoisted(() => ({
  acquireLock: vi.fn(async () => vi.fn(async () => undefined)),
}));
vi.mock("../common/lock", () => lock);

const wallet = vi.hoisted(() => ({
  getBalance: vi.fn(async () => ({ coins: 10_000 })),
  transferCoins: vi.fn(async () => ({ fromAfter: 0, toAfter: 0 })),
}));
vi.mock("../common/wallet-store", () => wallet);

const bus = vi.hoisted(() => ({ publishEvent: vi.fn() }));
vi.mock("../common/event-bus", () => ({ EVT: { PV_UPDATED: "pv.updated" }, publishEvent: bus.publishEvent }));

vi.mock("../common/admin", () => ({
  resolveAdmin: vi.fn(async () => ({ isSuperAdmin: false, permissions: [] as string[] })),
}));

const system = vi.hoisted(() => ({
  getConfig: vi.fn(async () => ({ pv_enabled: "true" })),
}));
vi.mock("../system/system.service", () => ({
  SystemService: class {
    getConfig = system.getConfig;
  },
}));

import { ErrorCode } from "@starlive/shared";
import { PrivateCallService } from "./private-call.service";

const ROOM = { id: "room_1", ownerId: "u_owner", roomType: "normal", status: "active" };

/** 一条 pending 通话记录（pv-store 的 PrivateCall 形态） */
function callOf(over: Record<string, unknown> = {}) {
  return {
    id: "pv_abc",
    roomId: "room_1",
    userId: "u_caller",
    userName: "来电者",
    minutes: 30,
    priceCoins: 500,
    status: "pending",
    createdAt: Date.now(),
    ...over,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  roomStore.getRoom.mockResolvedValue(ROOM);
  store.listRoomPrivateCalls.mockResolvedValue([]);
  store.findActiveCallOfRoom.mockResolvedValue(undefined);
  store.findOpenCallOfUser.mockResolvedValue(undefined);
  wallet.getBalance.mockResolvedValue({ coins: 10_000 });
  wallet.transferCoins.mockResolvedValue({ fromAfter: 0, toAfter: 0 });
});

const svc = () => new PrivateCallService({ getConfig: system.getConfig } as never);

describe("PrivateCallService.roomView 隐私边界", () => {
  it("同房旁观者：拿不到 callId / 谁在通话 / 待审批数量", async () => {
    store.listRoomPrivateCalls.mockResolvedValue([
      callOf({ status: "active", expiresAt: Date.now() + 60_000 }),
      callOf({ id: "pv_def", userId: "u_caller2" }),
    ]);
    const v = await svc().roomView("room_1", "u_stranger");
    expect(v.active).toBeNull();
    expect(v.pendingCount).toBe(0);
    expect(v.myCall).toBeNull();
    expect(v.ownerView).toBeNull();
    // 整个响应里不得出现任何通话 id
    expect(JSON.stringify(v)).not.toContain("pv_abc");
    expect(JSON.stringify(v)).not.toContain("pv_def");
  });

  it("发起者：myCall 同步下发 callId（= id）与推流地址", async () => {
    store.listRoomPrivateCalls.mockResolvedValue([callOf()]);
    const v = await svc().roomView("room_1", "u_caller");
    expect(v.myCall?.callId).toBe("pv_abc");
    expect(v.myCall?.id).toBe("pv_abc");
    expect(v.myCall?.whipUrl).toContain("pv_abc");
    // 当事人能看到待审批数量
    expect(v.pendingCount).toBe(1);
  });

  it("房主：拿到待审批队列（含 id），但自己没有 myCall", async () => {
    store.listRoomPrivateCalls.mockResolvedValue([callOf()]);
    const v = await svc().roomView("room_1", "u_owner");
    expect(v.isOwner).toBe(true);
    expect(v.ownerView?.pending.map((p) => p.id)).toEqual(["pv_abc"]);
    expect(v.myCall).toBeNull();
  });
});

describe("PrivateCallService 退款顺序", () => {
  it("主播拒绝：先退款、后落状态", async () => {
    const order: string[] = [];
    store.getPrivateCall.mockResolvedValue(callOf());
    wallet.transferCoins.mockImplementation(async () => {
      order.push("refund");
      return { fromAfter: 0, toAfter: 0 };
    });
    store.setPrivateCallStatus.mockImplementation(async () => {
      order.push("status");
    });
    await svc().reject("pv_abc", "u_owner");
    expect(order[0]).toBe("refund");
    expect(order[1]).toBe("status");
    // 退款方向：房主 → 发起者，金额 = 整档价格
    const [from, to, amount] = wallet.transferCoins.mock.calls[0];
    expect([from, to, amount]).toEqual(["u_owner", "u_caller", 500]);
  });

  it("主播拒绝但退款失败（如主播已把钱花掉）：状态保持 pending，可重试，不丢钱", async () => {
    store.getPrivateCall.mockResolvedValue(callOf());
    wallet.transferCoins.mockRejectedValueOnce(Object.assign(new Error("insufficient"), {
      code: "INSUFFICIENT_BALANCE",
    }));
    await expect(svc().reject("pv_abc", "u_owner")).rejects.toMatchObject({ code: ErrorCode.INTERNAL });
    expect(store.setPrivateCallStatus).not.toHaveBeenCalled();
    expect(bus.publishEvent).not.toHaveBeenCalled();
  });

  it("房间已被删除：发起者取消时若解析不到收款方，必须报错而不是静默不退款", async () => {
    store.getPrivateCall.mockResolvedValue(callOf());
    roomStore.getRoom.mockResolvedValue(null);
    // 入账流水也查不到（q1 桩成 null）→ 无法退款 → 抛错，状态保持 pending 可人工介入
    await expect(svc().end("pv_abc", "u_caller")).rejects.toMatchObject({ code: ErrorCode.INTERNAL });
    expect(store.setPrivateCallStatus).not.toHaveBeenCalled();
  });
});

describe("PrivateCallService.approve", () => {
  it("同房已有一路进行中的私密通话 → 拒绝接通第二路", async () => {
    store.getPrivateCall.mockResolvedValue(callOf());
    store.findActiveCallOfRoom.mockResolvedValue(callOf({ id: "pv_other", status: "active" }));
    await expect(svc().approve("pv_abc", "u_owner")).rejects.toMatchObject({ code: ErrorCode.CONFLICT });
    expect(store.setPrivateCallStatus).not.toHaveBeenCalled();
  });

  it("正常接通：expires_at = 接通时刻 + 档位分钟数", async () => {
    store.getPrivateCall.mockResolvedValue(callOf({ minutes: 30 }));
    const before = Date.now();
    await svc().approve("pv_abc", "u_owner");
    const [id, status, patch] = store.setPrivateCallStatus.mock.calls[0];
    expect([id, status]).toEqual(["pv_abc", "active"]);
    expect(patch.expiresAt - before).toBeGreaterThanOrEqual(30 * 60_000 - 1000);
    expect(patch.expiresAt - before).toBeLessThanOrEqual(30 * 60_000 + 5000);
  });
});
