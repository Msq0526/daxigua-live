import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * 充值订单的存储层：一张内存表按 SQL 的形状模拟，断言写进去 / 查出来的内容。
 * 重点是核账要用的两列（网关交易号、支付时间）和「超时订单自动作废」的口径。
 */
type Row = {
  id: string;
  user_id: string;
  amount_fen: number;
  coins: number;
  rate: number;
  provider: string;
  status: string;
  remark_code: string;
  payer_note: string | null;
  screenshot_url: string | null;
  reviewed_by: string | null;
  reviewed_at: number | null;
  created_at: number;
  updated_at: number;
  trade_no: string | null;
  paid_at: number | null;
};

const db = vi.hoisted(() => {
  const orders = new Map<string, Row>();
  const execCalls: Array<{ sql: string; params: unknown[] }> = [];

  const exec = vi.fn(async (sql: string, params: unknown[] = []) => {
    const s = String(sql).replace(/\s+/g, " ").trim();
    execCalls.push({ sql: s, params });
    let n = 0;
    if (s.startsWith("INSERT INTO payment_orders")) {
      const [id, userId, amountFen, coins, rate, provider, remarkCode, now] = params as [string, string, number, number, number, string, string, number];
      if (orders.has(id)) throw Object.assign(new Error("dup"), { code: "ER_DUP_ENTRY" });
      orders.set(id, {
        id, user_id: userId, amount_fen: amountFen, coins, rate, provider, status: "pending", remark_code: remarkCode,
        payer_note: null, screenshot_url: null, reviewed_by: null, reviewed_at: null, created_at: now, updated_at: now,
        trade_no: null, paid_at: null,
      });
      return { affectedRows: 1 };
    }
    if (s.startsWith("UPDATE payment_orders SET status = 'expired'")) {
      const [now, cutoff] = params as [number, number];
      const forManual = s.includes("provider = 'manual'");
      const forGateway = s.includes("provider <> 'manual'");
      for (const o of orders.values()) {
        if (o.status !== "pending" || o.created_at >= cutoff) continue;
        if (forGateway ? o.provider === "manual" : forManual ? o.provider !== "manual" : true) continue;
        o.status = "expired";
        o.updated_at = now;
        n += 1;
      }
      return { affectedRows: n };
    }
    if (s.startsWith("UPDATE payment_orders SET status = 'paid'")) {
      const [tradeNo, paidAt, now, id] = params as [string, number, number, string];
      const o = orders.get(id);
      if (o) {
        o.status = "paid";
        o.trade_no = tradeNo;
        o.paid_at = paidAt;
        o.updated_at = now;
        n = 1;
      }
      return { affectedRows: n };
    }
    if (s.startsWith("UPDATE payment_orders SET status = 'pending_review'")) {
      const [payerNote, screenshotUrl, now, id] = params as [string | null, string | null, number, string];
      const o = orders.get(id);
      if (o && (o.status === "pending" || o.status === "pending_review")) {
        o.status = "pending_review";
        o.payer_note = payerNote;
        o.screenshot_url = screenshotUrl;
        o.updated_at = now;
        n = 1;
      }
      return { affectedRows: n };
    }
    return { affectedRows: 0 };
  });

  /** SELECT * FROM payment_orders …：按 WHERE 里的条件过滤（只认存储层会拼的几种） */
  const select = (sql: string, params: unknown[]) => {
    const s = String(sql).replace(/\s+/g, " ");
    const where = s.match(/WHERE (.+?)(?: ORDER BY|$)/)?.[1] ?? "";
    const parts = where.split(" AND ").filter(Boolean);
    let pi = 0;
    const tests: Array<(o: Row) => boolean> = [];
    for (const part of parts) {
      if (part === "id = ?") {
        const id = String(params[pi++]);
        tests.push((o) => o.id === id);
      } else if (part === "status = ?") {
        const v = String(params[pi++]);
        tests.push((o) => o.status === v);
      } else if (part === "provider = ?") {
        const v = String(params[pi++]);
        tests.push((o) => o.provider === v);
      } else if (part === "user_id = ?") {
        const v = String(params[pi++]);
        tests.push((o) => o.user_id === v);
      }
    }
    const limit = s.includes("LIMIT ?") ? Number(params[params.length - 1]) : Infinity;
    return [...orders.values()]
      .filter((o) => tests.every((t) => t(o)))
      .sort((a, b) => b.created_at - a.created_at)
      .slice(0, limit)
      .map((o) => ({ ...o, amount_fen: String(o.amount_fen), coins: String(o.coins), rate: String(o.rate) }));
  };

  const q = vi.fn(async (sql: string, params: unknown[] = []) => select(sql, params));
  const q1 = vi.fn(async (sql: string, params: unknown[] = []) => select(sql, params)[0] ?? null);
  return { orders, execCalls, exec, q, q1 };
});

vi.mock("./mysql", () => ({ q: db.q, q1: db.q1, exec: db.exec }));
vi.mock("./audit", () => ({ writeAdminAuditLog: vi.fn(), genId: (p: string) => `${p}id${db.orders.size + 1}` }));

import {
  claimPaymentOrder,
  createPaymentOrder,
  expireStalePaymentOrders,
  getPaymentOrder,
  listPaymentOrders,
  markPaymentOrderPaid,
  orderDisplayNo,
  type PaymentOrderRow,
} from "./payment-store";

const T0 = 1_700_000_000_000;

function seed(id: string, over: Partial<Row> = {}) {
  db.orders.set(id, {
    id,
    user_id: "u_1",
    amount_fen: 1000,
    coins: 1000,
    rate: 100,
    provider: "epay",
    status: "pending",
    remark_code: "ABC234",
    payer_note: null,
    screenshot_url: null,
    reviewed_by: null,
    reviewed_at: null,
    created_at: T0,
    updated_at: T0,
    trade_no: null,
    paid_at: null,
    ...over,
  });
}

/** 存储层里的那一行（原始列） */
function row(id: string) {
  return db.orders.get(id)!;
}

beforeEach(() => {
  db.orders.clear();
  db.execCalls.length = 0;
  vi.clearAllMocks();
});

describe("createPaymentOrder", () => {
  it("落库是待支付；备注码 6 位、不含易混字符", async () => {
    const now = Date.now();
    const o = await createPaymentOrder({ userId: "u_1", amountFen: 500, coins: 500, rate: 100, provider: "epay" });
    expect(o).toMatchObject({ userId: "u_1", amount: 5, coins: 500, rate: 100, provider: "epay", status: "pending" });
    expect(o.remarkCode).toMatch(/^[A-HJ-NP-Z2-9]{6}$/);
    expect(o.createdAt).toBeGreaterThanOrEqual(now);
    expect(row(o.id).remark_code).toBe(o.remarkCode);
  });

  it("金额对外是「元」", async () => {
    const o = await createPaymentOrder({ userId: "u_1", amountFen: 1, coins: 1, rate: 100, provider: "manual" });
    expect(o.amount).toBe(0.01);
  });
});

describe("markPaymentOrderPaid：入账时记下网关交易号和支付时间", () => {
  it("状态、交易号、支付时间一起写；读出来是数字时间戳", async () => {
    seed("ord_1");
    const before = Date.now();
    await markPaymentOrderPaid("ord_1", "GW20261115001");
    expect(row("ord_1")).toMatchObject({ status: "paid", trade_no: "GW20261115001" });
    expect(row("ord_1").paid_at).toBeGreaterThanOrEqual(before);
    const o: PaymentOrderRow = (await getPaymentOrder("ord_1"))!;
    expect(o).toMatchObject({ status: "paid", tradeNo: "GW20261115001", amount: 10, coins: 1000 });
    expect(typeof o.paidAt).toBe("number");
  });

  it("交易号最长 80 个字符（列宽）", async () => {
    seed("ord_1");
    await markPaymentOrderPaid("ord_1", "x".repeat(200));
    expect(row("ord_1").trade_no).toBe("x".repeat(80));
  });
});

describe("claimPaymentOrder：用户提交转账信息", () => {
  it("待支付 / 待核对的订单可以改提交；其它状态不动", async () => {
    seed("ord_open");
    seed("ord_paid", { status: "paid" });
    seed("ord_expired", { status: "expired" });
    await claimPaymentOrder("ord_open", { payerNote: "张三", screenshotUrl: "/uploads/a.png" });
    expect(row("ord_open")).toMatchObject({ status: "pending_review", payer_note: "张三", screenshot_url: "/uploads/a.png" });
    for (const id of ["ord_paid", "ord_expired"]) {
      const before = row(id).status;
      await claimPaymentOrder(id, { payerNote: "改不动" });
      expect(row(id).status).toBe(before);
      expect(row(id).payer_note).toBeNull();
    }
  });
});

describe("expireStalePaymentOrders：超时没付的订单自动作废", () => {
  it("网关订单 30 分钟、收款码订单 2 小时没付就过期；待核对的留给管理员处理", async () => {
    const now = T0 + 10 * 3600_000;
    seed("gw_fresh", { provider: "epay", created_at: now - 29 * 60_000 });
    seed("gw_stale", { provider: "epay", created_at: now - 31 * 60_000 });
    seed("ali_stale", { provider: "alipay", created_at: now - 3 * 3600_000 });
    seed("wx_stale", { provider: "wechat", created_at: now - 5 * 3600_000 });
    seed("stripe_stale", { provider: "stripe", created_at: now - 5 * 3600_000 });
    seed("manual_fresh", { provider: "manual", created_at: now - 90 * 60_000 });
    seed("manual_stale", { provider: "manual", created_at: now - 121 * 60_000 });
    seed("review_old", { provider: "manual", status: "pending_review", created_at: now - 9 * 3600_000 });
    seed("paid_old", { provider: "epay", status: "paid", created_at: now - 9 * 3600_000 });

    const n = await expireStalePaymentOrders({ gatewayTtlMs: 30 * 60_000, manualTtlMs: 120 * 60_000, now });

    expect(n).toBe(5);
    for (const id of ["gw_fresh", "manual_fresh", "review_old", "paid_old"]) expect(row(id).status, id).not.toBe("expired");
    for (const id of ["gw_stale", "ali_stale", "wx_stale", "stripe_stale", "manual_stale"]) expect(row(id).status, id).toBe("expired");
    // 两条 UPDATE 都只动「待支付」的；条件全用绑定参数
    const updates = db.execCalls.filter((c) => c.sql.includes("status = 'expired'"));
    expect(updates).toHaveLength(2);
    for (const u of updates) {
      expect(u.sql).toContain("WHERE status = 'pending' AND");
      expect(u.params).toEqual([now, expect.any(Number)]);
    }
  });

  it("边界：刚好到点的还没过期，再早一毫秒就过期", async () => {
    const now = T0;
    seed("edge", { provider: "epay", created_at: now - 30 * 60_000 });
    seed("over", { provider: "epay", created_at: now - 30 * 60_000 - 1 });
    expect(await expireStalePaymentOrders({ gatewayTtlMs: 30 * 60_000, manualTtlMs: 120 * 60_000, now })).toBe(1);
    expect(row("edge").status).toBe("pending");
    expect(row("over").status).toBe("expired");
  });
});

describe("listPaymentOrders", () => {
  it("按用户 / 状态 / 通道筛选，最新的在前；条件都是绑定参数", async () => {
    seed("a", { provider: "epay", status: "paid", created_at: 3 });
    seed("b", { provider: "manual", status: "pending", created_at: 2 });
    seed("c", { provider: "manual", status: "pending", created_at: 1, user_id: "u_2" });

    const out = await listPaymentOrders({ userId: "u_1", status: "pending", provider: "manual", limit: 10 });
    expect(out.map((o) => o.id)).toEqual(["b"]);
    const call = db.q.mock.calls.at(-1)!;
    expect(call[0]).toContain("WHERE status = ? AND provider = ? AND user_id = ?");
    expect(call[1]).toEqual(["pending", "manual", "u_1", 10]);
    expect(call[0]).toContain("ORDER BY created_at DESC LIMIT ?");
    // 不传条件 = 全量
    expect((await listPaymentOrders({})).map((o) => o.id)).toEqual(["a", "b", "c"]);
  });

  it("读出来的字段：金额是元，交易号 / 支付时间 / 用户提交的说明和截图都在", async () => {
    seed("a", {
      provider: "epay",
      status: "paid",
      amount_fen: 1234,
      trade_no: "GW1",
      paid_at: 123,
      payer_note: "张三",
      screenshot_url: "/uploads/a.png",
      reviewed_by: "admin_1",
      reviewed_at: 456,
    });
    expect((await listPaymentOrders({}))[0]).toEqual({
      id: "a",
      userId: "u_1",
      amount: 12.34,
      coins: 1000,
      rate: 100,
      provider: "epay",
      status: "paid",
      remarkCode: "ABC234",
      payerNote: "张三",
      screenshotUrl: "/uploads/a.png",
      reviewedBy: "admin_1",
      reviewedAt: 456,
      createdAt: T0,
      tradeNo: "GW1",
      paidAt: 123,
    });
  });
});

describe("orderDisplayNo：后台展示的短订单号", () => {
  it("YYYYMMDD-HHMMSS-XXX，按东八区时间；同一笔单每次都一样", () => {
    // 2026-12-07 22:13:05 +08:00
    const ts = Date.UTC(2026, 11, 7, 14, 13, 5);
    const a = orderDisplayNo(ts, "ord_mxdb3nggc599aaab");
    expect(a).toMatch(/^20261207-221305-\d{3}$/);
    expect(orderDisplayNo(ts, "ord_mxdb3nggc599aaab")).toBe(a);
    expect(a.length).toBe(19);
  });

  it("不同订单的校验码大多不同，且不包含内部 ID", () => {
    const ts = Date.UTC(2026, 11, 7, 14, 13, 5);
    const codes = new Set(
      ["ord_a1", "ord_b2", "ord_c3", "ord_d4", "ord_e5"].map((id) => orderDisplayNo(ts, id).slice(-3)),
    );
    expect(codes.size).toBeGreaterThan(2);
    expect(orderDisplayNo(ts, "ord_x")).not.toContain("ord_");
  });
});
