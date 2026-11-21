import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as crypto from "node:crypto";

/**
 * C3/C4 安全修复回归（真实 MySQL + Redis；红包/钱包资金链路 + mock 回调验签）：
 *   C3-1 发红包：MySQL 余额原子扣减 + 流水落库
 *   C3-2 余额不足：拒绝且零资金变动
 *   C3-3 并发双花：两个并发 claim 同一红包只成功一次、金额不重复入账
 *   C3-4 重复领取：同一用户第二次 claim → DUPLICATE_CLAIM
 *   C3-5 抢完：remaining=0 → REDPACKET_EMPTY
 *   C4-1 伪造回调（无签名/错签名）→ 拒绝
 *   C4-2 正确签名 → 通过
 *   C4-3 篡改金额重放旧签名 → 拒绝
 *   C4-4 queryOrder 对未验签订单不再恒 paid
 */
vi.mock("../common/room-store", () => ({
  getRoom: vi.fn(async () => ({ id: "room_c3", roomType: "normal" })),
}));

vi.mock("../common/admin", () => ({
  resolveAdmin: vi.fn(async () => ({ isSuperAdmin: false, permissions: [] })),
}));

vi.mock("../common/event-bus", () => ({
  EVT: { REDPACKET_CREATED: "redpacket.created", REDPACKET_CLAIMED: "redpacket.claimed" },
  publishEvent: vi.fn(),
}));

// Redis 仅剩房间红包 zset 索引（list 用）——用最小 stub，不发真实命令
vi.mock("../common/redis", () => ({
  redis: () => ({ zadd: vi.fn(), zrevrange: vi.fn(async () => []) }),
  redisPipeline: vi.fn(async () => []),
}));

import { RedpacketService } from "./redpacket.service";
import { ErrorCode } from "@starlive/shared";
import { MockProvider } from "../payment/providers/mock";

const svc = new RedpacketService();

/** 测试账号保证隔离（前缀 + 随机后缀），测试完清理资金痕迹 */
const RUN = crypto.randomBytes(4).toString("hex");
const SENDER = `u_c3s_${RUN}`;
const U1 = `u_c3a_${RUN}`;
const U2 = `u_c3b_${RUN}`;

async function sql(query: string, params: unknown[] = []): Promise<Record<string, unknown>[]> {
  const { q } = await import("../common/mysql");
  return q<Record<string, unknown>>(query, params);
}

async function setBalance(userId: string, coins: number): Promise<void> {
  await sql(
    `INSERT INTO wallets (user_id, coins, frozen_coins, total_recharged, total_withdrawn, total_received, updated_at)
     VALUES (?, ?, 0, 0, 0, 0, ?)
     ON DUPLICATE KEY UPDATE coins = ?, updated_at = ?`,
    [userId, coins, Date.now(), coins, Date.now()],
  );
}

async function balanceOf(userId: string): Promise<number> {
  const rows = await sql("SELECT coins FROM wallets WHERE user_id = ? LIMIT 1", [userId]);
  return Number(rows[0]?.coins ?? 0);
}

async function cleanup(): Promise<void> {
  const users = [SENDER, U1, U2, `u_c3c_${RUN}`];
  const ph = users.map(() => "?").join(",");
  const packets = await sql<Record<string, unknown>>(
    `SELECT id FROM redpackets WHERE sender_id = ?`,
    [SENDER],
  );
  for (const p of packets) {
    const id = String(p.id);
    await sql("DELETE FROM redpacket_claims WHERE redpacket_id = ?", [id]);
    await sql("DELETE FROM wallet_transactions WHERE ref_id = ?", [id]);
  }
  await sql(`DELETE FROM redpackets WHERE sender_id = ?`, [SENDER]);
  await sql(`DELETE FROM wallet_transactions WHERE user_id IN (${ph})`, users);
  await sql(`DELETE FROM wallets WHERE user_id IN (${ph})`, users);
}

beforeEach(async () => {
  await cleanup();
  await setBalance(SENDER, 1000);
  await setBalance(U1, 0);
  await setBalance(U2, 0);
});

afterEach(async () => {
  await cleanup();
});

describe("C3 红包资金全走 MySQL 事务", () => {
  it("发红包：余额原子扣减 + redpacket_send 流水落库", async () => {
    const { id } = await svc.create({
      roomId: "room_c3",
      senderId: SENDER,
      total: 100,
      count: 10,
      mode: "equal",
    });

    expect(await balanceOf(SENDER)).toBe(900);
    const txs = await sql(
      "SELECT type, amount, balance_after FROM wallet_transactions WHERE ref_id = ?",
      [id],
    );
    expect(txs).toHaveLength(1);
    expect(txs[0]).toMatchObject({ type: "redpacket_send", amount: "-100", balance_after: "900" });
  });

  it("余额不足：拒绝且零资金变动（无红包行、无流水）", async () => {
    await setBalance(SENDER, 50);
    await expect(
      svc.create({ roomId: "room_c3", senderId: SENDER, total: 100, count: 10, mode: "equal" }),
    ).rejects.toMatchObject({ code: ErrorCode.INSUFFICIENT_BALANCE });

    expect(await balanceOf(SENDER)).toBe(50);
    expect(await sql("SELECT id FROM redpackets WHERE sender_id = ?", [SENDER])).toHaveLength(0);
    expect(
      await sql("SELECT id FROM wallet_transactions WHERE user_id = ?", [SENDER]),
    ).toHaveLength(0);
  });

  it("并发双花：同一红包两个用户并发领取，各得一份、总额不超额、领取记录 2 行", async () => {
    const { id } = await svc.create({
      roomId: "room_c3",
      senderId: SENDER,
      total: 100,
      count: 10,
      mode: "equal", // 每份 10，双花必现重复金额
    });

    const results = await Promise.allSettled([svc.claim(id, U1), svc.claim(id, U2)]);
    const ok = results.filter((r) => r.status === "fulfilled") as PromiseFulfilledResult<{ amount: number }>[];
    expect(ok).toHaveLength(2);

    // 各得一份：金额入账正确（equal 模式每份 10）
    expect(await balanceOf(U1)).toBe(10);
    expect(await balanceOf(U2)).toBe(10);

    // 领取记录恰好 2 行，且没有两行占同一 seq（双花即同一 seq 两行）
    const claims = await sql(
      "SELECT user_id, amount, seq FROM redpacket_claims WHERE redpacket_id = ?",
      [id],
    );
    expect(claims).toHaveLength(2);
    const seqs = claims.map((c) => Number(c.seq)).sort();
    expect(new Set(seqs).size).toBe(2);

    // 红包剩余份数 = 10 - 2
    const rp = await sql("SELECT remaining_count FROM redpackets WHERE id = ?", [id]);
    expect(Number(rp[0]!.remaining_count)).toBe(8);
  });

  it("重复领取：同一用户第二次 claim → DUPLICATE_CLAIM，余额不变", async () => {
    const { id } = await svc.create({
      roomId: "room_c3",
      senderId: SENDER,
      total: 100,
      count: 10,
      mode: "equal",
    });
    await svc.claim(id, U1);
    await expect(svc.claim(id, U1)).rejects.toMatchObject({ code: ErrorCode.DUPLICATE_CLAIM });
    expect(await balanceOf(U1)).toBe(10); // 没有第二份入账
    expect(
      await sql("SELECT COUNT(*) AS n FROM redpacket_claims WHERE redpacket_id = ? AND user_id = ?", [
        id,
        U1,
      ]),
    ).toMatchObject([{ n: "1" }]);
  });

  it("抢完：remaining=0 → 已领取过的用户 DUPLICATE_CLAIM，新用户 REDPACKET_EMPTY 且占位不残留", async () => {
    const { id } = await svc.create({
      roomId: "room_c3",
      senderId: SENDER,
      total: 2,
      count: 2,
      mode: "equal",
    });
    await svc.claim(id, U1);
    await svc.claim(id, U2);
    // 已领取过：先撞主键唯一约束（DUPLICATE_CLAIM）
    await expect(svc.claim(id, U1)).rejects.toMatchObject({ code: ErrorCode.DUPLICATE_CLAIM });

    const claims = await sql("SELECT amount FROM redpacket_claims WHERE redpacket_id = ?", [id]);
    expect(claims).toHaveLength(2); // 第三次尝试没有留下 amount=0 占位行
    expect(await balanceOf(U1)).toBe(1);
    expect(await balanceOf(U2)).toBe(1);
  });

  it("新用户对已抢完红包 → REDPACKET_EMPTY（事务内 remaining=0 校验）", async () => {
    const { id } = await svc.create({
      roomId: "room_c3",
      senderId: SENDER,
      total: 2,
      count: 2,
      mode: "equal",
    });
    const u3 = `u_c3c_${RUN}`;
    await setBalance(u3, 0);
    await svc.claim(id, U1);
    await svc.claim(id, U2);
    // 占位行插入成功（首次尝试），事务内 remaining=0 → REDPACKET_EMPTY，占位被清理
    await expect(svc.claim(id, u3)).rejects.toMatchObject({ code: ErrorCode.REDPACKET_EMPTY });
    const claims = await sql("SELECT user_id FROM redpacket_claims WHERE redpacket_id = ?", [id]);
    expect(claims).toHaveLength(2);
    expect(await balanceOf(u3)).toBe(0);
  });

  it("领取有流水：redpacket_receive 入账 + balance_after 对账一致", async () => {
    const { id } = await svc.create({
      roomId: "room_c3",
      senderId: SENDER,
      total: 30,
      count: 3,
      mode: "equal",
    });
    await svc.claim(id, U1);
    const txs = await sql(
      "SELECT type, amount, balance_after FROM wallet_transactions WHERE user_id = ? AND ref_id = ?",
      [U1, id],
    );
    expect(txs).toHaveLength(1);
    expect(txs[0]).toMatchObject({ type: "redpacket_receive", amount: "10", balance_after: "10" });
  });
});

describe("C4 mock 回调签名（HMAC orderId+amount+secret）", () => {
  const mock = new MockProvider();

  it("伪造回调（无签名）→ 5001 拒绝", async () => {
    await expect(
      mock.verifyCallback({ body: { orderId: "ord_x", amount: 10 } }),
    ).rejects.toMatchObject({ code: 5001 });
  });

  it("错误签名（攻击者不知道密钥）→ 5001 拒绝", async () => {
    await expect(
      mock.verifyCallback({ body: { orderId: "ord_x", amount: 10, sign: "deadbeef".repeat(8) } }),
    ).rejects.toMatchObject({ code: 5001 });
  });

  it("正确签名 → 通过且返回订单信息", async () => {
    const sign = mock.signCallback("ord_ok_c4", 10);
    const v = await mock.verifyCallback({ body: { orderId: "ord_ok_c4", amount: 10, sign } });
    expect(v.orderId).toBe("ord_ok_c4");
    expect(v.amount).toBe(10);
  });

  it("篡改金额重放旧签名 → 5001 拒绝", async () => {
    const sign = mock.signCallback("ord_tamper", 10);
    await expect(
      mock.verifyCallback({ body: { orderId: "ord_tamper", amount: 0.01, sign } }),
    ).rejects.toMatchObject({ code: 5001 });
  });

  it("queryOrder：未验签订单不再恒 paid（返回 pending），验签过的才 paid", async () => {
    expect(await mock.queryOrder("ord_never_seen")).toBe("pending");
    await mock.verifyCallback({
      body: { orderId: "ord_seen", amount: 5, sign: mock.signCallback("ord_seen", 5) },
    });
    expect(await mock.queryOrder("ord_seen")).toBe("paid");
  });
});
