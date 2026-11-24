import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as crypto from "node:crypto";

/**
 * 提现单测（真实 MySQL）：
 *   - 并发：事务内 FOR UPDATE 扣款 + 冻结 + 写申请；并发双提现只有一笔成功
 *   - 换算：法币金额按充值比例（1 元 = rate 币）换算并随申请留存；审核解冻 / 退回按「币数」
 *     （旧实现拒绝时按「元」解冻，比例 100 时冻结 100 币只退回 1 币）
 *   - 审核：通过 / 拒绝的钱包变动与状态在同一事务；重复处理被拒
 *   - 可选风控：充值冷静期、24 小时提现上限（默认关闭）
 */
const cfg = vi.hoisted(() => ({
  value: {
    min_withdrawal: "10",
    withdrawal_fee: "20",
    gift_coin_ratio: "1",
    currency_name: "西瓜币",
  } as Record<string, string>,
}));

vi.mock("../common/redis", () => ({
  redis: () => ({ hgetall: async () => ({}), hset: async () => 1 }),
}));
vi.mock("../system/system.service", () => ({
  SystemService: class {
    getConfig() {
      return Promise.resolve({ ...cfg.value });
    }
  },
}));
vi.mock("../payment/payment.service", () => ({
  PaymentService: class {},
}));
vi.mock("../common/lock", () => ({
  acquireLock: async () => async () => undefined,
}));

import { WalletService } from "./wallet.service";
import { SystemService } from "../system/system.service";
import { PaymentService } from "../payment/payment.service";

const RUN = crypto.randomBytes(4).toString("hex");
const U = `u_wd_${RUN}`;

async function sql(query: string, params: unknown[] = []): Promise<Record<string, unknown>[]> {
  const { q } = await import("../common/mysql");
  return q<Record<string, unknown>>(query, params);
}

function newSvc(): WalletService {
  // 顶部静态 import 的 SystemService/PaymentService 已被 vi.mock 替换为 stub 类
  return new WalletService(new PaymentService() as never, new SystemService() as never);
}

async function setBalance(coins: number, frozen = 0): Promise<void> {
  await sql(
    `INSERT INTO wallets (user_id, coins, frozen_coins, total_recharged, total_withdrawn, total_received, updated_at)
     VALUES (?, ?, ?, 0, 0, 0, ?)
     ON DUPLICATE KEY UPDATE coins = ?, frozen_coins = ?, total_withdrawn = 0, updated_at = ?`,
    [U, coins, frozen, Date.now(), coins, frozen, Date.now()],
  );
}

async function wallet(): Promise<{ coins: number; frozen: number; totalWithdrawn: number }> {
  const rows = await sql("SELECT coins, frozen_coins, total_withdrawn FROM wallets WHERE user_id = ? LIMIT 1", [U]);
  return {
    coins: Number(rows[0]?.coins ?? 0),
    frozen: Number(rows[0]?.frozen_coins ?? 0),
    totalWithdrawn: Number(rows[0]?.total_withdrawn ?? 0),
  };
}

async function cleanup(): Promise<void> {
  await sql("DELETE FROM withdrawals WHERE user_id = ?", [U]);
  await sql("DELETE FROM wallet_transactions WHERE user_id = ?", [U]);
  await sql("DELETE FROM wallets WHERE user_id = ?", [U]);
}

beforeEach(async () => {
  cfg.value = { min_withdrawal: "10", withdrawal_fee: "20", gift_coin_ratio: "1", currency_name: "西瓜币" };
  await cleanup();
  await setBalance(100);
});

afterEach(async () => {
  await cleanup();
});

describe("提现并发（FOR UPDATE 事务）", () => {
  it("正常提现：扣款 + 等额冻结 + 申请落库（比例 1：40 币 = 40 元）", async () => {
    const { id } = await newSvc().requestWithdrawal(U, 40);
    expect(id).toBeTruthy();
    expect(await wallet()).toMatchObject({ coins: 60, frozen: 40 });
    const wds = await sql("SELECT amount_fen, fee_fen, net_fen, coins, coin_rate, status FROM withdrawals WHERE id = ?", [id]);
    // amount_fen 等 BIGINT 列以字符串返回；coin_rate 是 INT 列，返回数字
    expect(wds[0]).toMatchObject({ amount_fen: "4000", fee_fen: "800", net_fen: "3200", coins: "40", coin_rate: 1, status: "pending" });
  });

  it("并发双提现（余额只够一笔）：恰好一笔成功，另一笔干净拒绝（非 500）", async () => {
    // 余额 100：两笔各 80 → 只有第一笔锁到行的成功
    const svc = newSvc();
    const results = await Promise.allSettled([svc.requestWithdrawal(U, 80), svc.requestWithdrawal(U, 80)]);
    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected") as PromiseRejectedResult<unknown>[];
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    // 拒绝原因是余额不足业务异常（code 2001），不是 500 未处理错误
    expect((rejected[0]!.reason as { code?: number }).code).toBe(2001);
    // 资金一致：成功一笔 → 余额 20 + 冻结 80
    expect(await wallet()).toMatchObject({ coins: 20, frozen: 80 });
    expect(await sql("SELECT id FROM withdrawals WHERE user_id = ?", [U])).toHaveLength(1);
  });

  it("超过余额：拒绝且零资金变动（无申请行）", async () => {
    await expect(newSvc().requestWithdrawal(U, 999)).rejects.toMatchObject({ code: 2001 });
    expect(await wallet()).toMatchObject({ coins: 100, frozen: 0 });
    expect(await sql("SELECT id FROM withdrawals WHERE user_id = ?", [U])).toHaveLength(0);
  });

  it("低于最低提现额 → WITHDRAW_BELOW_MIN", async () => {
    await expect(newSvc().requestWithdrawal(U, 5)).rejects.toMatchObject({ code: 2003 });
  });

  it("小数金额拒绝（币为整数账本）", async () => {
    await expect(newSvc().requestWithdrawal(U, 10.5)).rejects.toMatchObject({ code: 2002 });
  });
});

describe("提现换算：法币金额按充值比例，解冻 / 退回按币数", () => {
  beforeEach(() => {
    cfg.value.gift_coin_ratio = "100"; // 1 元 = 100 币
  });

  it("比例 100：40 币 → 申请 0.40 元，手续费 20% = 0.08 元，实付 0.32 元；比例随申请留存", async () => {
    const { id } = await newSvc().requestWithdrawal(U, 40);
    const wds = await sql("SELECT amount_fen, fee_fen, net_fen, coins, coin_rate FROM withdrawals WHERE id = ?", [id]);
    expect(wds[0]).toMatchObject({ amount_fen: "40", fee_fen: "8", net_fen: "32", coins: "40", coin_rate: 100 });
    expect(await wallet()).toMatchObject({ coins: 60, frozen: 40 });
  });

  it("比例 100：审核拒绝 → 冻结的 40 币全额退回（旧实现按元解冻，只退 0.4 币）", async () => {
    const svc = newSvc();
    const { id } = await svc.requestWithdrawal(U, 40);
    // 申请之后把比例改掉也不影响：按申请留存的币数退
    cfg.value.gift_coin_ratio = "7";
    await expect(svc.adminProcessWithdrawal(id, "reject", "u_admin")).resolves.toMatchObject({ status: "rejected" });
    expect(await wallet()).toMatchObject({ coins: 100, frozen: 0, totalWithdrawn: 0 });
    expect((await sql("SELECT status FROM withdrawals WHERE id = ?", [id]))[0]).toMatchObject({ status: "rejected" });
  });

  it("比例 100：审核通过 → 解冻、累计提现按币数记 40，并写一笔 withdrawal 流水", async () => {
    const svc = newSvc();
    const { id } = await svc.requestWithdrawal(U, 40);
    await expect(svc.adminProcessWithdrawal(id, "approve", "u_admin")).resolves.toMatchObject({ status: "completed" });
    expect(await wallet()).toMatchObject({ coins: 60, frozen: 0, totalWithdrawn: 40 });
    const txs = await sql("SELECT type, amount, balance_after, ref_id FROM wallet_transactions WHERE user_id = ? AND type = 'withdrawal'", [U]);
    expect(txs).toHaveLength(1);
    expect(txs[0]).toMatchObject({ amount: "40", balance_after: "60", ref_id: id });
  });

  it("同一笔申请不能处理两次（第二笔被拒，钱包不变）", async () => {
    const svc = newSvc();
    const { id } = await svc.requestWithdrawal(U, 40);
    await svc.adminProcessWithdrawal(id, "reject", "u_admin");
    await expect(svc.adminProcessWithdrawal(id, "reject", "u_admin")).rejects.toMatchObject({ code: 2002 });
    // 退回的 40 币没有被重复加一次
    expect(await wallet()).toMatchObject({ coins: 100, frozen: 0 });
  });

  it("折算后不足 0.01 元 → 拒绝；整数运算不会因浮点误差少付", async () => {
    cfg.value.min_withdrawal = "1";
    // 1 币 = 0.01 元：刚好可提
    await expect(newSvc().requestWithdrawal(U, 1)).resolves.toMatchObject({ id: expect.any(String) });
    // 29 币 × 100 / 100 = 29 分（写成 (29/100)*100 会得到 28.999999999999996）
    const { id } = await newSvc().requestWithdrawal(U, 29);
    expect((await sql("SELECT amount_fen FROM withdrawals WHERE id = ?", [id]))[0]).toMatchObject({ amount_fen: "29" });
    // 1 币 = 0.001 元：不足 1 分
    cfg.value.gift_coin_ratio = "1000";
    await expect(newSvc().requestWithdrawal(U, 1)).rejects.toMatchObject({ code: 2002 });
  });
});

describe("提现风控（后台配置，默认关闭）", () => {
  it("默认不开冷静期 / 不设上限：全部余额可提", async () => {
    await sql(
      `INSERT INTO wallet_transactions (id, user_id, type, amount, balance_after, ref_id, meta, created_at)
       VALUES ('tx_recent', ?, 'recharge', 90, 100, 'o1', 'o1', ?)`,
      [U, Date.now()],
    );
    await expect(newSvc().requestWithdrawal(U, 100)).resolves.toMatchObject({ id: expect.any(String) });
  });

  it("充值冷静期：最近 N 小时充值的币不可提", async () => {
    cfg.value.withdraw_recharge_cooldown_hours = "24";
    await sql(
      `INSERT INTO wallet_transactions (id, user_id, type, amount, balance_after, ref_id, meta, created_at)
       VALUES ('tx_recent', ?, 'recharge', 90, 100, 'o1', 'o1', ?)`,
      [U, Date.now()],
    );
    await expect(newSvc().requestWithdrawal(U, 100)).rejects.toMatchObject({ code: 2002 });
    await expect(newSvc().requestWithdrawal(U, 10)).resolves.toMatchObject({ id: expect.any(String) });
  });

  it("24 小时提现上限：累计申请超过上限的部分被拒", async () => {
    cfg.value.withdraw_daily_limit = "60";
    const svc = newSvc();
    await expect(svc.requestWithdrawal(U, 40)).resolves.toMatchObject({ id: expect.any(String) });
    await expect(svc.requestWithdrawal(U, 30)).rejects.toMatchObject({ code: 2002 });
    await expect(svc.requestWithdrawal(U, 20)).resolves.toMatchObject({ id: expect.any(String) });
  });
});
