import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as crypto from "node:crypto";

/**
 * L2 提现并发单测（真实 MySQL）：
 *   - 余额充足：requestWithdrawal 事务内 FOR UPDATE 扣款 + 冻结 + 写申请
 *   - 并发双提现：两笔并发扣同一余额，只有一笔成功（第二笔干净拒绝 INSUFFICIENT_BALANCE，不再 500）
 *   - 超过余额：拒绝且零资金变动
 * mock system.service（提现配置）与 room-store 无关；wallet.service 的 redis 只用于 distribute。
 */
vi.mock("../common/redis", () => ({
  redis: () => ({ hgetall: async () => ({}), hset: async () => 1 }),
}));
vi.mock("../system/system.service", () => ({
  SystemService: class {
    getConfig() {
      return Promise.resolve({
        min_withdrawal: "10",
        withdrawal_fee: "20",
        currency_name: "西瓜币",
      });
    }
  },
}));
vi.mock("../payment/payment.service", () => ({
  PaymentService: class {},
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
     ON DUPLICATE KEY UPDATE coins = ?, frozen_coins = ?, updated_at = ?`,
    [U, coins, frozen, Date.now(), coins, frozen, Date.now()],
  );
}

async function balances(): Promise<{ coins: number; frozen: number }> {
  const rows = await sql("SELECT coins, frozen_coins FROM wallets WHERE user_id = ? LIMIT 1", [U]);
  return { coins: Number(rows[0]?.coins ?? 0), frozen: Number(rows[0]?.frozen_coins ?? 0) };
}

async function cleanup(): Promise<void> {
  const wds = await sql("SELECT id FROM withdrawals WHERE user_id = ?", [U]);
  await sql("DELETE FROM withdrawals WHERE user_id = ?", [U]);
  await sql("DELETE FROM wallet_transactions WHERE user_id = ?", [U]);
  await sql("DELETE FROM wallets WHERE user_id = ?", [U]);
  void wds;
}

beforeEach(async () => {
  await cleanup();
  await setBalance(100);
});

afterEach(async () => {
  await cleanup();
});

describe("L2 提现并发（FOR UPDATE 事务）", () => {
  it("正常提现：扣款 + 等额冻结 + 申请落库", async () => {
    const svc = newSvc();
    const { id } = await svc.requestWithdrawal(U, 40);
    expect(id).toBeTruthy();
    const b = await balances();
    expect(b.coins).toBe(60);
    expect(b.frozen).toBe(40);
    const wds = await sql("SELECT amount_fen, status FROM withdrawals WHERE user_id = ?", [U]);
    expect(wds).toHaveLength(1);
    expect(wds[0]).toMatchObject({ amount_fen: "4000", status: "pending" });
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
    const b = await balances();
    expect(b.coins).toBe(20);
    expect(b.frozen).toBe(80);
    const wds = await sql("SELECT id FROM withdrawals WHERE user_id = ?", [U]);
    expect(wds).toHaveLength(1);
  });

  it("超过余额：拒绝且零资金变动（无申请行）", async () => {
    const svc = newSvc();
    await expect(svc.requestWithdrawal(U, 999)).rejects.toMatchObject({ code: 2001 });
    const b = await balances();
    expect(b.coins).toBe(100);
    expect(b.frozen).toBe(0);
    expect(await sql("SELECT id FROM withdrawals WHERE user_id = ?", [U])).toHaveLength(0);
  });

  it("低于最低提现额 → WITHDRAW_BELOW_MIN", async () => {
    const svc = newSvc();
    await expect(svc.requestWithdrawal(U, 5)).rejects.toMatchObject({ code: 2003 });
  });

  it("小数金额拒绝（币为整数账本）", async () => {
    const svc = newSvc();
    await expect(svc.requestWithdrawal(U, 10.5)).rejects.toMatchObject({ code: 2002 });
  });
});
