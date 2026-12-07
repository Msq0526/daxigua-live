import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as crypto from "node:crypto";

/**
 * 资金托管（真实 MySQL）：连麦 / 私密通话「先付费、后履约」的钱怎么走
 *   escrowCoins   可用余额 → 冻结（钱还在付款方自己账上）
 *   settleEscrow  履约完成：付款方冻结 -X，收款方可用 +X
 *   releaseEscrow  未履约：付款方冻结 -X，可用 +X
 * 关键保证：收款方哪怕余额为 0（已经把钱花光），退款 / 解冻也不受影响。
 */
const RUN = crypto.randomBytes(4).toString("hex");
const PAYER = `u_esc_p_${RUN}`;
const PAYEE = `u_esc_r_${RUN}`;
/** 每条都连真实 MySQL：全量一起跑时建连接、等行锁会慢，单条放宽到 30 秒（逻辑本身不依赖时间） */
const SLOW = 30_000;

async function sql(query: string, params: unknown[] = []): Promise<Record<string, unknown>[]> {
  const { q } = await import("../common/mysql");
  return q<Record<string, unknown>>(query, params);
}

async function wallet(id: string): Promise<{ coins: number; frozen: number; received: number }> {
  const rows = await sql("SELECT coins, frozen_coins, total_received FROM wallets WHERE user_id = ? LIMIT 1", [id]);
  return {
    coins: Number(rows[0]?.coins ?? 0),
    frozen: Number(rows[0]?.frozen_coins ?? 0),
    received: Number(rows[0]?.total_received ?? 0),
  };
}

async function ledger(id: string) {
  const rows = await sql(
    "SELECT type, amount, balance_after FROM wallet_transactions WHERE user_id = ? ORDER BY created_at, id",
    [id],
  );
  return rows.map((r) => `${r.type}:${r.amount}@${r.balance_after}`);
}

async function cleanup(): Promise<void> {
  await sql("DELETE FROM wallet_transactions WHERE user_id IN (?, ?)", [PAYER, PAYEE]);
  await sql("DELETE FROM wallets WHERE user_id IN (?, ?)", [PAYER, PAYEE]);
}

beforeEach(async () => {
  await cleanup();
  const now = Date.now();
  await sql(
    `INSERT INTO wallets (user_id, coins, frozen_coins, total_recharged, total_withdrawn, total_received, updated_at)
     VALUES (?, 100, 0, 100, 0, 0, ?), (?, 0, 0, 0, 0, 0, ?)`,
    [PAYER, now, PAYEE, now],
  );
}, SLOW);

afterEach(async () => {
  await cleanup();
}, SLOW);

describe("escrowCoins：冻结", { timeout: SLOW }, () => {
  it("可用余额减少、冻结增加，流水记一笔负数（钱没离开付款方的钱包行）", async () => {
    const { escrowCoins } = await import("../common/wallet-store");
    await expect(escrowCoins(PAYER, 60, "mic_pay", "mic_1")).resolves.toEqual({ coinsAfter: 40, frozenAfter: 60 });
    expect(await wallet(PAYER)).toMatchObject({ coins: 40, frozen: 60 });
    expect(await ledger(PAYER)).toEqual(["mic_pay:-60@40"]);
  });

  it("余额不足 → INSUFFICIENT_BALANCE，钱包不变", async () => {
    const { escrowCoins } = await import("../common/wallet-store");
    await expect(escrowCoins(PAYER, 101, "pv_pay", "pv_1")).rejects.toMatchObject({ code: "INSUFFICIENT_BALANCE" });
    expect(await wallet(PAYER)).toMatchObject({ coins: 100, frozen: 0 });
    expect(await ledger(PAYER)).toEqual([]);
  });

  it("非法金额直接拒绝", async () => {
    const { escrowCoins } = await import("../common/wallet-store");
    await expect(escrowCoins(PAYER, 0, "mic_pay", "x")).rejects.toThrow(/positive integer/);
    await expect(escrowCoins(PAYER, 1.5, "mic_pay", "x")).rejects.toThrow(/positive integer/);
  });

  it("钱包行不存在时自动建行，再按 0 余额判定不足", async () => {
    const { escrowCoins } = await import("../common/wallet-store");
    await expect(escrowCoins(`${PAYER}_new`, 1, "mic_pay", "x")).rejects.toMatchObject({ code: "INSUFFICIENT_BALANCE" });
    await sql("DELETE FROM wallets WHERE user_id = ?", [`${PAYER}_new`]);
  });
});

describe("settleEscrow：履约结算", { timeout: SLOW }, () => {
  it("付款方冻结减少、收款方入账并累计收礼；收款方没有钱包行也能结算", async () => {
    const { escrowCoins, settleEscrow } = await import("../common/wallet-store");
    await escrowCoins(PAYER, 60, "mic_pay", "mic_1");
    await expect(settleEscrow(PAYER, PAYEE, 60, "mic_income", "mic_1")).resolves.toEqual({
      payerFrozenAfter: 0,
      payeeAfter: 60,
    });
    expect(await wallet(PAYER)).toMatchObject({ coins: 40, frozen: 0 });
    expect(await wallet(PAYEE)).toMatchObject({ coins: 60, frozen: 0, received: 60 });
    expect(await ledger(PAYEE)).toEqual(["mic_income:60@60"]);
  });

  it("结算金额超过冻结额 → ESCROW_SHORT（不会把别人的提现冻结挪用掉），两边都不变", async () => {
    const { escrowCoins, settleEscrow } = await import("../common/wallet-store");
    await escrowCoins(PAYER, 30, "mic_pay", "mic_1");
    await expect(settleEscrow(PAYER, PAYEE, 31, "mic_income", "mic_1")).rejects.toMatchObject({ code: "ESCROW_SHORT" });
    expect(await wallet(PAYER)).toMatchObject({ coins: 70, frozen: 30 });
    expect(await wallet(PAYEE)).toMatchObject({ coins: 0 });
  });

  it("重复结算同一笔 → 第二次 ESCROW_SHORT（防重复入账）", async () => {
    const { escrowCoins, settleEscrow } = await import("../common/wallet-store");
    await escrowCoins(PAYER, 50, "pv_pay", "pv_1");
    await settleEscrow(PAYER, PAYEE, 50, "pv_income", "pv_1");
    await expect(settleEscrow(PAYER, PAYEE, 50, "pv_income", "pv_1")).rejects.toMatchObject({ code: "ESCROW_SHORT" });
    expect(await wallet(PAYEE)).toMatchObject({ coins: 50 });
  });
});

describe("releaseEscrow：未履约退回", { timeout: SLOW }, () => {
  it("冻结减少、可用余额恢复；收款方余额为 0 也完全不受影响", async () => {
    const { escrowCoins, releaseEscrow } = await import("../common/wallet-store");
    await escrowCoins(PAYER, 80, "pv_pay", "pv_1");
    await expect(releaseEscrow(PAYER, 80, "pv_refund", "pv_1")).resolves.toEqual({ coinsAfter: 100, frozenAfter: 0 });
    expect(await wallet(PAYER)).toMatchObject({ coins: 100, frozen: 0 });
    // 付款方两笔流水：-80（冻结）+80（退回），净额为 0
    expect(await ledger(PAYER)).toEqual(["pv_pay:-80@20", "pv_refund:80@100"]);
    expect(await wallet(PAYEE)).toMatchObject({ coins: 0 });
  });

  it("没有冻结额却要解冻 → ESCROW_SHORT，钱包不变", async () => {
    const { releaseEscrow } = await import("../common/wallet-store");
    await expect(releaseEscrow(PAYER, 10, "pv_refund", "pv_x")).rejects.toMatchObject({ code: "ESCROW_SHORT" });
    expect(await wallet(PAYER)).toMatchObject({ coins: 100, frozen: 0 });
  });

  it("多笔托管同时存在：只动指定那笔的额度", async () => {
    const { escrowCoins, releaseEscrow, settleEscrow } = await import("../common/wallet-store");
    await escrowCoins(PAYER, 30, "mic_pay", "mic_a");
    await escrowCoins(PAYER, 20, "pv_pay", "pv_b");
    expect(await wallet(PAYER)).toMatchObject({ coins: 50, frozen: 50 });
    await releaseEscrow(PAYER, 30, "mic_refund", "mic_a");
    expect(await wallet(PAYER)).toMatchObject({ coins: 80, frozen: 20 });
    await settleEscrow(PAYER, PAYEE, 20, "pv_income", "pv_b");
    expect(await wallet(PAYER)).toMatchObject({ coins: 80, frozen: 0 });
    expect(await wallet(PAYEE)).toMatchObject({ coins: 20, received: 20 });
  });

  it("并发：20 笔各冻结 5，总额不会超扣（余额 100 恰好够）", async () => {
    const { escrowCoins } = await import("../common/wallet-store");
    const results = await Promise.allSettled(
      Array.from({ length: 21 }, (_, i) => escrowCoins(PAYER, 5, "mic_pay", `mic_c${i}`)),
    );
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(20);
    expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);
    expect(await wallet(PAYER)).toMatchObject({ coins: 0, frozen: 100 });
  });
});
