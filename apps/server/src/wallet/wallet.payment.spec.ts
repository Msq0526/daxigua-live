import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * 支付回调链路的关键不变量（wallet.service creditOrder / paymentCallback）：
 *   1) 幂等：同一订单重复回调只入账一次（Redis 分布式锁 + paid 状态短路）
 *   2) 金额：回调金额与订单金额不一致时拒绝入账，且不产生任何资金变动
 *   3) 状态守卫：expired / failed / refunded 订单收到合法回调也必须拒绝（防"关闭单复活"）
 *   4) 订单缺失 / 并发回调只产生一次资金写入
 * 这里 mock payment-store / wallet-store / lock / level-store / redis，
 * 用「写入捕获」代替真实 MySQL，断言资金写入次数 —— 即幂等的本质。
 */
const db = vi.hoisted(() => {
  type OrderStatus = "pending" | "pending_review" | "paid" | "failed" | "refunded" | "expired";
  type Order = {
    id: string;
    userId: string;
    amount: number;
    coins: number;
    provider: string;
    status: OrderStatus;
  };
  const orders = new Map<string, Order>();
  const balanceWrites: Array<{ userId: string; coins: number }> = [];
  const transactions: Array<{ userId: string; type: string; amount: number; meta: string }> = [];
  const statusWrites: Array<{ orderId: string; status: OrderStatus }> = [];
  /** 模拟 Redis SET NX PX 分布式锁 */
  const locks = new Map<string, string>();

  return { orders, balanceWrites, transactions, statusWrites, locks };
});

vi.mock("../common/payment-store", () => ({
  claimPaymentOrder: vi.fn(async () => undefined),
  createPaymentOrder: vi.fn(),
  createWithdrawal: vi.fn(),
  getPaymentOrder: vi.fn(async (id: string) => db.orders.get(id) ?? null),
  getWithdrawal: vi.fn(),
  listPaymentOrders: vi.fn(async () => []),
  listWithdrawals: vi.fn(async () => []),
  setWithdrawalStatus: vi.fn(),
  setPaymentOrderStatus: vi.fn(async (orderId: string, status: never) => {
    db.statusWrites.push({ orderId, status });
    const o = db.orders.get(orderId);
    if (o) o.status = status;
  }),
}));

vi.mock("../common/wallet-store", () => ({
  addTransaction: vi.fn(
    async (userId: string, type: string, amount: number, _after: number, meta: string) => {
      db.transactions.push({ userId, type, amount, meta });
    },
  ),
  applyBalanceDelta: vi.fn(async (userId: string, delta: { coins?: number }) => {
    db.balanceWrites.push({ userId, coins: delta.coins ?? 0 });
  }),
  getBalance: vi.fn(async () => ({ coins: 999, totalRecharged: 0, totalWithdrawn: 0, frozenCoins: 0 })),
}));

vi.mock("../common/lock", () => ({
  acquireLock: vi.fn(async (name: string) => {
    // 真实语义：SET NX PX —— 已被持有时获取失败（返回 null）
    if (db.locks.has(name)) return null;
    db.locks.set(name, "t");
    return async () => {
      db.locks.delete(name);
    };
  }),
}));

vi.mock("../common/redis", () => ({
  redis: vi.fn(() => ({
    hget: vi.fn(async () => null),
    hgetall: vi.fn(async () => ({})),
  })),
}));

vi.mock("../payment/payment.service", () => ({
  PaymentService: class {
    /** 与 MockProvider 一致：直接透传 body（服务端已验签后的语义） */
    verifyCallback(_provider: string, payload: { body: Record<string, unknown> }) {
      return Promise.resolve({
        orderId: String(payload.body.orderId ?? ""),
        amount: Number(payload.body.amount ?? 0),
        providerTradeNo: "mock_trade_no",
      });
    }
  },
}));

vi.mock("../system/system.service", () => ({
  SystemService: class {
    getConfig() {
      return Promise.resolve({ gift_coin_ratio: "100", currency_name: "星币" });
    }
  },
}));

vi.mock("../common/level-store", () => ({
  onRecharge: vi.fn(async () => null),
}));

import { WalletService } from "./wallet.service";
import { PaymentService } from "../payment/payment.service";
import { SystemService } from "../system/system.service";

function seedOrder(partial: { id?: string; amount?: number; status?: never } = {}): string {
  const id = partial.id ?? "ord_test1";
  db.orders.set(id, {
    id,
    userId: "u_payer",
    amount: partial.amount ?? 10,
    coins: 1000,
    provider: "mock",
    status: partial.status ?? "pending",
  });
  return id;
}

function newService(): WalletService {
  return new WalletService(new PaymentService() as never, new SystemService() as never);
}

describe("paymentCallback → creditOrder 幂等 / 金额 / 状态守卫", () => {
  let svc: WalletService;

  beforeEach(() => {
    vi.clearAllMocks();
    db.orders.clear();
    db.locks.clear();
    db.balanceWrites.length = 0;
    db.transactions.length = 0;
    db.statusWrites.length = 0;
    svc = newService();
  });

  it("合法回调 → 入账一次：余额增加、写流水、订单置 paid", async () => {
    const id = seedOrder();
    const r = await svc.paymentCallback("mock", { body: { orderId: id, amount: 10 } });

    expect(r).toEqual({ ok: true });
    expect(db.balanceWrites).toEqual([{ userId: "u_payer", coins: 1000 }]);
    expect(db.transactions).toHaveLength(1);
    expect(db.transactions[0]).toMatchObject({ userId: "u_payer", type: "recharge", amount: 1000 });
    expect(db.statusWrites).toEqual([{ orderId: id, status: "paid" }]);
  });

  it("重复回调 → 幂等：返回 already paid，不重复入账", async () => {
    const id = seedOrder();
    await svc.paymentCallback("mock", { body: { orderId: id, amount: 10 } });
    const second = await svc.paymentCallback("mock", { body: { orderId: id, amount: 10 } });

    expect(second).toMatchObject({ code: 5002 }); // ORDER_ALREADY_PAID
    expect(db.balanceWrites).toHaveLength(1);
    expect(db.transactions).toHaveLength(1);
  });

  it("并发回调 → 分布式锁保证只入账一次", async () => {
    const id = seedOrder();
    const results = await Promise.allSettled([
      svc.paymentCallback("mock", { body: { orderId: id, amount: 10 } }),
      svc.paymentCallback("mock", { body: { orderId: id, amount: 10 } }),
    ]);

    const ok = results.filter((r) => r.status === "fulfilled");
    // 一个成功入账，另一个要么被锁拒绝（系统繁忙）要么幂等短路，但资金写入只能有一次
    expect(ok.length).toBeGreaterThanOrEqual(1);
    expect(db.balanceWrites).toHaveLength(1);
    expect(db.transactions).toHaveLength(1);
    expect(db.statusWrites.filter((w) => w.status === "paid")).toHaveLength(1);
  });

  it("金额不符 → 拒绝入账，无任何资金写入", async () => {
    const id = seedOrder({ amount: 10 });
    await expect(
      svc.paymentCallback("mock", { body: { orderId: id, amount: 99 } }),
    ).rejects.toMatchObject({ code: 5001 }); // PAYMENT_VERIFY_FAILED

    expect(db.balanceWrites).toHaveLength(0);
    expect(db.transactions).toHaveLength(0);
    expect(db.statusWrites).toHaveLength(0);
  });

  it.each(["expired", "failed", "refunded"] as const)("已关闭订单（%s）收到合法回调 → 拒绝入账", async (status) => {
    const id = seedOrder({ status });
    await expect(
      svc.paymentCallback("mock", { body: { orderId: id, amount: 10 } }),
    ).rejects.toMatchObject({ code: 5001 });

    expect(db.balanceWrites).toHaveLength(0);
    expect(db.transactions).toHaveLength(0);
    expect(db.statusWrites).toHaveLength(0);
  });

  it("订单不存在 → 404，不入账", async () => {
    await expect(
      svc.paymentCallback("mock", { body: { orderId: "ord_missing", amount: 10 } }),
    ).rejects.toMatchObject({ code: 404 });
    expect(db.balanceWrites).toHaveLength(0);
  });

  it("回调缺订单号 → 拒绝", async () => {
    await expect(svc.paymentCallback("mock", { body: { amount: 10 } })).rejects.toMatchObject({
      code: 5001,
    });
    expect(db.balanceWrites).toHaveLength(0);
  });

  it("管理员补单（adminCompleteOrder）→ 同样受幂等锁与状态守卫保护", async () => {
    const id = seedOrder();
    await svc.adminCompleteOrder(id, "admin_1");
    // 已 paid，再次补单抛 ORDER_ALREADY_PAID
    await expect(svc.adminCompleteOrder(id, "admin_1")).rejects.toMatchObject({ code: 5002 });
    expect(db.balanceWrites).toHaveLength(1);
  });
});
