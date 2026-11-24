import type { TransactionType } from "@starlive/shared";
import { genId } from "./audit";
import { q, q1, tx } from "./mysql";

/**
 * 平台收款账户（没有登录入口，钱进了就锁在平台账上）：
 * VIP 开通费、抽奖手续费、导入频道的打赏都归它——不进任何个人钱包。
 */
export const PLATFORM_USER_ID = "platform";

/**
 * 钱包/流水存储 —— MySQL 实现（P1 迁移）
 * 对外签名与 Redis 版一致；内部全部走事务 + 行锁，余额不允许扣成负数。
 * 与 Redis 版的语义差异（都是修正，不是行为倒退）：
 *   1) transferCoins 用 SELECT ... FOR UPDATE 双行加锁（按 id 排序，避免死锁），要么全成功要么全回滚
 *   2) coins 有 CHECK(coins >= 0) 约束兜底，不会出现负数余额
 *   3) 流水与余额在同一事务内写入，不会出现"扣了钱没记流水"
 */
export interface BalanceRecord {
  coins: number;
  totalRecharged: number;
  totalWithdrawn: number;
  frozenCoins: number;
}

interface WalletRow {
  user_id: string;
  coins: string | number;
  frozen_coins: string | number;
  total_recharged: string | number;
  total_withdrawn: string | number;
  total_received: string | number;
}

const ZERO: BalanceRecord = {
  coins: 0,
  totalRecharged: 0,
  totalWithdrawn: 0,
  frozenCoins: 0,
};

function toBalance(r: WalletRow | null): BalanceRecord {
  if (!r) return { ...ZERO };
  return {
    coins: Number(r.coins),
    totalRecharged: Number(r.total_recharged),
    totalWithdrawn: Number(r.total_withdrawn),
    frozenCoins: Number(r.frozen_coins),
  };
}

/** 确保钱包行存在（幂等） */
async function ensureWallet(userId: string): Promise<void> {
  await q(
    `INSERT INTO wallets (user_id, coins, frozen_coins, total_recharged, total_withdrawn, total_received, updated_at)
     VALUES (?, 0, 0, 0, 0, 0, ?)
     ON DUPLICATE KEY UPDATE user_id = user_id`,
    [userId, Date.now()],
  );
}

export async function getBalance(userId: string): Promise<BalanceRecord> {
  const row = await q1<WalletRow>("SELECT * FROM wallets WHERE user_id = ? LIMIT 1", [userId]);
  return toBalance(row);
}

export interface BalanceDelta {
  coins?: number;
  totalRecharged?: number;
  totalWithdrawn?: number;
  frozenCoins?: number;
}

/** 原子增减余额字段（单条 UPDATE，余额不足时由 CHECK 约束拒绝） */
export async function applyBalanceDelta(
  userId: string,
  delta: BalanceDelta,
): Promise<void> {
  const sets: string[] = [];
  const params: unknown[] = [];

  if (delta.coins) {
    sets.push("coins = coins + ?");
    params.push(delta.coins);
  }
  if (delta.totalRecharged) {
    sets.push("total_recharged = total_recharged + ?");
    params.push(delta.totalRecharged);
  }
  if (delta.totalWithdrawn) {
    sets.push("total_withdrawn = total_withdrawn + ?");
    params.push(delta.totalWithdrawn);
  }
  if (delta.frozenCoins) {
    sets.push("frozen_coins = frozen_coins + ?");
    params.push(delta.frozenCoins);
  }
  if (sets.length === 0) return;

  sets.push("updated_at = ?");
  params.push(Date.now(), userId);

  await ensureWallet(userId);
  await q(`UPDATE wallets SET ${sets.join(", ")} WHERE user_id = ?`, params);
}

/**
 * 币转账：扣付款方 + 入账收款方 + 双方流水，同一事务内完成。
 * 余额不足直接抛错（调用方会转成业务错误码）。
 *
 * 并发说明：高并发下 InnoDB 仍可能出现死锁（ER_LOCK_DEADLOCK），
 * 这里统一做「失败重试」而不是任其失败 —— 死锁是数据库的常规反馈，重试即可（最多 5 次，带随机退避）。
 */
export async function transferCoins(
  fromUserId: string,
  toUserId: string,
  amount: number,
  fromType: TransactionType,
  toType: TransactionType,
  meta?: string,
): Promise<{ fromAfter: number; toAfter: number }> {
  if (amount <= 0) throw new Error("transferCoins: amount must be > 0");

  // 钱包行预建在事务外，减少事务内的写锁范围（行不存在时才写，通常是空操作）
  await ensureWallet(fromUserId);
  if (toUserId !== fromUserId) await ensureWallet(toUserId);

  const runOnce = () =>
    tx(async (conn) => {
      // 固定加锁顺序，避免双向转账互相等待造成死锁
      const ids = [fromUserId, toUserId].sort();
      const [rows] = await conn.query(
        `SELECT user_id, coins FROM wallets WHERE user_id IN (?, ?) ORDER BY user_id FOR UPDATE`,
        ids,
      );
      const map = new Map<string, number>();
      for (const r of rows as Array<{ user_id: string; coins: string | number }>) {
        map.set(r.user_id, Number(r.coins));
      }
      const fromBefore = map.get(fromUserId) ?? 0;
      if (fromBefore < amount) {
        const err = new Error("insufficient_balance");
        (err as Error & { code?: string }).code = "INSUFFICIENT_BALANCE";
        throw err;
      }

      const now = Date.now();
      await conn.execute("UPDATE wallets SET coins = coins - ?, updated_at = ? WHERE user_id = ?", [
        amount,
        now,
        fromUserId,
      ]);
      await conn.execute(
        "UPDATE wallets SET coins = coins + ?, total_received = total_received + ?, updated_at = ? WHERE user_id = ?",
        [amount, amount, now, toUserId],
      );

      const fromAfter = fromBefore - amount;
      const toAfter = (map.get(toUserId) ?? 0) + amount;
      const ts = Date.now();

      const fromTx = genId("tx_");
      const toTx = genId("tx_");
      await conn.execute(
        `INSERT INTO wallet_transactions (id, user_id, type, amount, balance_after, ref_id, meta, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?), (?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          fromTx,
          fromUserId,
          fromType,
          -amount,
          fromAfter,
          meta ?? null,
          meta ?? null,
          ts,
          toTx,
          toUserId,
          toType,
          amount,
          toAfter,
          meta ?? null,
          meta ?? null,
          ts,
        ],
      );

      return { fromAfter, toAfter };
    });

  let lastErr: unknown;
  for (let attempt = 1; attempt <= 5; attempt++) {
    try {
      return await runOnce();
    } catch (e) {
      const code = (e as Error & { code?: string }).code ?? "";
      if (code === "INSUFFICIENT_BALANCE") throw e;
      const retryable =
        code === "ER_LOCK_DEADLOCK" || code === "ER_LOCK_WAIT_TIMEOUT" || code === "ER_LOCK_TABLE_FULL";
      lastErr = e;
      if (!retryable || attempt === 5) throw e;
      await new Promise((r) => setTimeout(r, 5 + Math.floor(Math.random() * 25)));
    }
  }
  throw lastErr;
}

/** 高并发下 InnoDB 可能出现的死锁 / 锁等待超时：统一「失败重试」（最多 5 次，带随机退避） */
async function withDeadlockRetry<T>(runOnce: () => Promise<T>): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= 5; attempt++) {
    try {
      return await runOnce();
    } catch (e) {
      const code = (e as Error & { code?: string }).code ?? "";
      if (code === "INSUFFICIENT_BALANCE" || code === "ESCROW_SHORT") throw e;
      const retryable =
        code === "ER_LOCK_DEADLOCK" || code === "ER_LOCK_WAIT_TIMEOUT" || code === "ER_LOCK_TABLE_FULL";
      lastErr = e;
      if (!retryable || attempt === 5) throw e;
      await new Promise((r) => setTimeout(r, 5 + Math.floor(Math.random() * 25)));
    }
  }
  throw lastErr;
}

function insufficient(): Error {
  const err = new Error("insufficient_balance");
  (err as Error & { code?: string }).code = "INSUFFICIENT_BALANCE";
  return err;
}

function escrowShort(): Error {
  const err = new Error("escrow_short");
  (err as Error & { code?: string }).code = "ESCROW_SHORT";
  return err;
}

/**
 * 资金托管（连麦 / 私密通话这类「先付费、后履约」的场景）：
 *   escrowCoins    付款方 available coins → frozen_coins（钱还在付款方自己的钱包行里，只是被冻结）
 *   settleEscrow   履约完成：付款方 frozen_coins -X，收款方 coins +X（钱这时才到收款方账上）
 *   releaseEscrow  未履约（拒绝 / 取消 / 超时）：付款方 frozen_coins -X，coins +X
 * 旧流程是申请时直接把钱转给主播，主播把钱花掉后拒绝就没法退款；
 * 托管下钱始终在付款方账上，退款不会因为主播余额不足而失败。
 */

/** 冻结付款方 amount 币（流水按 type 记一笔负数，钱离开可用余额） */
export async function escrowCoins(
  userId: string,
  amount: number,
  type: TransactionType,
  refId: string,
): Promise<{ coinsAfter: number; frozenAfter: number }> {
  if (!Number.isInteger(amount) || amount <= 0) {
    throw new Error("escrowCoins: amount must be a positive integer");
  }
  await ensureWallet(userId);
  return withDeadlockRetry(() =>
    tx(async (conn) => {
      const [rows] = await conn.query(
        "SELECT coins, frozen_coins FROM wallets WHERE user_id = ? LIMIT 1 FOR UPDATE",
        [userId],
      );
      const row = (rows as WalletRow[])[0];
      const coins = Number(row?.coins ?? 0);
      const frozen = Number(row?.frozen_coins ?? 0);
      if (coins < amount) throw insufficient();
      const now = Date.now();
      await conn.execute(
        "UPDATE wallets SET coins = coins - ?, frozen_coins = frozen_coins + ?, updated_at = ? WHERE user_id = ?",
        [amount, amount, now, userId],
      );
      await conn.execute(
        `INSERT INTO wallet_transactions (id, user_id, type, amount, balance_after, ref_id, meta, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [genId("tx_"), userId, type, -amount, coins - amount, refId, refId, now],
      );
      return { coinsAfter: coins - amount, frozenAfter: frozen + amount };
    }),
  );
}

/** 履约完成：把付款方托管的 amount 币结算给收款方（收款方记一笔 payeeType 正数流水） */
export async function settleEscrow(
  payerId: string,
  payeeId: string,
  amount: number,
  payeeType: TransactionType,
  refId: string,
): Promise<{ payerFrozenAfter: number; payeeAfter: number }> {
  if (!Number.isInteger(amount) || amount <= 0) {
    throw new Error("settleEscrow: amount must be a positive integer");
  }
  if (!payeeId) throw new Error("settleEscrow: payeeId is required");
  await ensureWallet(payerId);
  if (payeeId !== payerId) await ensureWallet(payeeId);

  return withDeadlockRetry(() =>
    tx(async (conn) => {
      // 固定加锁顺序，避免与转账互相等待造成死锁
      const ids = [payerId, payeeId].sort();
      const [rows] = await conn.query(
        `SELECT user_id, coins, frozen_coins FROM wallets WHERE user_id IN (?, ?) ORDER BY user_id FOR UPDATE`,
        ids,
      );
      const map = new Map<string, { coins: number; frozen: number }>();
      for (const r of rows as Array<{ user_id: string; coins: string | number; frozen_coins: string | number }>) {
        map.set(r.user_id, { coins: Number(r.coins), frozen: Number(r.frozen_coins) });
      }
      const payer = map.get(payerId) ?? { coins: 0, frozen: 0 };
      const payee = map.get(payeeId) ?? { coins: 0, frozen: 0 };
      if (payer.frozen < amount) throw escrowShort();

      const now = Date.now();
      await conn.execute(
        "UPDATE wallets SET frozen_coins = frozen_coins - ?, updated_at = ? WHERE user_id = ?",
        [amount, now, payerId],
      );
      if (payeeId !== payerId) {
        await conn.execute(
          "UPDATE wallets SET coins = coins + ?, total_received = total_received + ?, updated_at = ? WHERE user_id = ?",
          [amount, amount, now, payeeId],
        );
        await conn.execute(
          `INSERT INTO wallet_transactions (id, user_id, type, amount, balance_after, ref_id, meta, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          [genId("tx_"), payeeId, payeeType, amount, payee.coins + amount, refId, refId, now],
        );
      }
      return { payerFrozenAfter: payer.frozen - amount, payeeAfter: payee.coins + amount };
    }),
  );
}

/** 未履约：把付款方托管的 amount 币解冻回可用余额（记一笔 refundType 正数流水） */
export async function releaseEscrow(
  userId: string,
  amount: number,
  refundType: TransactionType,
  refId: string,
): Promise<{ coinsAfter: number; frozenAfter: number }> {
  if (!Number.isInteger(amount) || amount <= 0) {
    throw new Error("releaseEscrow: amount must be a positive integer");
  }
  return withDeadlockRetry(() =>
    tx(async (conn) => {
      const [rows] = await conn.query(
        "SELECT coins, frozen_coins FROM wallets WHERE user_id = ? LIMIT 1 FOR UPDATE",
        [userId],
      );
      const row = (rows as WalletRow[])[0];
      const coins = Number(row?.coins ?? 0);
      const frozen = Number(row?.frozen_coins ?? 0);
      if (frozen < amount) throw escrowShort();
      const now = Date.now();
      await conn.execute(
        "UPDATE wallets SET frozen_coins = frozen_coins - ?, coins = coins + ?, updated_at = ? WHERE user_id = ?",
        [amount, amount, now, userId],
      );
      await conn.execute(
        `INSERT INTO wallet_transactions (id, user_id, type, amount, balance_after, ref_id, meta, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [genId("tx_"), userId, refundType, amount, coins + amount, refId, refId, now],
      );
      return { coinsAfter: coins + amount, frozenAfter: frozen - amount };
    }),
  );
}

export async function addTransaction(
  userId: string,
  type: TransactionType,
  amount: number,
  balanceAfter: number,
  meta?: string,
): Promise<string> {
  const txId = genId("tx_");
  await q(
    `INSERT INTO wallet_transactions (id, user_id, type, amount, balance_after, ref_id, meta, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [txId, userId, type, amount, balanceAfter, meta ?? null, meta ?? null, Date.now()],
  );
  return txId;
}

/** 流水列表：返回与 Redis 版同样的字符串字典结构，调用方无需改 */
export async function listTransactions(
  userId: string,
  limit = 50,
): Promise<Record<string, string>[]> {
  const rows = await q<{
    id: string;
    user_id: string;
    type: string;
    amount: string | number;
    balance_after: string | number;
    meta: string | null;
    created_at: string | number;
  }>(
    `SELECT id, user_id, type, amount, balance_after, meta, created_at
       FROM wallet_transactions
      WHERE user_id = ?
      ORDER BY created_at DESC, id DESC
      LIMIT ?`,
    [userId, Math.min(Math.max(limit, 1), 100)],
  );

  return rows.map((r) => ({
    id: r.id,
    userId: r.user_id,
    type: r.type,
    amount: String(r.amount),
    balanceAfter: String(r.balance_after),
    meta: r.meta ?? "",
    ts: String(r.created_at),
  }));
}

/** 资金安全：给某用户加锁读余额（对账/提现用） */
export async function getBalanceForUpdate(userId: string): Promise<BalanceRecord> {
  return tx(async (conn) => {
    await conn.execute(
      `INSERT INTO wallets (user_id, coins, frozen_coins, total_recharged, total_withdrawn, total_received, updated_at)
       VALUES (?, 0, 0, 0, 0, 0, ?) ON DUPLICATE KEY UPDATE user_id = user_id`,
      [userId, Date.now()],
    );
    const [rows] = await conn.query("SELECT * FROM wallets WHERE user_id = ? FOR UPDATE", [userId]);
    const arr = rows as WalletRow[];
    return toBalance(arr[0] ?? null);
  });
}
