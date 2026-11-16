import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * 钱包转账的关键不变量（MySQL 事务实现）：
 *   1) 余额不足抛 code="INSUFFICIENT_BALANCE"，且不写任何余额/流水
 *   2) 成功时余额增减与双方流水在同一事务内写入
 *   3) 行锁按 user_id 排序获取，避免双向转账死锁；死锁错误自动重试
 * 这里 mock ./mysql 的 q / tx，tx 用一个假连接执行回调，不连真实数据库。
 */
const db = vi.hoisted(() => {
  const writes: Array<{ sql: string; params: unknown[] }> = [];

  const conn = {
    query: vi.fn(async (_sql: string, _params?: unknown[]) => [[], []] as [unknown, unknown]),
    execute: vi.fn(async (sql: string, params: unknown[] = []) => {
      writes.push({ sql: String(sql), params });
      return [{ affectedRows: 1 }, []];
    }),
  };

  const q = vi.fn(async (_sql: string, _params: unknown[] = []) => [] as unknown[]);
  const tx = vi.fn(async (fn: (c: typeof conn) => Promise<unknown>) => fn(conn));

  return {
    writes,
    conn,
    q,
    tx,
    q1: vi.fn(async (_sql: string, _params: unknown[] = []) => null as unknown),
    exec: vi.fn(async (_sql: string, _params: unknown[] = []) => ({ affectedRows: 1 })),
  };
});

vi.mock("./mysql", () => ({
  q: db.q,
  q1: db.q1,
  exec: db.exec,
  tx: db.tx,
}));

import { transferCoins } from "./wallet-store";

const walletRows = (fromCoins: number, toCoins: number) => [
  [
    { user_id: "u_a", coins: String(toCoins) },
    { user_id: "u_b", coins: String(fromCoins) },
  ],
  [],
];

describe("transferCoins（MySQL 事务 + 行锁）", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    db.writes.length = 0;
    db.q.mockResolvedValue([]);
    db.conn.query.mockResolvedValue([[], []]);
  });

  it("余额不足抛 INSUFFICIENT_BALANCE，且不写余额/流水", async () => {
    db.conn.query.mockResolvedValueOnce(walletRows(5, 0)); // u_b 只有 5 币

    await expect(
      transferCoins("u_b", "u_a", 10, "transfer_out", "transfer_in"),
    ).rejects.toMatchObject({ code: "INSUFFICIENT_BALANCE" });

    // 事务开启过，但回滚（由 mysql.tx 负责），事务内没有任何写入
    expect(db.tx).toHaveBeenCalledTimes(1);
    expect(db.conn.execute).not.toHaveBeenCalled();
    expect(db.writes).toHaveLength(0);
  });

  it("转账成功：扣款、入账、双方流水一次写完，行锁按 id 排序", async () => {
    db.conn.query.mockResolvedValueOnce(walletRows(20, 100)); // from=u_b(20) → to=u_a(100)

    const res = await transferCoins("u_b", "u_a", 10, "transfer_out", "transfer_in", "gift:42");

    expect(res).toEqual({ fromAfter: 10, toAfter: 110 });

    // 加锁顺序固定为 id 升序，与调用方传参顺序无关（双向转账不死锁的关键）
    const [lockSql, lockParams] = db.conn.query.mock.calls[0];
    expect(String(lockSql)).toContain("FOR UPDATE");
    expect(lockParams).toEqual(["u_a", "u_b"]);

    // 钱包行预建：幂等 INSERT ... ON DUPLICATE KEY，付款方/收款方各一次
    expect(db.q).toHaveBeenCalledTimes(2);
    expect(String(db.q.mock.calls[0][0])).toContain("ON DUPLICATE KEY UPDATE");

    // 3 条写：扣款、入账、一条 INSERT 写双方流水
    expect(db.conn.execute).toHaveBeenCalledTimes(3);

    const [fromSql, fromParams] = db.conn.execute.mock.calls[0];
    expect(String(fromSql)).toContain("coins = coins - ?");
    expect(fromParams).toEqual([10, expect.any(Number), "u_b"]);

    const [toSql, toParams] = db.conn.execute.mock.calls[1];
    expect(String(toSql)).toContain("coins = coins + ?");
    expect(toParams).toEqual([10, 10, expect.any(Number), "u_a"]);

    const [ledgerSql, ledgerParams] = db.conn.execute.mock.calls[2];
    expect(String(ledgerSql)).toContain("INSERT INTO wallet_transactions");
    expect(ledgerParams).toHaveLength(16);
    // 付款方流水：-10，余额 10
    expect(ledgerParams[1]).toBe("u_b");
    expect(ledgerParams[2]).toBe("transfer_out");
    expect(ledgerParams[3]).toBe(-10);
    expect(ledgerParams[4]).toBe(10);
    expect(ledgerParams[5]).toBe("gift:42");
    // 收款方流水：+10，余额 110
    expect(ledgerParams[9]).toBe("u_a");
    expect(ledgerParams[10]).toBe("transfer_in");
    expect(ledgerParams[11]).toBe(10);
    expect(ledgerParams[12]).toBe(110);
    expect(ledgerParams[13]).toBe("gift:42");
  });

  it("金额非正数直接拒绝，不开事务", async () => {
    await expect(
      transferCoins("u_b", "u_a", 0, "transfer_out", "transfer_in"),
    ).rejects.toThrow(/amount must be > 0/);
    expect(db.tx).not.toHaveBeenCalled();
    expect(db.q).not.toHaveBeenCalled();
    expect(db.conn.execute).not.toHaveBeenCalled();
  });

  it("遇到 ER_LOCK_DEADLOCK 自动重试并最终成功", async () => {
    const deadlock = Object.assign(new Error("Deadlock found when trying to get lock"), {
      code: "ER_LOCK_DEADLOCK",
    });
    db.tx.mockRejectedValueOnce(deadlock);
    db.conn.query.mockResolvedValueOnce(walletRows(20, 100));

    const res = await transferCoins("u_b", "u_a", 10, "transfer_out", "transfer_in");

    expect(res).toEqual({ fromAfter: 10, toAfter: 110 });
    expect(db.tx).toHaveBeenCalledTimes(2);
    expect(db.conn.execute).toHaveBeenCalledTimes(3);
  });
});
