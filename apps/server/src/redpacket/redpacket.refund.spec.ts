import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as crypto from "node:crypto";

// 这组用例连的是真实 MySQL：全量跑的时候几十个文件抢 CPU 和数据库连接，首个用例（建连接池 + 建表锁等待）
// 偶发超过默认的 5 秒。逻辑本身不依赖时间，放宽超时就行
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

/**
 * 红包过期退回（真实 MySQL）：
 *   24 小时到期后没人抢的那几份退回发送方（旧逻辑这笔钱永久悬空：已扣款、无人领取）。
 *   - 全额未领 → 全额退回；部分已领 → 只退剩余份数对应的金额
 *   - 幂等：只退一次；未过期不退
 *   - 定时清理 sweepExpired 能把过期的捞出来处理
 *
 * 注：多个 spec 文件并发跑在同一个库上，清理用的 DELETE ... IN (?) 会给 wallets 主键加间隙锁，
 *     两个 worker 同时往同一个间隙里 INSERT 偶发死锁（ER_LOCK_DEADLOCK）——这是测试隔离问题，
 *     InnoDB 的常规反馈，统一重试即可。
 */
const RUN = crypto.randomBytes(4).toString("hex");
const SENDER = `u_rp_s_${RUN}`;
const CLAIMER = `u_rp_c_${RUN}`;
const EXTRA = `u_rp_e_${RUN}`;
let ROOM_ID = "";

function isDeadlock(e: unknown): boolean {
  return (e as { code?: string } | null)?.code === "ER_LOCK_DEADLOCK";
}

/** 死锁重试（最多 5 次，带随机退避） */
async function retry<T>(fn: () => Promise<T>): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= 5; attempt++) {
    try {
      return await fn();
    } catch (e) {
      lastErr = e;
      if (!isDeadlock(e) || attempt === 5) throw e;
      await new Promise((r) => setTimeout(r, 10 + Math.floor(Math.random() * 40)));
    }
  }
  throw lastErr;
}

async function sql(query: string, params: unknown[] = []): Promise<Record<string, unknown>[]> {
  const { q, exec } = await import("../common/mysql");
  return retry(async () => {
    if (/^\s*(UPDATE|DELETE|INSERT)/i.test(query)) {
      await exec(query, params);
      return [];
    }
    return q<Record<string, unknown>>(query, params);
  });
}

async function coins(id: string): Promise<number> {
  const rows = await sql("SELECT coins FROM wallets WHERE user_id = ? LIMIT 1", [id]);
  return Number(rows[0]?.coins ?? 0);
}

const IDS = [SENDER, CLAIMER, EXTRA];

async function cleanup(): Promise<void> {
  await sql("DELETE FROM redpacket_claims WHERE user_id IN (?, ?, ?)", IDS);
  await sql("DELETE FROM redpacket_claims WHERE redpacket_id IN (SELECT id FROM redpackets WHERE sender_id = ?)", [SENDER]);
  await sql("DELETE FROM redpackets WHERE sender_id = ?", [SENDER]);
  await sql("DELETE FROM wallet_transactions WHERE user_id IN (?, ?, ?)", IDS);
  await sql("DELETE FROM wallets WHERE user_id IN (?, ?, ?)", IDS);
  if (ROOM_ID) {
    const { redis } = await import("../common/redis");
    // 清掉本用例写进房间红包索引的条目（索引里只留真实存在的红包）
    const ids = (await sql("SELECT id FROM redpackets", [])).map((r) => String(r.id));
    const members = await redis().zrange(`room:redpackets:${ROOM_ID}`, 0, -1);
    for (const m of members) {
      if (m.startsWith("rp_") && !ids.includes(m)) await redis().zrem(`room:redpackets:${ROOM_ID}`, m);
    }
  }
}

beforeEach(async () => {
  await cleanup();
  const rooms = await sql("SELECT id FROM rooms ORDER BY created_at LIMIT 1");
  ROOM_ID = String(rooms[0]?.id ?? "");
  const now = Date.now();
  // 逐行插入（多行 VALUES 在并发清理下更容易撞间隙锁）
  for (const id of IDS) {
    await sql(
      `INSERT INTO wallets (user_id, coins, frozen_coins, total_recharged, total_withdrawn, total_received, updated_at)
       VALUES (?, 0, 0, 0, 0, 0, ?)
       ON DUPLICATE KEY UPDATE coins = 0, frozen_coins = 0`,
      [id, now],
    );
  }
  await sql("UPDATE wallets SET coins = 1000 WHERE user_id = ?", [SENDER]);
});

afterEach(async () => {
  await cleanup();
});

/** 把红包的到期时间改到过去（模拟 24 小时已过） */
async function expireNow(id: string): Promise<void> {
  await sql("UPDATE redpackets SET expires_at = ? WHERE id = ?", [Date.now() - 1000, id]);
}

async function makeService() {
  const { RedpacketService } = await import("./redpacket.service");
  return new RedpacketService();
}

describe("红包过期退回未领部分", () => {
  it("一份都没被抢：到期后全额退回发送方，并写一笔 redpacket_refund 流水", async () => {
    const svc = await makeService();
    const { id } = await retry(() => svc.create({ roomId: ROOM_ID, senderId: SENDER, total: 100, count: 5, mode: "equal" }));
    expect(await coins(SENDER)).toBe(900);

    await expireNow(id);
    await expect(retry(() => svc.refundExpired(id))).resolves.toBe(100);
    expect(await coins(SENDER)).toBe(1000);
    const txs = await sql("SELECT type, amount, balance_after FROM wallet_transactions WHERE user_id = ? AND type = 'redpacket_refund'", [SENDER]);
    expect(txs).toEqual([{ type: "redpacket_refund", amount: "100", balance_after: "1000" }]);
  });

  it("已被抢 2 份：只退剩余 3 份对应的金额", async () => {
    const svc = await makeService();
    const { id } = await retry(() => svc.create({ roomId: ROOM_ID, senderId: SENDER, total: 100, count: 5, mode: "equal" }));
    await retry(() => svc.claim(id, CLAIMER));
    await retry(() => svc.claim(id, EXTRA));
    expect(await coins(CLAIMER)).toBe(20);
    expect(await coins(EXTRA)).toBe(20);

    await expireNow(id);
    // 剩余 3 份 × 20 = 60
    await expect(retry(() => svc.refundExpired(id))).resolves.toBe(60);
    expect(await coins(SENDER)).toBe(960);
  });

  it("幂等：同一笔只退一次；已抢光的红包没有可退金额", async () => {
    const svc = await makeService();
    const { id } = await retry(() => svc.create({ roomId: ROOM_ID, senderId: SENDER, total: 40, count: 2, mode: "equal" }));
    await expireNow(id);
    await expect(retry(() => svc.refundExpired(id))).resolves.toBe(40);
    await expect(retry(() => svc.refundExpired(id))).resolves.toBe(0);
    expect(await coins(SENDER)).toBe(1000);

    const full = await retry(() => svc.create({ roomId: ROOM_ID, senderId: SENDER, total: 40, count: 2, mode: "equal" }));
    await retry(() => svc.claim(full.id, CLAIMER));
    await retry(() => svc.claim(full.id, EXTRA));
    await expireNow(full.id);
    await expect(retry(() => svc.refundExpired(full.id))).resolves.toBe(0);
    expect(await coins(SENDER)).toBe(960);
  });

  it("未过期：不退（哪怕还有剩余）", async () => {
    const svc = await makeService();
    const { id } = await retry(() => svc.create({ roomId: ROOM_ID, senderId: SENDER, total: 60, count: 3, mode: "equal" }));
    await expect(retry(() => svc.refundExpired(id))).resolves.toBe(0);
    expect(await coins(SENDER)).toBe(940);
  });

  it("过期后不能再抢；定时清理把过期未领完的退回，列表标记为已退回", async () => {
    const svc = await makeService();
    const { id } = await retry(() => svc.create({ roomId: ROOM_ID, senderId: SENDER, total: 60, count: 3, mode: "equal" }));
    await expireNow(id);
    await expect(retry(() => svc.claim(id, CLAIMER))).rejects.toMatchObject({ code: 6002 }); // REDPACKET_EXPIRED

    const r = await retry(() => svc.sweepExpired());
    expect(r.checked).toBeGreaterThanOrEqual(1);
    expect(await coins(SENDER)).toBe(1000);
    // 退回后列表接口把它标成已退回，而不是显示「还能抢」
    const list = (await svc.list(ROOM_ID)) as Array<{ id: string; refunded?: boolean; expired: boolean; empty: boolean }>;
    const mine = list.find((x) => x.id === id);
    expect(mine).toMatchObject({ refunded: true, expired: true });
  });
});
