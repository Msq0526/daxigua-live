import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * 受限管理员的越权 / 自肥防护（不连 MySQL/Redis）：
 * - 不能重置超管密码、不能编辑超管资料、不能动超管钱包
 * - 不能给自己加币、不能审核自己的提现、不能给自己的订单补单
 * - 余额调整：单次上限、大额必须填原因、余额不足拒绝且不落库、变更与流水同事务
 * 超级管理员不受以上限制。
 */
const db = vi.hoisted(() => ({
  q: vi.fn(async (_sql: string, _params: unknown[] = []) => [] as unknown[]),
  q1: vi.fn(async (_sql: string, _params: unknown[] = []) => null as unknown),
  exec: vi.fn(async (_sql: string, _params: unknown[] = []) => ({ affectedRows: 1 })),
  tx: vi.fn(),
}));
vi.mock("../common/mysql", () => db);

const users = vi.hoisted(() => ({
  byId: new Map<string, { id: string; isSuperAdmin: boolean; name: string; username: string }>(),
  setUserField: vi.fn(async () => undefined),
  recordPasswordStrength: vi.fn(async () => undefined),
}));
vi.mock("../common/user-store", () => ({
  getUserById: vi.fn(async (id: string) => users.byId.get(id) ?? null),
  setUserField: users.setUserField,
  recordPasswordStrength: users.recordPasswordStrength,
}));

const adminCtx = vi.hoisted(() => ({
  byId: new Map<string, { isSuperAdmin: boolean; permissions: string[] }>(),
}));
vi.mock("../common/admin", () => ({
  resolveAdmin: vi.fn(async (id: string) => adminCtx.byId.get(id) ?? { isSuperAdmin: false, permissions: [] }),
  invalidateAdminContext: vi.fn(),
}));

const pay = vi.hoisted(() => ({
  withdrawals: new Map<string, { id: string; user_id: string; status: string }>(),
  orders: new Map<string, { id: string; userId: string; status: string }>(),
}));
vi.mock("../common/payment-store", () => ({
  getWithdrawal: vi.fn(async (id: string) => pay.withdrawals.get(id)),
  getPaymentOrder: vi.fn(async (id: string) => pay.orders.get(id)),
}));

const audit = vi.hoisted(() => ({ writeAdminAuditLog: vi.fn(async () => undefined) }));
vi.mock("../common/audit", () => ({ ...audit, genId: (p: string) => `${p}test` }));

// 不连真实 Redis
const featureFlags = vi.hoisted(() => new Map<string, string>());
vi.mock("../common/redis", () => ({
  redis: () => ({
    get: vi.fn(),
    set: vi.fn(),
    del: vi.fn(),
    hgetall: vi.fn(),
    hget: vi.fn(async (_key: string, field: string) => featureFlags.get(field) ?? null),
    hset: vi.fn(),
  }),
  redisPipeline: vi.fn(async (fn: (p: unknown) => void) => {
    fn({ hget: vi.fn(), zcard: vi.fn(), zrevrange: vi.fn(), hgetall: vi.fn() });
    return [];
  }),
}));

const system = vi.hoisted(() => ({ cfg: {} as Record<string, string> }));
vi.mock("../system/system.service", () => ({ SystemService: class {} }));

import { ErrorCode } from "@starlive/shared";
import { AdminService } from "./admin.service";

const SUPER = "u_super";
const LIMITED = "u_limited";
const NORMAL = "u_normal";

/** 事务桩：把连接交给回调；钱包行存在 state.wallet.coins */
const state = { wallet: { coins: 50 }, conn: { execute: vi.fn(), query: vi.fn() } };

function makeService() {
  return new AdminService(
    { adminProcessWithdrawal: vi.fn(async () => ({ ok: true })), adminCompleteOrder: vi.fn(async () => ({ coins: 1 })) } as never,
    null as never,
    { getConfig: async () => system.cfg } as never,
    null as never,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  featureFlags.clear();
  state.wallet.coins = 50;
  users.byId = new Map([
    [SUPER, { id: SUPER, isSuperAdmin: true, name: "超管", username: "super" }],
    [LIMITED, { id: LIMITED, isSuperAdmin: false, name: "受限", username: "limited" }],
    [NORMAL, { id: NORMAL, isSuperAdmin: false, name: "普通", username: "normal" }],
  ]);
  adminCtx.byId = new Map([
    [SUPER, { isSuperAdmin: true, permissions: ["*"] }],
    [LIMITED, { isSuperAdmin: false, permissions: ["users.*", "withdrawals.*", "orders.review"] }],
  ]);
  pay.withdrawals = new Map([
    ["wd_own", { id: "wd_own", user_id: LIMITED, status: "pending" }],
    ["wd_other", { id: "wd_other", user_id: NORMAL, status: "pending" }],
  ]);
  pay.orders = new Map([
    ["po_own", { id: "po_own", userId: LIMITED, status: "pending_review" }],
    ["po_other", { id: "po_other", userId: NORMAL, status: "pending_review" }],
  ]);
  system.cfg = {};
  state.conn = { execute: vi.fn(async () => [{}]), query: vi.fn(async () => [[{ coins: String(state.wallet.coins) }]]) };
  db.tx.mockImplementation(async (fn: (conn: typeof state.conn) => Promise<unknown>) => fn(state.conn));
});

describe("超管账号保护", () => {
  it("受限管理员不能重置超管密码", async () => {
    await expect(makeService().adminUserPassword(SUPER, "newpass123", LIMITED)).rejects.toMatchObject({
      code: ErrorCode.FORBIDDEN,
    });
    expect(users.setUserField).not.toHaveBeenCalled();
  });

  it("超管可以重置普通用户密码", async () => {
    await expect(makeService().adminUserPassword(NORMAL, "newpass123", SUPER)).resolves.toEqual({ ok: true });
    expect(users.setUserField).toHaveBeenCalledWith(NORMAL, "passwordHash", expect.any(String));
  });

  it("密码策略开启：管理员重置弱密码被拒，强密码允许并记录达标", async () => {
    featureFlags.set("passwordPolicyEnabled", "true");
    await expect(makeService().adminUserPassword(NORMAL, "newpass123", SUPER)).rejects.toMatchObject({
      code: ErrorCode.INVALID_AMOUNT,
    });
    expect(users.setUserField).not.toHaveBeenCalled();

    await expect(makeService().adminUserPassword(NORMAL, "StrongPass1!", SUPER)).resolves.toEqual({ ok: true });
    expect(users.recordPasswordStrength).toHaveBeenCalledWith(NORMAL, true);
  });

  it("受限管理员不能编辑超管资料，但可以编辑普通用户", async () => {
    const svc = makeService();
    await expect(svc.adminUserUpdate(SUPER, { name: "x" }, LIMITED)).rejects.toMatchObject({
      code: ErrorCode.FORBIDDEN,
    });
    await expect(svc.adminUserUpdate(NORMAL, { name: "新昵称" }, LIMITED)).resolves.toEqual({ ok: true });
    expect(users.setUserField).toHaveBeenCalledWith(NORMAL, "name", "新昵称");
  });

  it("受限管理员不能调整超管的钱包", async () => {
    await expect(makeService().adminBalanceAdjust(SUPER, 100, "x", LIMITED)).rejects.toMatchObject({
      code: ErrorCode.FORBIDDEN,
    });
    expect(db.tx).not.toHaveBeenCalled();
  });
});

describe("禁止自己给自己放款 / 加币", () => {
  it("受限管理员不能调整自己的余额", async () => {
    await expect(makeService().adminBalanceAdjust(LIMITED, 100, "x", LIMITED)).rejects.toMatchObject({
      code: ErrorCode.FORBIDDEN,
    });
    expect(db.tx).not.toHaveBeenCalled();
  });

  it("受限管理员不能审核自己的提现，但可以审核别人的", async () => {
    const svc = makeService();
    await expect(svc.processWithdrawal("wd_own", "approve", LIMITED)).rejects.toMatchObject({
      code: ErrorCode.FORBIDDEN,
    });
    expect((svc as unknown as { wallet: { adminProcessWithdrawal: ReturnType<typeof vi.fn> } }).wallet.adminProcessWithdrawal).not.toHaveBeenCalled();
    await expect(svc.processWithdrawal("wd_other", "approve", LIMITED)).resolves.toEqual({ ok: true });
  });

  it("超管可以审核自己的提现", async () => {
    pay.withdrawals.set("wd_super", { id: "wd_super", user_id: SUPER, status: "pending" });
    await expect(makeService().processWithdrawal("wd_super", "approve", SUPER)).resolves.toEqual({ ok: true });
  });

  it("受限管理员不能给自己的订单补单，但可以给别人补单", async () => {
    const svc = makeService();
    await expect(svc.completeOrder("po_own", LIMITED)).rejects.toMatchObject({
      code: ErrorCode.FORBIDDEN,
    });
    await expect(svc.completeOrder("po_other", LIMITED)).resolves.toEqual({ coins: 1 });
  });
});

describe("余额调整的边界与原子性", () => {
  it("正常调整：钱包与流水在同一事务里写入，流水记录正确的变动后余额", async () => {
    state.wallet.coins = 50;
    await expect(makeService().adminBalanceAdjust(NORMAL, 100, "活动奖励", SUPER)).resolves.toEqual({ coins: 150 });
    const statements = state.conn.execute.mock.calls.map((c) => String(c[0]));
    expect(statements.some((s) => s.startsWith("UPDATE wallets SET coins = ?"))).toBe(true);
    expect(statements.some((s) => s.includes("INSERT INTO wallet_transactions"))).toBe(true);
    const ledger = state.conn.execute.mock.calls.find((c) => String(c[0]).includes("wallet_transactions"));
    // 参数：[txId, userId, amount, balance_after, meta, meta, createdAt]
    expect(ledger?.[1].slice(1, 4)).toEqual([NORMAL, 100, 150]);
    expect(audit.writeAdminAuditLog).toHaveBeenCalledWith(
      "admin_balance_adjust",
      SUPER,
      expect.objectContaining({ userId: NORMAL, delta: 100 }),
    );
  });

  it("超过单次上限（默认 100000）→ 拒绝", async () => {
    await expect(makeService().adminBalanceAdjust(NORMAL, 100001, "x", SUPER)).rejects.toMatchObject({
      code: ErrorCode.INVALID_AMOUNT,
    });
    expect(db.tx).not.toHaveBeenCalled();
  });

  it("上限可通过 admin_balance_adjust_max 配置", async () => {
    system.cfg = { admin_balance_adjust_max: "500" };
    await expect(makeService().adminBalanceAdjust(NORMAL, 501, "x", SUPER)).rejects.toMatchObject({
      code: ErrorCode.INVALID_AMOUNT,
    });
    await expect(makeService().adminBalanceAdjust(NORMAL, 500, "x", SUPER)).resolves.toEqual({ coins: 550 });
  });

  it("1000 币及以上必须填原因", async () => {
    await expect(makeService().adminBalanceAdjust(NORMAL, 1000, "", SUPER)).rejects.toMatchObject({
      code: ErrorCode.INVALID_AMOUNT,
    });
    await expect(makeService().adminBalanceAdjust(NORMAL, 999, "", SUPER)).resolves.toEqual({ coins: 1049 });
  });

  it("扣成负数 → 余额不足，且不更新钱包", async () => {
    await expect(makeService().adminBalanceAdjust(NORMAL, -51, "x", SUPER)).rejects.toMatchObject({
      code: ErrorCode.INSUFFICIENT_BALANCE,
    });
    expect(state.conn.execute.mock.calls.some((c) => String(c[0]).startsWith("UPDATE wallets"))).toBe(false);
  });

  it("读取余额时对钱包行加锁（FOR UPDATE），与送礼 / 充值等并发写入互斥", async () => {
    await makeService().adminBalanceAdjust(NORMAL, 1, "x", SUPER);
    expect(String(state.conn.query.mock.calls[0][0])).toContain("FOR UPDATE");
  });
});

describe("用户列表余额", () => {
  it("余额取自钱包表（此前读早已不写的 Redis 哈希，恒为 0）", async () => {
    db.q.mockResolvedValueOnce([
      {
        id: NORMAL,
        name: "普通",
        username: "normal",
        email: null,
        avatar_url: null,
        banned: 0,
        muted: 0,
        disabled: 0,
        role_id: null,
        is_super_admin: 0,
        created_at: 1700000000000,
        coins: "1234",
      },
    ]);
    const list = await makeService().listUsers();
    expect(String(db.q.mock.calls[0][0])).toContain("LEFT JOIN wallets");
    expect(list[0].coins).toBe(1234);
  });
});
