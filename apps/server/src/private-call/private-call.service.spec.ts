import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * PrivateCallService 单测（1v1 私密通话）——四类约束：
 *   1. 隐私边界：非当事人拿不到 callId（callId 可拼出流地址）
 *   2. 发起者取 callId：双端按 myCall.callId 挂断/取消，服务端必须下发该字段
 *   3. 资金托管：申请时只冻结发起者自己的钱；拒绝 / 取消 / 超时解冻退回；接通后结束才结算给主播
 *   4. 资金操作先于状态变更：失败时状态不变、可重试，钱不会丢也不会重复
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
// 查库函数用桩；busyView / idleView / waitHint 是纯函数，用真实实现（要测的正是「公开状态里带了什么」）
vi.mock("./pv-store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./pv-store")>()),
  ...store,
}));

const roomStore = vi.hoisted(() => ({ getRoom: vi.fn() }));
vi.mock("../common/room-store", () => roomStore);

// 存量（未托管）记录退款时，房间已删则回查入账流水（q1）找收款方
vi.mock("../common/mysql", () => ({ q1: vi.fn(async () => null) }));

const userPerms = vi.hoisted(() => ({ hasPerm: vi.fn(async () => true) }));
vi.mock("../common/user-perms", () => userPerms);

const lock = vi.hoisted(() => ({
  acquireLock: vi.fn(async () => vi.fn(async () => undefined)),
}));
vi.mock("../common/lock", () => lock);

const wallet = vi.hoisted(() => ({
  escrowCoins: vi.fn(async () => ({ coinsAfter: 0, frozenAfter: 0 })),
  releaseEscrow: vi.fn(async () => ({ coinsAfter: 0, frozenAfter: 0 })),
  settleEscrow: vi.fn(async () => ({ payerFrozenAfter: 0, payeeAfter: 0 })),
  transferCoins: vi.fn(async () => ({ fromAfter: 0, toAfter: 0 })),
  PLATFORM_USER_ID: "platform",
}));
vi.mock("../common/wallet-store", () => wallet);

const bus = vi.hoisted(() => ({ publishEvent: vi.fn() }));
vi.mock("../common/event-bus", () => ({
  EVT: { PV_UPDATED: "pv.updated", PV_BUSY: "pv.busy" },
  publishEvent: bus.publishEvent,
}));

const busyEvents = () => bus.publishEvent.mock.calls.filter((c) => c[0] === "pv.busy").map((c) => c[1]);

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

/** 一条通话记录（pv-store 的 PrivateCall 形态）；默认是走托管的新记录 */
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
    escrowed: true,
    ownerId: "u_owner",
    ...over,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  roomStore.getRoom.mockResolvedValue(ROOM);
  store.listRoomPrivateCalls.mockResolvedValue([]);
  store.findActiveCallOfRoom.mockResolvedValue(undefined);
  store.findOpenCallOfUser.mockResolvedValue(undefined);
  store.createPrivateCall.mockReset();
  wallet.escrowCoins.mockResolvedValue({ coinsAfter: 0, frozenAfter: 500 });
  wallet.releaseEscrow.mockResolvedValue({ coinsAfter: 500, frozenAfter: 0 });
  wallet.settleEscrow.mockResolvedValue({ payerFrozenAfter: 0, payeeAfter: 500 });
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

  it("主播忙碌状态对所有人公开：有剩余时间，但没有通话 id、没有在和谁通话", async () => {
    const expiresAt = Date.now() + 5 * 60_000;
    store.listRoomPrivateCalls.mockResolvedValue([
      callOf({ status: "active", expiresAt, approvedAt: Date.now() - 60_000 }),
    ]);
    for (const viewer of ["u_stranger", "u_owner", "u_caller"]) {
      const v = await svc().roomView("room_1", viewer);
      expect(v.busy).toMatchObject({ roomId: "room_1", inCall: true, expiresAt, minutes: 30 });
      expect(JSON.stringify(v.busy)).not.toContain("pv_abc");
      expect(JSON.stringify(v.busy)).not.toContain("u_caller");
      expect(JSON.stringify(v.busy)).not.toContain("来电者");
    }
    // 没有进行中的通话 → null
    store.listRoomPrivateCalls.mockResolvedValue([callOf()]);
    expect((await svc().roomView("room_1", "u_stranger")).busy).toBeNull();
  });

  it("发起者：myCall 同步下发 callId（= id）与推流地址；不泄露资金托管的内部字段", async () => {
    store.listRoomPrivateCalls.mockResolvedValue([callOf()]);
    const v = await svc().roomView("room_1", "u_caller");
    expect(v.myCall?.callId).toBe("pv_abc");
    expect(v.myCall?.id).toBe("pv_abc");
    expect(v.myCall?.whipUrl).toContain("pv_abc");
    expect(v.pendingCount).toBe(1);
    expect(v.myCall).not.toHaveProperty("escrowed");
  });

  it("房主：拿到待审批队列（含 id），但自己没有 myCall", async () => {
    store.listRoomPrivateCalls.mockResolvedValue([callOf()]);
    const v = await svc().roomView("room_1", "u_owner");
    expect(v.isOwner).toBe(true);
    expect(v.ownerView?.pending.map((p) => p.id)).toEqual(["pv_abc"]);
    expect(v.myCall).toBeNull();
  });
});

describe("PrivateCallService.apply：申请即冻结（钱不进主播钱包）", () => {
  it("先冻结发起者的钱，再建单；记录标记为托管并记下当时的房主", async () => {
    const order: string[] = [];
    wallet.escrowCoins.mockImplementation(async () => {
      order.push("escrow");
      return { coinsAfter: 0, frozenAfter: 500 };
    });
    store.createPrivateCall.mockImplementation(async (input: Record<string, unknown>) => {
      order.push("create");
      return callOf({ id: input.id, escrowed: input.escrowed, ownerId: input.ownerId });
    });
    const r = await svc().apply("room_1", "u_caller", "来电者", 0);

    expect(order).toEqual(["escrow", "create"]);
    const [payer, amount, type, refId] = wallet.escrowCoins.mock.calls[0];
    expect([payer, amount, type]).toEqual(["u_caller", 500, "pv_pay"]);
    expect(store.createPrivateCall.mock.calls[0][0]).toMatchObject({
      id: refId,
      escrowed: true,
      ownerId: "u_owner",
      priceCoins: 500,
    });
    expect(r.message.callId).toBe(refId);
    // 关键：申请阶段不向主播转账（旧流程在这里就把钱转走了）
    expect(wallet.transferCoins).not.toHaveBeenCalled();
    expect(wallet.settleEscrow).not.toHaveBeenCalled();
  });

  it("余额不足 → INSUFFICIENT_BALANCE，不建单", async () => {
    wallet.escrowCoins.mockRejectedValueOnce(Object.assign(new Error("insufficient"), { code: "INSUFFICIENT_BALANCE" }));
    await expect(svc().apply("room_1", "u_caller", "来电者", 0)).rejects.toMatchObject({
      code: ErrorCode.INSUFFICIENT_BALANCE,
    });
    expect(store.createPrivateCall).not.toHaveBeenCalled();
  });

  it("冻结成功但建单失败 → 立刻把冻结的钱解冻回去", async () => {
    store.createPrivateCall.mockRejectedValueOnce(new Error("db down"));
    await expect(svc().apply("room_1", "u_caller", "来电者", 0)).rejects.toThrow("db down");
    expect(wallet.releaseEscrow).toHaveBeenCalledTimes(1);
    expect(wallet.releaseEscrow.mock.calls[0].slice(0, 3)).toEqual([expect.any(String), 500, "pv_refund"]);
  });

  it("已有进行中的申请 → 拒绝，不冻结", async () => {
    store.findOpenCallOfUser.mockResolvedValueOnce(callOf() as never);
    await expect(svc().apply("room_1", "u_caller", "来电者", 0)).rejects.toMatchObject({ code: ErrorCode.CONFLICT });
    expect(wallet.escrowCoins).not.toHaveBeenCalled();
  });

  it("主播正在和别人通话 → 不接受新申请（不冻结钱），并告知还要等多久", async () => {
    store.findActiveCallOfRoom.mockResolvedValueOnce(
      callOf({ id: "pv_other", userId: "u_other", status: "active", expiresAt: Date.now() + 125_000 }) as never,
    );
    const e = await svc().apply("room_1", "u_caller", "来电者", 0).catch((err) => err);
    expect(e).toMatchObject({ code: ErrorCode.CONFLICT });
    expect(e.message).toContain("主播正在私密通话中");
    expect(e.message).toContain("2 分");
    // 不泄露正在通话的是谁
    expect(e.message).not.toContain("u_other");
    expect(wallet.escrowCoins).not.toHaveBeenCalled();
    expect(store.createPrivateCall).not.toHaveBeenCalled();
  });
});

describe("PrivateCallService 房间公开状态（pv.busy）", () => {
  it("接通 → 广播「主播通话中 + 到期时间」，载荷不含通话 id / 发起人", async () => {
    store.getPrivateCall.mockResolvedValue(callOf({ minutes: 30 }));
    await svc().approve("pv_abc", "u_owner");
    const [msg] = busyEvents();
    expect(busyEvents()).toHaveLength(1);
    expect(msg).toMatchObject({ roomId: "room_1", inCall: true, minutes: 30 });
    expect(msg.expiresAt - Date.now()).toBeGreaterThan(29 * 60_000);
    expect(JSON.stringify(msg)).not.toContain("pv_abc");
    expect(JSON.stringify(msg)).not.toContain("u_caller");
  });

  it("挂断进行中的通话 → 广播「主播空闲」", async () => {
    store.getPrivateCall.mockResolvedValue(callOf({ status: "active", expiresAt: Date.now() + 60_000 }));
    await svc().end("pv_abc", "u_caller");
    expect(busyEvents()).toEqual([expect.objectContaining({ roomId: "room_1", inCall: false })]);
  });

  it("拒绝 / 取消待审批的申请：不改变主播忙碌状态，不发 pv.busy", async () => {
    store.getPrivateCall.mockResolvedValue(callOf());
    await svc().reject("pv_abc", "u_owner");
    await svc().end("pv_def", "u_caller").catch(() => undefined);
    expect(busyEvents()).toHaveLength(0);
  });

  it("到期自动挂断 → 广播「主播空闲」", async () => {
    const expired = callOf({ status: "active", expiresAt: Date.now() - 1000 });
    store.listActivePrivateCalls.mockResolvedValue([expired]);
    store.getPrivateCall.mockResolvedValue(expired);
    await svc().sweepExpired();
    expect(busyEvents()).toEqual([expect.objectContaining({ roomId: "room_1", inCall: false })]);
  });
});

describe("PrivateCallService 退回（拒绝 / 取消）：解冻发起者自己的钱", () => {
  it("主播拒绝：先解冻、后落状态；不经过主播的余额", async () => {
    const order: string[] = [];
    store.getPrivateCall.mockResolvedValue(callOf());
    wallet.releaseEscrow.mockImplementation(async () => {
      order.push("release");
      return { coinsAfter: 500, frozenAfter: 0 };
    });
    store.setPrivateCallStatus.mockImplementation(async () => {
      order.push("status");
    });
    await svc().reject("pv_abc", "u_owner");

    expect(order).toEqual(["release", "status"]);
    expect(wallet.releaseEscrow.mock.calls[0]).toEqual(["u_caller", 500, "pv_refund", "pv_abc"]);
    expect(wallet.transferCoins).not.toHaveBeenCalled();
  });

  it("解冻时系统异常：状态保持 pending、不发事件，可重试", async () => {
    store.getPrivateCall.mockResolvedValue(callOf());
    wallet.releaseEscrow.mockRejectedValueOnce(new Error("db down"));
    await expect(svc().reject("pv_abc", "u_owner")).rejects.toMatchObject({ code: ErrorCode.INTERNAL });
    expect(store.setPrivateCallStatus).not.toHaveBeenCalled();
    expect(bus.publishEvent).not.toHaveBeenCalled();
  });

  it("发起者取消待审批的申请 → 同样解冻退回", async () => {
    store.getPrivateCall.mockResolvedValue(callOf());
    await svc().end("pv_abc", "u_caller");
    expect(wallet.releaseEscrow).toHaveBeenCalledWith("u_caller", 500, "pv_refund", "pv_abc");
    expect(store.setPrivateCallStatus).toHaveBeenCalledWith("pv_abc", "rejected", { endedBy: "u_caller" });
  });

  it("升级前创建的存量记录（未托管）：沿用「主播 → 发起者」反向转账退款", async () => {
    store.getPrivateCall.mockResolvedValue(callOf({ escrowed: false, ownerId: undefined }));
    await svc().reject("pv_abc", "u_owner");
    expect(wallet.releaseEscrow).not.toHaveBeenCalled();
    expect(wallet.transferCoins.mock.calls[0].slice(0, 3)).toEqual(["u_owner", "u_caller", 500]);
  });

  it("存量记录：房间已删且查不到入账流水 → 必须报错而不是静默不退款", async () => {
    store.getPrivateCall.mockResolvedValue(callOf({ escrowed: false, ownerId: undefined }));
    roomStore.getRoom.mockResolvedValue(null);
    await expect(svc().end("pv_abc", "u_caller")).rejects.toMatchObject({ code: ErrorCode.INTERNAL });
    expect(store.setPrivateCallStatus).not.toHaveBeenCalled();
  });

  it("托管记录：即使房间已删，也能直接退（钱本来就在发起者账上）", async () => {
    store.getPrivateCall.mockResolvedValue(callOf());
    roomStore.getRoom.mockResolvedValue(null);
    await expect(svc().end("pv_abc", "u_caller")).resolves.toBeUndefined();
    expect(wallet.releaseEscrow).toHaveBeenCalledWith("u_caller", 500, "pv_refund", "pv_abc");
  });
});

describe("PrivateCallService 结算（接通过之后结束）", () => {
  it("挂断进行中的通话：先把托管的钱结算给申请时记下的房主，再落状态", async () => {
    const order: string[] = [];
    store.getPrivateCall.mockResolvedValue(callOf({ status: "active", expiresAt: Date.now() + 60_000 }));
    // 房间在此期间换了主人：结算对象仍是申请时的房主
    roomStore.getRoom.mockResolvedValue({ ...ROOM, ownerId: "u_new_owner" });
    wallet.settleEscrow.mockImplementation(async () => {
      order.push("settle");
      return { payerFrozenAfter: 0, payeeAfter: 500 };
    });
    store.setPrivateCallStatus.mockImplementation(async () => {
      order.push("status");
    });
    await svc().end("pv_abc", "u_caller");

    expect(order).toEqual(["settle", "status"]);
    expect(wallet.settleEscrow.mock.calls[0]).toEqual(["u_caller", "u_owner", 500, "pv_income", "pv_abc"]);
    expect(wallet.releaseEscrow).not.toHaveBeenCalled();
  });

  it("结算失败：通话仍是 active（可重试），不落 ended", async () => {
    store.getPrivateCall.mockResolvedValue(callOf({ status: "active" }));
    wallet.settleEscrow.mockRejectedValueOnce(new Error("db down"));
    await expect(svc().end("pv_abc", "u_owner")).rejects.toMatchObject({ code: ErrorCode.INTERNAL });
    expect(store.setPrivateCallStatus).not.toHaveBeenCalled();
  });
});

describe("PrivateCallService.sweepExpired：到期挂断 / 超时取消", () => {
  it("active 过期 → 结算给主播 + 自动挂断", async () => {
    const expired = callOf({ status: "active", expiresAt: Date.now() - 1000 });
    store.listActivePrivateCalls.mockResolvedValue([expired]);
    store.getPrivateCall.mockResolvedValue(expired);
    await svc().sweepExpired();
    expect(wallet.settleEscrow).toHaveBeenCalledWith("u_caller", "u_owner", 500, "pv_income", "pv_abc");
    expect(store.setPrivateCallStatus).toHaveBeenCalledWith("pv_abc", "ended", { endedBy: "system:expired" });
  });

  it("pending 超 15 分钟 → 解冻退回 + 自动取消", async () => {
    const stale = callOf({ createdAt: Date.now() - 16 * 60_000 });
    store.listActivePrivateCalls.mockResolvedValue([stale]);
    store.getPrivateCall.mockResolvedValue(stale);
    await svc().sweepExpired();
    expect(wallet.releaseEscrow).toHaveBeenCalledWith("u_caller", 500, "pv_refund", "pv_abc");
    expect(store.setPrivateCallStatus).toHaveBeenCalledWith("pv_abc", "rejected", { endedBy: "system:pending_timeout" });
  });

  it("某一条资金操作失败：该条保持原状态，不影响同轮其余通话", async () => {
    const bad = callOf({ id: "pv_bad", createdAt: Date.now() - 16 * 60_000 });
    const good = callOf({ id: "pv_good", status: "active", expiresAt: Date.now() - 1000 });
    store.listActivePrivateCalls.mockResolvedValue([bad, good]);
    store.getPrivateCall.mockImplementation(async (id: string) => (id === "pv_bad" ? bad : good));
    wallet.releaseEscrow.mockRejectedValueOnce(new Error("db down"));
    await svc().sweepExpired();
    expect(store.setPrivateCallStatus).toHaveBeenCalledTimes(1);
    expect(store.setPrivateCallStatus).toHaveBeenCalledWith("pv_good", "ended", { endedBy: "system:expired" });
  });
});

describe("PrivateCallService.approve", () => {
  it("同房已有一路进行中的私密通话 → 拒绝接通第二路", async () => {
    store.getPrivateCall.mockResolvedValue(callOf());
    store.findActiveCallOfRoom.mockResolvedValue(callOf({ id: "pv_other", status: "active" }) as never);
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
