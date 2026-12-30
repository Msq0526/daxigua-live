import { beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { ErrorCode } from "@starlive/shared";

/**
 * 充值链路的关键不变量（wallet.service）：
 *   下单：币数必须是正整数且有上限；通道不可用要在写订单之前拦住（不然留下一张永远付不了的「待支付」）
 *   回调：1) 幂等——同一订单重复回调只入账一次（Redis 分布式锁 + paid 状态短路）
 *        2) 金额——回调金额与订单金额不一致时拒绝入账，且不产生任何资金变动
 *        3) 状态守卫——expired / failed / refunded 订单收到合法回调也必须拒绝（防"关闭单复活"）
 *        4) 通道一致——回调的通道必须和下单的通道一致
 *        5) 入账时记下网关交易号（核账用）
 *   用户提交转账信息：说明有长度上限，截图地址只认本站上传路径或 http(s) 地址（后台会原样显示）
 * 这里 mock payment-store / wallet-store / lock / level-store / redis / payment.service，
 * 用「写入捕获」代替真实 MySQL，断言资金写入次数 —— 即幂等的本质。
 */
const db = vi.hoisted(() => {
  type OrderStatus = "pending" | "pending_review" | "paid" | "failed" | "refunded" | "expired";
  type Order = {
    id: string;
    userId: string;
    amount: number;
    coins: number;
    rate: number;
    provider: string;
    status: OrderStatus;
    remarkCode: string;
    tradeNo?: string;
    paidAt?: number;
    createdAt: number;
  };
  const orders = new Map<string, Order>();
  const balanceWrites: Array<{ userId: string; coins: number }> = [];
  const transactions: Array<{ userId: string; type: string; amount: number; meta: string }> = [];
  /** 入账时写的订单状态 + 网关交易号 */
  const paidWrites: Array<{ orderId: string; tradeNo: string }> = [];
  const statusWrites: Array<{ orderId: string; status: OrderStatus }> = [];
  const claims: Array<{ orderId: string; input: { payerNote?: string; screenshotUrl?: string } }> = [];
  const created: Array<{ userId: string; amountFen: number; coins: number; rate: number; provider: string }> = [];
  const listOpts: unknown[] = [];
  /** 模拟 Redis SET NX PX 分布式锁 */
  const locks = new Map<string, string>();
  let seq = 0;
  return { orders, balanceWrites, transactions, paidWrites, statusWrites, claims, created, listOpts, locks, seq };
});

/** 下单前的通道校验：off 里的通道当作不可用 */
const gateways = vi.hoisted(() => ({ off: new Set<string>(), ratio: "100" }));

vi.mock("../common/payment-store", () => ({
  claimPaymentOrder: vi.fn(async (orderId: string, input: { payerNote?: string; screenshotUrl?: string }) => {
    db.claims.push({ orderId, input });
    const o = db.orders.get(orderId);
    if (o && (o.status === "pending" || o.status === "pending_review")) o.status = "pending_review";
  }),
  createPaymentOrder: vi.fn(async (input: { userId: string; amountFen: number; coins: number; rate: number; provider: string }) => {
    db.created.push(input);
    const id = `ord_new${++db.seq}`;
    const order = {
      id,
      userId: input.userId,
      amount: input.amountFen / 100,
      coins: input.coins,
      rate: input.rate,
      provider: input.provider,
      status: "pending" as const,
      remarkCode: "ABC234",
      createdAt: 1_700_000_000_000,
    };
    db.orders.set(id, order);
    return order;
  }),
  getWithdrawal: vi.fn(),
  getPaymentOrder: vi.fn(async (id: string) => db.orders.get(id) ?? null),
  listWithdrawals: vi.fn(async () => []),
  listPaymentOrders: vi.fn(async (opts: { userId?: string; status?: string; provider?: string; limit?: number }) => {
    db.listOpts.push(opts);
    return [...db.orders.values()]
      .filter((o) => !opts.userId || o.userId === opts.userId)
      .filter((o) => !opts.status || o.status === opts.status)
      .filter((o) => !opts.provider || o.provider === opts.provider)
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, opts.limit ?? 100)
      .map((o) => ({ ...o, remarkCode: o.remarkCode }));
  }),
  setWithdrawalStatus: vi.fn(),
  setPaymentOrderStatus: vi.fn(async (orderId: string, status: never) => {
    db.statusWrites.push({ orderId, status });
    const o = db.orders.get(orderId);
    if (o) o.status = status;
  }),
  markPaymentOrderPaid: vi.fn(async (orderId: string, tradeNo: string) => {
    db.paidWrites.push({ orderId, tradeNo });
    const o = db.orders.get(orderId);
    if (o) {
      o.status = "paid";
      o.tradeNo = tradeNo;
      o.paidAt = 1_700_000_0600_000;
    }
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
    /** 下单前的通道校验：off 里的通道和没选通道一律拒绝（不分没启用 / 没配置 / 不存在） */
    assertOrderable = vi.fn(async (name: string) => {
      if (!name || gateways.off.has(name)) throw new Error("该支付方式不可用");
    });
    /** 与 MockProvider 一致：直接透传 body（服务端已验签后的语义） */
    verifyCallback(_provider: string, payload: { body: Record<string, unknown> }) {
      return Promise.resolve({
        orderId: String(payload.body.orderId ?? ""),
        amount: Number(payload.body.amount ?? 0),
        providerTradeNo: "mock_trade_no",
      });
    }
    createOrder = vi.fn(async (provider: string, order: { orderId: string }) => ({
      type: "qrcode" as const,
      payload: JSON.stringify({ provider, orderId: order.orderId }),
    }));
    /** 远程查单的结果 */
    remoteStatus = "pending";
    queryOrder = vi.fn(async () => this.remoteStatus);
  },
}));

vi.mock("../system/system.service", () => ({
  SystemService: class {
    getConfig() {
      return Promise.resolve({
        gift_coin_ratio: gateways.ratio,
        currency_name: "星币",
        vip_packages: '[{"days":1,"coins":1}]',
      });
    }
  },
}));

vi.mock("../common/level-store", () => ({
  onRecharge: vi.fn(async () => null),
}));

import { WalletService, MAX_ORDER_COINS, CLAIM_SHOT_DIR, validScreenshotUrl } from "./wallet.service";import { PaymentService } from "../payment/payment.service";
import { SystemService } from "../system/system.service";
import { createPaymentOrder, listPaymentOrders, markPaymentOrderPaid } from "../common/payment-store";

function seedOrder(partial: { id?: string; amount?: number; status?: never; provider?: string } = {}): string {
  const id = partial.id ?? "ord_test1";
  db.orders.set(id, {
    id,
    userId: "u_payer",
    amount: partial.amount ?? 10,
    coins: 1000,
    rate: 100,
    provider: partial.provider ?? "mock",
    status: partial.status ?? "pending",
    remarkCode: "ABC234",
    createdAt: 1_700_000_000_000,
  });
  return id;
}

function newService(): WalletService {
  return new WalletService(new PaymentService() as never, new SystemService() as never);
}

beforeEach(() => {
  vi.clearAllMocks();
  db.orders.clear();
  db.locks.clear();
  db.balanceWrites.length = 0;
  db.transactions.length = 0;
  db.paidWrites.length = 0;
  db.statusWrites.length = 0;
  db.claims.length = 0;
  db.created.length = 0;
  db.listOpts.length = 0;
  db.seq = 0;
  gateways.off.clear();
  gateways.ratio = "100";
});

describe("paymentCallback → creditOrder 幂等 / 金额 / 状态守卫", () => {
  let svc: WalletService;
  beforeEach(() => {
    svc = newService();
  });

  it("合法回调 → 入账一次：余额增加、写流水、订单置 paid 并记下网关交易号", async () => {
    const id = seedOrder();
    const r = await svc.paymentCallback("mock", { body: { orderId: id, amount: 10 } });

    expect(r).toEqual({ ok: true });
    expect(db.balanceWrites).toEqual([{ userId: "u_payer", coins: 1000 }]);
    expect(db.transactions).toHaveLength(1);
    expect(db.transactions[0]).toMatchObject({ userId: "u_payer", type: "recharge", amount: 1000, meta: `${id}@mock_trade_no` });
    expect(db.paidWrites).toEqual([{ orderId: id, tradeNo: "mock_trade_no" }]);
  });

  it("重复回调 → 幂等：返回 already paid，不重复入账", async () => {
    const id = seedOrder();
    await svc.paymentCallback("mock", { body: { orderId: id, amount: 10 } });
    const second = await svc.paymentCallback("mock", { body: { orderId: id, amount: 10 } });

    expect(second).toMatchObject({ code: ErrorCode.ORDER_ALREADY_PAID }); // 5002
    expect(db.balanceWrites).toHaveLength(1);
    expect(db.transactions).toHaveLength(1);
    expect(db.paidWrites).toHaveLength(1);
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
    expect(db.paidWrites).toHaveLength(1);
  });

  it("金额不符 → 拒绝入账，无任何资金写入", async () => {
    const id = seedOrder({ amount: 10 });
    await expect(svc.paymentCallback("mock", { body: { orderId: id, amount: 99 } })).rejects.toMatchObject({
      code: ErrorCode.PAYMENT_VERIFY_FAILED,
      message: "金额不一致",
    });

    expect(db.balanceWrites).toHaveLength(0);
    expect(db.transactions).toHaveLength(0);
    expect(db.paidWrites).toHaveLength(0);
    expect(db.statusWrites).toHaveLength(0);
  });

  it("回调里的金额算不出数字（NaN）→ 同样按金额不一致拒绝，不能因为比不出大小就放过去", async () => {
    const id = seedOrder({ amount: 10 });
    for (const amount of ["abc", "10元", null]) {
      await expect(svc.paymentCallback("mock", { body: { orderId: id, amount } })).rejects.toMatchObject({
        message: "金额不一致",
      });
    }
    expect(db.balanceWrites).toHaveLength(0);
    expect(db.paidWrites).toHaveLength(0);
  });

  it.each(["expired", "failed", "refunded"] as const)("已关闭订单（%s）收到合法回调 → 拒绝入账", async (status) => {
    const id = seedOrder({ status });
    await expect(svc.paymentCallback("mock", { body: { orderId: id, amount: 10 } })).rejects.toMatchObject({
      code: ErrorCode.PAYMENT_VERIFY_FAILED,
    });

    expect(db.balanceWrites).toHaveLength(0);
    expect(db.transactions).toHaveLength(0);
    expect(db.paidWrites).toHaveLength(0);
    expect(db.statusWrites).toHaveLength(0);
  });

  it("订单不存在 → 404，不入账", async () => {
    await expect(svc.paymentCallback("mock", { body: { orderId: "ord_missing", amount: 10 } })).rejects.toMatchObject({
      code: ErrorCode.NOT_FOUND,
    });
    expect(db.balanceWrites).toHaveLength(0);
  });

  it("回调缺订单号 → 拒绝", async () => {
    await expect(svc.paymentCallback("mock", { body: { amount: 10 } })).rejects.toMatchObject({
      code: ErrorCode.PAYMENT_VERIFY_FAILED,
      message: "订单号缺失",
    });
    expect(db.balanceWrites).toHaveLength(0);
  });

  it("管理员补单（adminCompleteOrder）→ 同样受幂等锁与状态守卫保护", async () => {
    const id = seedOrder();
    await svc.adminCompleteOrder(id, "admin_1");
    expect(db.paidWrites).toEqual([{ orderId: id, tradeNo: "admin_admin_1" }]);
    // 已 paid，再次补单抛 ORDER_ALREADY_PAID
    await expect(svc.adminCompleteOrder(id, "admin_1")).rejects.toMatchObject({ code: ErrorCode.ORDER_ALREADY_PAID });
    expect(db.balanceWrites).toHaveLength(1);
  });

  it("补单不能把已关闭的订单救活", async () => {
    const id = seedOrder({ status: "expired" });
    await expect(svc.adminCompleteOrder(id, "admin_1")).rejects.toMatchObject({ code: ErrorCode.PAYMENT_VERIFY_FAILED });
    expect(db.balanceWrites).toHaveLength(0);
  });

  it("用户主动同步订单：渠道说已支付才入账，交易号记成 sync_<通道>", async () => {
    const id = seedOrder({ provider: "epay" });
    const payment = svc["payment"] as unknown as { remoteStatus: string };
    expect(await svc.syncOrder("u_payer", id)).toEqual({ status: "pending" }); // 渠道还没确认
    expect(db.balanceWrites).toHaveLength(0);
    payment.remoteStatus = "paid";
    expect(await svc.syncOrder("u_payer", id)).toEqual({ status: "paid", coins: 1000 });
    expect(db.paidWrites).toEqual([{ orderId: id, tradeNo: "sync_epay" }]);
    // 不是自己的订单查不了
    await expect(svc.syncOrder("u_other", seedOrder({ id: "ord_theirs" }))).rejects.toMatchObject({
      code: ErrorCode.FORBIDDEN,
    });
  });
});

describe("回调的通道必须和下单的通道一致", () => {
  let svc: WalletService;
  beforeEach(() => {
    svc = newService();
  });

  it("用 A 通道的签名给 B 通道的订单入账 → 拒绝，不动钱", async () => {
    const id = seedOrder({ provider: "epay" });
    await expect(svc.paymentCallback("alipay", { body: { orderId: id, amount: 10 } })).rejects.toMatchObject({
      code: ErrorCode.PAYMENT_VERIFY_FAILED,
      message: "订单与支付通道不一致",
    });
    expect(db.balanceWrites).toHaveLength(0);
    expect(db.paidWrites).toHaveLength(0);
  });

  it("通道一致才入账；已支付的订单再收到通知只回 already paid（不会再动钱）", async () => {
    const id = seedOrder({ provider: "epay" });
    expect(await svc.paymentCallback("epay", { body: { orderId: id, amount: 10 } })).toEqual({ ok: true });
    expect(await svc.paymentCallback("alipay", { body: { orderId: id, amount: 10 } })).toMatchObject({
      code: ErrorCode.ORDER_ALREADY_PAID,
    });
    expect(db.balanceWrites).toHaveLength(1);
  });
});

describe("createOrder：下单", () => {
  let svc: WalletService;
  beforeEach(() => {
    svc = newService();
  });

  it("币数必须是正整数（挡住 0、负数、小数、NaN、Infinity），单笔有上限", async () => {
    for (const coins of [0, -5, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "abc"]) {
      await expect(svc.createOrder("u_1", coins as number, "manual")).rejects.toMatchObject({
        code: ErrorCode.INVALID_AMOUNT,
        message: "充值金额无效",
      });
    }
    expect(MAX_ORDER_COINS).toBe(1_000_000);
    await expect(svc.createOrder("u_1", MAX_ORDER_COINS + 1, "manual")).rejects.toMatchObject({
      message: "单笔最多充值 1000000 币",
    });
    await expect(svc.createOrder("u_1", "1e400", "manual")).rejects.toMatchObject({ message: "充值金额无效" });
    expect(createPaymentOrder).not.toHaveBeenCalled();
  });

  it("通道不可用（没启用 / 没配置 / 不存在）：拒绝，并且不会先写一张订单", async () => {
    gateways.off.add("epay").add("manual").add("nope");
    for (const provider of ["epay", "manual", "nope", ""]) {
      await expect(svc.createOrder("u_1", 100, provider)).rejects.toThrow();
    }
    expect(createPaymentOrder).not.toHaveBeenCalled();
    expect(db.orders.size).toBe(0);
  });

  it("正常下单：金额按比例换算，订单里记的通道去掉两头的空格，再用同一个名字去通道下单", async () => {
    const out = await svc.createOrder("u_1", 500, " epay ");
    const payment = svc["payment"] as unknown as { assertOrderable: ReturnType<typeof vi.fn>; createOrder: ReturnType<typeof vi.fn> };
    expect(payment.assertOrderable).toHaveBeenCalledWith("epay");
    expect(db.created).toEqual([{ userId: "u_1", amountFen: 500, coins: 500, rate: 100, provider: "epay" }]);
    expect(payment.createOrder).toHaveBeenCalledWith("epay", {
      orderId: "ord_new1",
      amount: 5,
      coins: 500,
      subject: "充值 500 星币",
    });
    expect(out).toMatchObject({ orderId: "ord_new1", amount: 5, coins: 500, remarkCode: "ABC234", payResult: { type: "qrcode" } });
  });

  it("换算下来不到 1 分钱 → 充值金额过小", async () => {
    gateways.ratio = "4000"; // 1 元 = 4000 币：10 币 = 0.0025 元（仍满足最低 10 币）
    await expect(svc.createOrder("u_1", 10, "manual")).rejects.toMatchObject({ message: "充值金额过小" });
    await expect(svc.createOrder("u_1", 40, "manual")).resolves.toMatchObject({ amount: 0.01 });
  });

  it("上游最低 10 元：1 元被拒绝，10 元可下单", async () => {
    gateways.ratio = "1";
    const svcMin = newService();
    const system = svcMin["system"] as unknown as { getConfig: () => Promise<Record<string, string>> };
    system.getConfig = () => Promise.resolve({
      gift_coin_ratio: "1",
      currency_name: "星币",
      vip_packages: '[{"days":1,"coins":9}]',
    });
    await expect(svcMin.createOrder("u_1", 1, "epay")).rejects.toMatchObject({
      code: ErrorCode.INVALID_AMOUNT,
      message: "最低充值 10 星币",
    });
    await expect(svcMin.createOrder("u_1", 10, "epay")).resolves.toMatchObject({
      coins: 10,
    });
  });
});

describe("claimOrder：用户提交「我已转账」", () => {
  let svc: WalletService;
  beforeEach(() => {
    svc = newService();
  });

  it("只能操作自己的订单；已支付的原样返回；已关闭的不能再提交", async () => {
    const id = seedOrder();
    await expect(svc.claimOrder("u_other", id, {})).rejects.toMatchObject({ code: ErrorCode.FORBIDDEN });
    await expect(svc.claimOrder("u_payer", "ord_missing", {})).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND });

    await markPaymentOrderPaid(id, "t1");
    expect(await svc.claimOrder("u_payer", id, { payerNote: "改不动" })).toEqual({ status: "paid" });
    expect(db.claims).toHaveLength(0);

    for (const status of ["expired", "failed"] as const) {
      const closed = seedOrder({ id: `ord_${status}`, status });
      await expect(svc.claimOrder("u_payer", closed, {})).rejects.toMatchObject({ message: "订单已关闭，请重新下单" });
    }
    expect(db.claims).toHaveLength(0);
  });

  it("付款说明最多 100 字；截图地址只认本站上传路径或 http(s) 地址——这些会原样显示在后台核账页", async () => {
    const id = seedOrder();
    await expect(svc.claimOrder("u_payer", id, { payerNote: "字".repeat(101) })).rejects.toMatchObject({
      message: "付款说明最多 100 字",
    });
    for (const bad of [
      "javascript:alert(1)",
      "data:text/html;base64,PHNjcmlwdD4=",
      'https://x.example/a.png"onerror="alert(1)',
      "/etc/passwd",
      "/uploads/../../etc/passwd.png",
      "https://x.example/" + "a".repeat(600),
      123,
    ]) {
      await expect(svc.claimOrder("u_payer", id, { screenshotUrl: bad as string })).rejects.toMatchObject({
        code: ErrorCode.INVALID_AMOUNT,
      });
    }
    expect(db.claims).toHaveLength(0);
  });

  it("正常提交：说明去掉首尾空格，订单进入待核对；可以改口重新提交", async () => {
    const id = seedOrder();
    expect(await svc.claimOrder("u_payer", id, { payerNote: "  张三 尾号1234 ", screenshotUrl: "/uploads/shot.png" })).toEqual({
      status: "pending_review",
    });
    expect(db.claims).toEqual([{ orderId: id, input: { payerNote: "张三 尾号1234", screenshotUrl: "/uploads/shot.png" } }]);
    expect(await svc.claimOrder("u_payer", id, { screenshotUrl: "https://cdn.example/s/a.jpeg" })).toEqual({ status: "pending_review" });
    expect(db.claims[1]).toEqual({ orderId: id, input: { payerNote: undefined, screenshotUrl: "https://cdn.example/s/a.jpeg" } });
  });

  it("validScreenshotUrl：空值当没传", () => {
    expect(validScreenshotUrl(undefined)).toBeUndefined();
    expect(validScreenshotUrl(null)).toBeUndefined();
    expect(validScreenshotUrl("")).toBeUndefined();
    expect(validScreenshotUrl("   ")).toBeUndefined();
    expect(validScreenshotUrl(" /uploads-a/2026/12/x.webp ")).toBe("/uploads-a/2026/12/x.webp");
  });
});

describe("saveClaimScreenshot：用户上传付款截图", () => {
  const png = () =>
    Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("test")]);

  it("非图片 / 伪装扩展名 / 超过 5MB 都拒绝", () => {
    const svc = newService();
    expect(() => svc.saveClaimScreenshot(undefined)).toThrow("仅支持 png/jpeg/webp 图片");
    expect(() => svc.saveClaimScreenshot({ mimetype: "text/plain", size: 10, buffer: Buffer.from("hi") })).toThrow(
      "仅支持",
    );
    expect(() => svc.saveClaimScreenshot({ mimetype: "image/png", size: 10, buffer: Buffer.from("notpng") })).toThrow(
      "图片内容与类型不符",
    );
    expect(() =>
      svc.saveClaimScreenshot({ mimetype: "image/png", size: 6 * 1024 * 1024, buffer: png() }),
    ).toThrow("不能超过 5MB");
  });

  it("png 存到 uploads/claims，返回 /uploads-shot 地址（claim 的截图白名单认这个路径）", () => {
    const svc = newService();
    const buf = png();
    const r = svc.saveClaimScreenshot({ mimetype: "image/png", size: buf.length, buffer: buf });
    expect(r.url).toMatch(/^\/uploads-shot\/clm_[a-z0-9]+_[a-f0-9]{8}\.png$/);
    expect(validScreenshotUrl(r.url)).toBe(r.url);
    expect(fs.existsSync(path.join(CLAIM_SHOT_DIR, path.basename(r.url)))).toBe(true);
    fs.rmSync(path.join(CLAIM_SHOT_DIR, path.basename(r.url)), { force: true });
  });
});

describe("订单列表", () => {
  let svc: WalletService;
  beforeEach(() => {
    svc = newService();
  });

  it("我的订单：可以只看某个通道的（App「待转账订单」只列当前所选通道）；带支付时间", async () => {
    const manual = seedOrder({ id: "ord_manual", provider: "manual" });
    seedOrder({ id: "ord_epay", provider: "epay" });
    await markPaymentOrderPaid(manual, "t_manual");

    const out = await svc.myOrders("u_payer", 20, "manual");
    expect(listPaymentOrders).toHaveBeenCalledWith({ userId: "u_payer", limit: 20, provider: "manual" });
    expect(out).toEqual([
      {
        orderId: "ord_manual",
        amount: 10,
        coins: 1000,
        provider: "manual",
        status: "paid",
        remarkCode: "ABC234",
        createdAt: 1_700_000_000_000,
        reviewedAt: undefined,
        paidAt: 1_700_000_0600_000,
      },
    ]);
    // 不传通道：全看
    await svc.myOrders("u_payer");
    expect(listPaymentOrders).toHaveBeenLastCalledWith({ userId: "u_payer", limit: 20 });
    // 通道名过长截到 32 位，不会拿去拼查询
    await svc.myOrders("u_payer", 20, "x".repeat(80));
    expect(listPaymentOrders).toHaveBeenLastCalledWith({ userId: "u_payer", limit: 20, provider: "x".repeat(32) });
  });

  it("后台订单：按状态 / 通道筛选；每行带网关交易号、支付时间、用户提交的说明和截图", async () => {
    const id = seedOrder({ provider: "epay" });
    await markPaymentOrderPaid(id, "GW20261115001");
    const out = await svc.adminListOrders("paid", 50, "epay");
    expect(listPaymentOrders).toHaveBeenCalledWith({ status: "paid", provider: "epay", limit: 50 });
    expect(out[0]).toMatchObject({ orderId: id, tradeNo: "GW20261115001", paidAt: 1_700_000_0600_000 });
    expect(Object.keys(out[0]!)).toEqual(
      expect.arrayContaining(["payerNote", "screenshotUrl", "reviewedBy", "reviewedAt", "createdAt"]),
    );
  });
});
