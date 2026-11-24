import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * MicService 连麦费的资金托管（全部依赖 mock，不连 DB/Redis）：
 *   申请 → 冻结申请人自己的钱；拒绝 / 取消 / 超时 → 解冻退回；上麦后下麦 → 结算给房主。
 * 关键约束：
 *   - 申请阶段不向房主转账（旧流程钱直接进房主可用余额，房主花掉后拒绝就没法退）
 *   - 资金操作先于状态变更：失败时状态不变、可重试
 *   - 升级前创建的存量记录（未托管）沿用旧的反向转账退款
 *   - 定时清理：超时未审批自动退、房间停播自动结算下麦（旧逻辑两者都会一直挂着）
 */
const store = vi.hoisted(() => ({
  countActiveMic: vi.fn(async () => 0),
  createMicApplication: vi.fn(),
  findActiveMicAnywhere: vi.fn(async () => undefined),
  findActiveMicOfUser: vi.fn(async () => undefined),
  findActiveMicOfUserAnywhere: vi.fn(async () => undefined),
  getMicApplication: vi.fn(async () => undefined),
  listOpenMicApplications: vi.fn(async () => []),
  listRoomMic: vi.fn(async () => []),
  setMicStatus: vi.fn(async () => undefined),
  usedSeatNos: vi.fn(async () => []),
}));
vi.mock("../common/mic-store", () => store);

const roomStore = vi.hoisted(() => ({ getRoom: vi.fn() }));
vi.mock("../common/room-store", () => roomStore);

const level = vi.hoisted(() => ({ consumeFreeMic: vi.fn(async () => false) }));
vi.mock("../common/level-store", () => level);

const wallet = vi.hoisted(() => ({
  escrowCoins: vi.fn(async () => ({ coinsAfter: 0, frozenAfter: 0 })),
  releaseEscrow: vi.fn(async () => ({ coinsAfter: 0, frozenAfter: 0 })),
  settleEscrow: vi.fn(async () => ({ payerFrozenAfter: 0, payeeAfter: 0 })),
  transferCoins: vi.fn(async () => ({ fromAfter: 0, toAfter: 0 })),
}));
vi.mock("../common/wallet-store", () => wallet);

vi.mock("../common/lock", () => ({
  acquireLock: vi.fn(async () => vi.fn(async () => undefined)),
}));

vi.mock("../common/event-bus", () => ({ EVT: { MIC_UPDATED: "mic.updated" }, publishEvent: vi.fn() }));

vi.mock("../common/admin", () => ({
  resolveAdmin: vi.fn(async () => ({ isSuperAdmin: false, permissions: [] as string[] })),
  isAdminUser: vi.fn(async () => false),
}));

const system = vi.hoisted(() => ({
  getConfig: vi.fn(async () => ({ mic_enabled: "true", mic_price_coins: "100", mic_max_seats: "3" })),
}));
vi.mock("../system/system.service", () => ({
  SystemService: class {
    getConfig = system.getConfig;
  },
}));

import { ErrorCode } from "@starlive/shared";
import type { MicApplication } from "../common/mic-store";
import { MicService } from "./mic.service";

const ROOM = { id: "room_1", ownerId: "u_owner", roomType: "normal", status: "active" };

function appOf(over: Partial<MicApplication> = {}): MicApplication {
  return {
    id: "mic_abc",
    roomId: "room_1",
    userId: "u_guest",
    userName: "观众",
    seatNo: 1,
    priceCoins: 100,
    freeMic: 0,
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
  level.consumeFreeMic.mockResolvedValue(false);
  store.createMicApplication.mockReset();
  wallet.escrowCoins.mockResolvedValue({ coinsAfter: 0, frozenAfter: 100 });
  wallet.releaseEscrow.mockResolvedValue({ coinsAfter: 100, frozenAfter: 0 });
  wallet.settleEscrow.mockResolvedValue({ payerFrozenAfter: 0, payeeAfter: 100 });
  wallet.transferCoins.mockResolvedValue({ fromAfter: 0, toAfter: 0 });
});

const svc = () => new MicService({ getConfig: system.getConfig } as never);

describe("MicService.apply：申请即冻结申请人的钱", () => {
  it("付费申请：先冻结、后建单；记录标记为托管并记下当时的房主；不向房主转账", async () => {
    const order: string[] = [];
    wallet.escrowCoins.mockImplementation(async () => {
      order.push("escrow");
      return { coinsAfter: 0, frozenAfter: 100 };
    });
    store.createMicApplication.mockImplementation(async (input: Record<string, unknown>) => {
      order.push("create");
      return appOf({ id: input.id as string });
    });
    const r = await svc().apply("room_1", "u_guest", "观众");

    expect(order).toEqual(["escrow", "create"]);
    const [payer, amount, type, refId] = wallet.escrowCoins.mock.calls[0];
    expect([payer, amount, type]).toEqual(["u_guest", 100, "mic_pay"]);
    expect(store.createMicApplication.mock.calls[0][0]).toMatchObject({
      id: refId,
      priceCoins: 100,
      freeMic: 0,
      escrowed: true,
      ownerId: "u_owner",
    });
    expect(r.priceCoins).toBe(100);
    expect(wallet.transferCoins).not.toHaveBeenCalled();
  });

  it("用了当月免费连麦次数：不冻结、不记费用", async () => {
    level.consumeFreeMic.mockResolvedValue(true);
    store.createMicApplication.mockImplementation(async (input: Record<string, unknown>) => appOf({ id: input.id as string }));
    await svc().apply("room_1", "u_guest", "观众");
    expect(wallet.escrowCoins).not.toHaveBeenCalled();
    expect(store.createMicApplication.mock.calls[0][0]).toMatchObject({ priceCoins: 0, freeMic: 1, escrowed: false });
  });

  it("余额不足 → INSUFFICIENT_BALANCE，不建单", async () => {
    wallet.escrowCoins.mockRejectedValueOnce(Object.assign(new Error("insufficient"), { code: "INSUFFICIENT_BALANCE" }));
    await expect(svc().apply("room_1", "u_guest", "观众")).rejects.toMatchObject({
      code: ErrorCode.INSUFFICIENT_BALANCE,
    });
    expect(store.createMicApplication).not.toHaveBeenCalled();
  });

  it("冻结成功但建单失败 → 立刻把冻结的钱解冻回去", async () => {
    store.createMicApplication.mockRejectedValueOnce(new Error("db down"));
    await expect(svc().apply("room_1", "u_guest", "观众")).rejects.toMatchObject({ code: ErrorCode.INTERNAL });
    expect(wallet.releaseEscrow).toHaveBeenCalledTimes(1);
    expect(wallet.releaseEscrow.mock.calls[0].slice(0, 3)).toEqual([expect.any(String), 100, "mic_refund"]);
  });
});

describe("MicService 退回（拒绝 / 取消）", () => {
  it("房主拒绝：先解冻、后落状态；不经过房主余额", async () => {
    const order: string[] = [];
    store.getMicApplication.mockResolvedValue(appOf());
    wallet.releaseEscrow.mockImplementation(async () => {
      order.push("release");
      return { coinsAfter: 100, frozenAfter: 0 };
    });
    store.setMicStatus.mockImplementation(async () => {
      order.push("status");
    });
    const r = await svc().reject("mic_abc", "u_owner");

    expect(order).toEqual(["release", "status"]);
    expect(wallet.releaseEscrow.mock.calls[0]).toEqual(["u_guest", 100, "mic_refund", "mic_abc"]);
    expect(wallet.transferCoins).not.toHaveBeenCalled();
    expect(r.refunded).toBe(true);
  });

  it("解冻失败：状态保持 pending、不发事件（旧逻辑会先把状态改成 rejected 再吞掉退款失败）", async () => {
    store.getMicApplication.mockResolvedValue(appOf());
    wallet.releaseEscrow.mockRejectedValueOnce(new Error("db down"));
    await expect(svc().reject("mic_abc", "u_owner")).rejects.toMatchObject({ code: ErrorCode.INTERNAL });
    expect(store.setMicStatus).not.toHaveBeenCalled();
  });

  it("申请人取消排队中的申请 → 同样解冻退回", async () => {
    store.getMicApplication.mockResolvedValue(appOf());
    await svc().end("mic_abc", "u_guest");
    expect(wallet.releaseEscrow).toHaveBeenCalledWith("u_guest", 100, "mic_refund", "mic_abc");
    expect(store.setMicStatus).toHaveBeenCalledWith("mic_abc", "rejected");
  });

  it("升级前创建的存量记录（未托管）：沿用「房主 → 申请人」反向转账退款", async () => {
    store.getMicApplication.mockResolvedValue(appOf({ escrowed: false, ownerId: undefined }));
    await svc().reject("mic_abc", "u_owner");
    expect(wallet.releaseEscrow).not.toHaveBeenCalled();
    expect(wallet.transferCoins.mock.calls[0].slice(0, 5)).toEqual(["u_owner", "u_guest", 100, "mic_refund", "mic_refund"]);
  });

  it("免费连麦（priceCoins=0）被拒：不涉及任何资金操作", async () => {
    store.getMicApplication.mockResolvedValue(appOf({ priceCoins: 0, freeMic: 1 }));
    const r = await svc().reject("mic_abc", "u_owner");
    expect(wallet.releaseEscrow).not.toHaveBeenCalled();
    expect(r.refunded).toBe(false);
  });
});

describe("MicService 结算（上麦后下麦）", () => {
  it("下麦：先把托管的钱结算给房主，再落状态；费用不退", async () => {
    const order: string[] = [];
    store.getMicApplication.mockResolvedValue(appOf({ status: "active" }));
    wallet.settleEscrow.mockImplementation(async () => {
      order.push("settle");
      return { payerFrozenAfter: 0, payeeAfter: 100 };
    });
    store.setMicStatus.mockImplementation(async () => {
      order.push("status");
    });
    await svc().end("mic_abc", "u_guest");

    expect(order).toEqual(["settle", "status"]);
    expect(wallet.settleEscrow.mock.calls[0]).toEqual(["u_guest", "u_owner", 100, "mic_income", "mic_abc"]);
    expect(wallet.releaseEscrow).not.toHaveBeenCalled();
  });

  it("结算失败：状态保持 active（可重试），不落 ended", async () => {
    store.getMicApplication.mockResolvedValue(appOf({ status: "active" }));
    wallet.settleEscrow.mockRejectedValueOnce(new Error("db down"));
    await expect(svc().end("mic_abc", "u_owner")).rejects.toMatchObject({ code: ErrorCode.INTERNAL });
    expect(store.setMicStatus).not.toHaveBeenCalled();
  });
});

describe("MicService.sweepStale：不让托管的钱无限期挂着", () => {
  it("待审批超 15 分钟 → 自动取消并退钱", async () => {
    const stale = appOf({ id: "mic_stale", createdAt: Date.now() - 16 * 60_000 });
    store.listOpenMicApplications.mockResolvedValue([stale]);
    store.getMicApplication.mockResolvedValue(stale);
    await svc().sweepStale();
    expect(wallet.releaseEscrow).toHaveBeenCalledWith("u_guest", 100, "mic_refund", "mic_stale");
    expect(store.setMicStatus).toHaveBeenCalledWith("mic_stale", "rejected", { endedBy: "system:pending_timeout" });
  });

  it("在麦上但房间已停播 → 结算给房主并自动下麦", async () => {
    const onMic = appOf({ id: "mic_live", status: "active" });
    store.listOpenMicApplications.mockResolvedValue([onMic]);
    store.getMicApplication.mockResolvedValue(onMic);
    roomStore.getRoom.mockResolvedValue({ ...ROOM, status: "idle" });
    await svc().sweepStale();
    expect(wallet.settleEscrow).toHaveBeenCalledWith("u_guest", "u_owner", 100, "mic_income", "mic_live");
    expect(store.setMicStatus).toHaveBeenCalledWith("mic_live", "ended", { endedBy: "system:room_offline" });
  });

  it("房间仍在正常开播则不动；房间被封禁 → 结算并下麦", async () => {
    const onMic = appOf({ id: "mic_live", status: "active" });
    store.listOpenMicApplications.mockResolvedValue([onMic]);
    store.getMicApplication.mockResolvedValue(onMic);

    // 仍在正常开播：不处理
    roomStore.getRoom.mockResolvedValue(ROOM);
    await svc().sweepStale();
    expect(store.setMicStatus).not.toHaveBeenCalled();
    expect(wallet.settleEscrow).not.toHaveBeenCalled();

    // 房间被封禁：结算并下麦
    roomStore.getRoom.mockResolvedValue({ ...ROOM, banned: true });
    await svc().sweepStale();
    expect(wallet.settleEscrow).toHaveBeenCalledWith("u_guest", "u_owner", 100, "mic_income", "mic_live");
    expect(store.setMicStatus).toHaveBeenCalledWith("mic_live", "ended", { endedBy: "system:room_offline" });
  });

  it("某一条资金操作失败：该条保持原状态，不影响同轮其余记录", async () => {
    const bad = appOf({ id: "mic_bad", createdAt: Date.now() - 16 * 60_000 });
    const good = appOf({ id: "mic_good", createdAt: Date.now() - 17 * 60_000 });
    store.listOpenMicApplications.mockResolvedValue([bad, good]);
    store.getMicApplication.mockImplementation(async (id: string) => (id === "mic_bad" ? bad : good));
    wallet.releaseEscrow.mockRejectedValueOnce(new Error("db down"));
    await svc().sweepStale();
    expect(store.setMicStatus).toHaveBeenCalledTimes(1);
    expect(store.setMicStatus).toHaveBeenCalledWith("mic_good", "rejected", { endedBy: "system:pending_timeout" });
  });
});
