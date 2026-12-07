import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** 充值订单自动过期：每分钟把超时没完成的订单置为已过期 */
const store = vi.hoisted(() => ({ expireStalePaymentOrders: vi.fn() }));

vi.mock("../common/payment-store", () => ({ expireStalePaymentOrders: store.expireStalePaymentOrders }));

import { OrderExpireService } from "./order-expire.service";

beforeEach(() => {
  vi.clearAllMocks();
  store.expireStalePaymentOrders.mockResolvedValue(0);
});
afterEach(() => {
  vi.useRealTimers();
});

describe("OrderExpireService", () => {
  it("网关订单 30 分钟、收款码订单 2 小时没付就作废；返回关了几笔", async () => {
    const svc = new OrderExpireService();
    store.expireStalePaymentOrders.mockResolvedValue(3);
    expect(await svc.tick()).toBe(3);
    expect(store.expireStalePaymentOrders).toHaveBeenCalledWith({
      gatewayTtlMs: 30 * 60_000,
      manualTtlMs: 120 * 60_000,
    });
  });

  it("数据库出错：这一轮跳过（不抛出去），下一分钟再试", async () => {
    const svc = new OrderExpireService();
    store.expireStalePaymentOrders.mockRejectedValueOnce(new Error("db down"));
    await expect(svc.tick()).resolves.toBe(0);
    store.expireStalePaymentOrders.mockResolvedValueOnce(2);
    expect(await svc.tick()).toBe(2);
    expect(store.expireStalePaymentOrders).toHaveBeenCalledTimes(2);
  });

  it("上一轮还没跑完时不重入", async () => {
    const svc = new OrderExpireService();
    let release!: (n: number) => void;
    store.expireStalePaymentOrders.mockImplementationOnce(() => new Promise<number>((r) => (release = r)));
    const first = svc.tick();
    expect(await svc.tick()).toBe(0); // 第一轮还没回来
    expect(store.expireStalePaymentOrders).toHaveBeenCalledTimes(1);
    release(1);
    expect(await first).toBe(1);
  });

  it("每 60 秒跑一次；服务停止后不再跑", async () => {
    vi.useFakeTimers();
    const svc = new OrderExpireService();
    const tick = vi.spyOn(svc, "tick").mockResolvedValue(0);
    svc.onModuleInit();
    await vi.advanceTimersByTimeAsync(59_999);
    expect(tick).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(tick).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(tick).toHaveBeenCalledTimes(2);
    svc.onModuleDestroy();
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(tick).toHaveBeenCalledTimes(2);
  });
});
