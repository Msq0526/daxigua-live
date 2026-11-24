import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * VIP/付费直播间计费引擎单测（全部 mock，不连真实 MySQL/Redis）：
 * - purchase：开关校验 / 余额不足 INSUFFICIENT_BALANCE / vip_pay 转账 + memberships 写入 / 续费顺延
 * - paid-toggle：权限 / 价格区间 / 开关落库
 * - heartbeat：owner 免计费 / VIP 免试看 / 免费房 trial 原子 UPSERT + 粘性过期 402 / 付费房满 60s 结算 + 余额不足 402
 */
const db = vi.hoisted(() => {
  // 模拟 watch_trials 行：tx 假连接内的 UPSERT 真的累加，SELECT 返回累计值
  const trialRows = new Map<string, number>();
  const conn = {
    query: vi.fn(async (sql: string, params: unknown[] = []) => {
      const s = String(sql);
      if (s.includes("SELECT watched_seconds")) {
        const key = `${params[0]}:${params[1]}`;
        return [[{ watched_seconds: trialRows.get(key) ?? 0 }], []];
      }
      return [[], []];
    }),
    execute: vi.fn(async (sql: string, params: unknown[] = []) => {
      const s = String(sql);
      if (s.includes("INSERT INTO watch_trials")) {
        const key = `${params[0]}:${params[1]}`;
        trialRows.set(key, (trialRows.get(key) ?? 0) + 10);
      }
      return [{ affectedRows: 1 }, []];
    }),
  };
  const tx = vi.fn(async (fn: (c: typeof conn) => Promise<unknown>) => fn(conn));
  return {
    writes: [] as Array<{ sql: string; params: unknown[] }>,
    trialRows,
    conn,
    q: vi.fn(async (_sql: string, _params: unknown[] = []) => [] as unknown[]),
    q1: vi.fn(async (_sql: string, _params: unknown[] = []) => null as unknown),
    exec: vi.fn(async (_sql: string, _params: unknown[] = []) => ({ affectedRows: 1 })),
    tx,
  };
});

vi.mock("../common/mysql", () => db);

const lock = vi.hoisted(() => ({
  acquireLock: vi.fn(async () => vi.fn(async () => undefined)),
}));

vi.mock("../common/lock", () => lock);

const redisMock = vi.hoisted(() => ({
  sismember: vi.fn(async () => 0),
  incrby: vi.fn(async (_key: string, _n: number) => 10),
  expire: vi.fn(async () => 1),
}));

vi.mock("../common/redis", () => ({ redis: () => redisMock }));

const wallet = vi.hoisted(() => ({
  PLATFORM_USER_ID: "platform",
  getBalance: vi.fn(async () => ({ coins: 1000, totalRecharged: 0, totalWithdrawn: 0, frozenCoins: 0 })),
  transferCoins: vi.fn(async () => ({ fromAfter: 500, toAfter: 500 })),
}));

vi.mock("../common/wallet-store", () => wallet);

const roomStore = vi.hoisted(() => ({
  getRoom: vi.fn(async () => ({
    id: "room_1",
    ownerId: "u_owner",
    isPaid: false,
    pricePerMinCoins: 0,
    status: "active",
  })),
  invalidateCache: vi.fn(),
}));

vi.mock("../common/room-store", () => roomStore);

vi.mock("../common/admin", () => ({
  resolveAdmin: vi.fn(async () => ({ isSuperAdmin: false, permissions: [] })),
}));

const system = vi.hoisted(() => ({
  getConfig: vi.fn(async () => ({
    vip_enabled: "true",
    vip_price_coins: "500",
    vip_duration_hours: "24",
    free_trial_seconds: "180",
    paid_room_enabled: "true",
  })),
}));

vi.mock("../system/system.service", () => ({
  SystemService: class {
    getConfig = system.getConfig;
  },
}));

import { HttpException } from "@nestjs/common";
import { ErrorCode } from "@starlive/shared";
import { BizException } from "../common/errors";
import { VipService } from "./vip.service";

const svc = () => new VipService({ getConfig: system.getConfig } as never);

function httpBody(e: unknown): { code: number; data: { ok: boolean; reason: string } } {
  const he = e as HttpException;
  return he.getResponse() as { code: number; data: { ok: boolean; reason: string } };
}

describe("VipService.purchase", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    db.q.mockResolvedValue([]);
    db.q1.mockResolvedValue(null);
    wallet.getBalance.mockResolvedValue({
      coins: 1000,
      totalRecharged: 0,
      totalWithdrawn: 0,
      frozenCoins: 0,
    });
  });

  it("开关关闭 → 403", async () => {
    system.getConfig.mockResolvedValueOnce({ vip_enabled: "false" });
    await expect(svc().purchase("u_1")).rejects.toMatchObject({
      code: ErrorCode.FORBIDDEN,
      getStatus: expect.any(Function),
    });
  });

  it("余额不足 → INSUFFICIENT_BALANCE，且不转账不写 memberships", async () => {
    wallet.getBalance.mockResolvedValueOnce({
      coins: 499,
      totalRecharged: 0,
      totalWithdrawn: 0,
      frozenCoins: 0,
    });
    await expect(svc().purchase("u_1")).rejects.toMatchObject({
      code: ErrorCode.INSUFFICIENT_BALANCE,
    });
    expect(wallet.transferCoins).not.toHaveBeenCalled();
    expect(db.q).not.toHaveBeenCalled();
  });

  it("开通成功：vip_pay 转账给平台 + 写 memberships，到期 = now + 24h", async () => {
    const before = Date.now();
    const res = await svc().purchase("u_1");

    expect(wallet.transferCoins).toHaveBeenCalledTimes(1);
    const [from, to, amount, fromType, toType] = wallet.transferCoins.mock.calls[0];
    expect([from, to, amount, fromType, toType]).toEqual(["u_1", "platform", 500, "vip_pay", "vip_pay"]);

    // memberships INSERT：source=purchase，starts_at≈now，expires_at≈now+24h
    const [sql, params] = db.q.mock.calls[0];
    expect(String(sql)).toContain("INSERT INTO memberships");
    expect(params[1]).toBe("u_1");
    expect(params[2]).toBe("purchase");
    expect(params[3]).toBe(500);
    expect(params[4]).toBeGreaterThanOrEqual(before);
    expect(params[5] - params[4]).toBe(24 * 3600 * 1000);
    expect(res.expiresAt).toBe(params[5]);
    expect(res.priceCoins).toBe(500);
  });

  it("续费：从现有未过期 expires_at 顺延，而不是从 now 起算", async () => {
    const existing = Date.now() + 3600 * 1000; // 还剩 1 小时
    const q1Calls: string[] = [];
    db.q1.mockImplementation(async (sql: string) => {
      const hit = sql.includes("expires_at >");
      q1Calls.push(hit + "|" + sql.slice(0, 70));
      return sql.includes("expires_at >") ? { expires_at: String(existing) } : null;
    });

    const res = await svc().purchase("u_1");
    // 调试（临时）：q1 调用与起算时间
    // eslint-disable-next-line no-console
    console.log("DEBUG q1Calls:", JSON.stringify(q1Calls), "params[4]:", params4Of());
    function params4Of() {
      const [, params] = db.q.mock.calls[0];
      return params?.[4];
    }
    const [, params] = db.q.mock.calls[0];
    expect(params[4]).toBe(existing);
    expect(params[5] - params[4]).toBe(24 * 3600 * 1000);
    expect(res.expiresAt).toBe(params[5]);
  });

  it("首次购买永久档：成功，到期时间 = 永久哨兵（不能被「已是永久」守卫误拦）", async () => {
    system.getConfig.mockResolvedValueOnce({
      vip_enabled: "true",
      vip_packages: '[{"days":1,"coins":50},{"days":0,"coins":3000}]',
    });
    wallet.getBalance.mockResolvedValue({
      coins: 10_000,
      totalRecharged: 0,
      totalWithdrawn: 0,
      frozenCoins: 0,
    });
    const res = await svc().purchase("u_1", 1);
    expect(res.permanent).toBe(true);
    expect(res.expiresAt).toBe(4102444800000);
    expect(res.priceCoins).toBe(3000);
    const [from, to, amount] = wallet.transferCoins.mock.calls[0];
    expect([from, to, amount]).toEqual(["u_1", expect.any(String), 3000]);
    const [, params] = db.q.mock.calls[0];
    expect(params[3]).toBe(3000);
    expect(params[5]).toBe(4102444800000);
  });

  it("已是永久会员再购任意档 → 403，且不转账不写 memberships", async () => {
    db.q1.mockResolvedValueOnce({ expires_at: String(4102444800000) });
    await expect(svc().purchase("u_1")).rejects.toMatchObject({ code: ErrorCode.FORBIDDEN });
    expect(wallet.transferCoins).not.toHaveBeenCalled();
    expect(db.q).not.toHaveBeenCalled();
  });

  it("购买失败（余额不足）时余额锁被释放——不会让用户钱包被占 15 秒", async () => {
    wallet.getBalance.mockResolvedValueOnce({
      coins: 0,
      totalRecharged: 0,
      totalWithdrawn: 0,
      frozenCoins: 0,
    });
    await expect(svc().purchase("u_1")).rejects.toMatchObject({
      code: ErrorCode.INSUFFICIENT_BALANCE,
    });
    const release = await lock.acquireLock.mock.results[0]!.value;
    expect(release).toHaveBeenCalledTimes(1);
  });

  it("购买成功时余额锁同样被释放", async () => {
    await svc().purchase("u_1");
    const release = await lock.acquireLock.mock.results[0]!.value;
    expect(release).toHaveBeenCalledTimes(1);
  });
});

describe("VipService.paidToggle", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    db.q.mockResolvedValue([]);
  });

  it("非房主非管理员 → 403", async () => {
    await expect(
      svc().paidToggle("room_1", "u_stranger", { enabled: true, pricePerMinCoins: 10 }),
    ).rejects.toMatchObject({ code: ErrorCode.FORBIDDEN });
    expect(db.q).not.toHaveBeenCalled();
  });

  it("价格不在 1..1000 → INVALID_AMOUNT", async () => {
    await expect(
      svc().paidToggle("room_1", "u_owner", { enabled: true, pricePerMinCoins: 0 }),
    ).rejects.toMatchObject({ code: ErrorCode.INVALID_AMOUNT });
    await expect(
      svc().paidToggle("room_1", "u_owner", { enabled: true, pricePerMinCoins: 1001 }),
    ).rejects.toMatchObject({ code: ErrorCode.INVALID_AMOUNT });
  });

  it("开启成功：UPDATE rooms 并返回更新后字段", async () => {
    const res = await svc().paidToggle("room_1", "u_owner", {
      enabled: true,
      pricePerMinCoins: 5,
    });
    expect(res).toEqual({ roomId: "room_1", isPaid: true, pricePerMinCoins: 5 });
    const [sql, params] = db.q.mock.calls[0];
    expect(String(sql)).toContain("UPDATE rooms SET is_paid");
    expect(params[0]).toBe(1);
    expect(params[1]).toBe(5);
  });

  it("关闭付费：is_paid=0 且价格清零", async () => {
    const res = await svc().paidToggle("room_1", "u_owner", {
      enabled: false,
      pricePerMinCoins: 5,
    });
    expect(res).toEqual({ roomId: "room_1", isPaid: false, pricePerMinCoins: 0 });
    expect(db.q.mock.calls[0][1][0]).toBe(0);
    expect(db.q.mock.calls[0][1][1]).toBe(0);
  });

  it("paid_room_enabled=false → 403", async () => {
    system.getConfig.mockResolvedValueOnce({ paid_room_enabled: "false" });
    await expect(
      svc().paidToggle("room_1", "u_owner", { enabled: true, pricePerMinCoins: 5 }),
    ).rejects.toMatchObject({ code: ErrorCode.FORBIDDEN });
  });
});

describe("VipService.heartbeat", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    db.q.mockResolvedValue([]);
    db.q1.mockResolvedValue(null);
    redisMock.incrby.mockResolvedValue(10);
    roomStore.getRoom.mockResolvedValue({
      id: "room_1",
      ownerId: "u_owner",
      isPaid: false,
      pricePerMinCoins: 0,
    });
    wallet.getBalance.mockResolvedValue({
      coins: 1000,
      totalRecharged: 0,
      totalWithdrawn: 0,
      frozenCoins: 0,
    });
  });

  it("房主 → mode=owner，不产生任何计费", async () => {
    roomStore.getRoom.mockResolvedValueOnce({
      id: "room_1",
      ownerId: "u_1",
      isPaid: false,
      pricePerMinCoins: 0,
    });
    const res = await svc().heartbeat("room_1", "u_1");
    expect(res).toEqual({ ok: true, mode: "owner" });
    expect(wallet.transferCoins).not.toHaveBeenCalled();
    expect(db.q).not.toHaveBeenCalled();
  });

  it("免费房 + VIP 生效 → mode=vip，不累计试看", async () => {
    db.q1.mockImplementation(async (sql: string) => {
      if (String(sql).includes("COUNT(*)")) return { n: "1" }; // isVipActive
      return null;
    });
    const res = await svc().heartbeat("room_1", "u_1");
    expect(res).toEqual({ ok: true, mode: "vip" });
    expect(db.q).not.toHaveBeenCalled(); // 不碰 watch_trials
  });

  it("免费房试看：同事务原子 UPSERT + SELECT 读回，累计与剩余秒数正确", async () => {
    const s = svc();
    let last;
    for (let i = 1; i <= 3; i += 1) {
      last = await s.heartbeat("room_1", "u_1");
      // 10/20/30 → 剩余 170/160/150（配置 180）
      expect(last).toEqual({ ok: true, mode: "trial", remainingSeconds: 180 - i * 10 });
    }
    // UPSERT 在 tx 假连接上执行
    expect(db.conn.execute).toHaveBeenCalledTimes(3);
    const [upsertSql, upsertParams] = db.conn.execute.mock.calls[0];
    const sql = String(upsertSql);
    expect(sql).toContain("INSERT INTO watch_trials");
    expect(sql).toContain("ON DUPLICATE KEY UPDATE watched_seconds = watched_seconds + 10");
    expect(upsertParams[0]).toBe("u_1");
    expect(upsertParams[1]).toBe("room_1");
    // UPSERT 单语句完成累计：INSERT..ON DUP 里没有再嵌 SELECT（两步写法禁止项）
    expect((sql.match(/select/gi) ?? []).length).toBe(0);
    // 读回与 UPSERT 在同一事务
    expect(db.tx).toHaveBeenCalled();
  });

  it("试看过期（watched>=180）→ 402 trial_expired；且过期是粘性的（再心跳仍 402）", async () => {
    const s = svc();
    // 先累计到 160：下一次心跳到 170，还剩 10 秒
    db.trialRows.set("u_1:room_1", 160);
    expect(await s.heartbeat("room_1", "u_1")).toEqual({
      ok: true,
      mode: "trial",
      remainingSeconds: 10,
    });
    // 再一次：累计 180 ≥ 180 → 402 trial_expired
    const e = await s.heartbeat("room_1", "u_1").catch((err) => err);
    expect(e).toBeInstanceOf(HttpException);
    expect(e.getStatus()).toBe(402);
    expect(httpBody(e)).toEqual({ code: 402, data: { ok: false, reason: "trial_expired" } });
    // 触发 402 的这次心跳：UPSERT 已提交（180），随后才判 402 —— 计数只增不减
    expect(db.trialRows.get("u_1:room_1")).toBe(180);
    const e2 = await s.heartbeat("room_1", "u_1").catch((err) => err);
    expect(httpBody(e2)).toEqual({ code: 402, data: { ok: false, reason: "trial_expired" } });
    // 粘性：402 后数据继续累计（180→190），永不清零、永不重置
    expect(db.trialRows.get("u_1:room_1")).toBe(190);
  });

  it("付费房 <60 秒：只累计计数，不结算", async () => {
    roomStore.getRoom.mockResolvedValue({
      id: "room_1",
      ownerId: "u_owner",
      isPaid: true,
      pricePerMinCoins: 1,
    });
    redisMock.incrby.mockResolvedValueOnce(10); // 0+10 < 60
    const res = await svc().heartbeat("room_1", "u_1");

    expect(res).toEqual({ ok: true, mode: "paid" });
    expect(wallet.transferCoins).not.toHaveBeenCalled();
    expect(redisMock.incrby).toHaveBeenCalledWith("paid:u_1:room_1", 10);
    expect(redisMock.expire).toHaveBeenCalledWith("paid:u_1:room_1", 7200);
  });

  it("付费房满 60 秒：观众→房主 room_fee 结算一次，计数减 60", async () => {
    roomStore.getRoom.mockResolvedValue({
      id: "room_1",
      ownerId: "u_owner",
      isPaid: true,
      pricePerMinCoins: 3,
    });
    redisMock.incrby.mockResolvedValueOnce(60); // 恰好满一分钟
    const res = await svc().heartbeat("room_1", "u_1");

    expect(res).toEqual({ ok: true, mode: "paid" });
    expect(wallet.transferCoins).toHaveBeenCalledTimes(1);
    const [from, to, amount, fromType, toType, meta] = wallet.transferCoins.mock.calls[0];
    expect([from, to, amount, fromType, toType, meta]).toEqual([
      "u_1",
      "u_owner",
      3,
      "room_fee",
      "room_fee",
      "room_1",
    ]);
    const incrCalls = redisMock.incrby.mock.calls;
    expect(incrCalls).toContainEqual(["paid:u_1:room_1", 10]);
    expect(incrCalls).toContainEqual(["paid:u_1:room_1", -10]); // 先回退本 tick
    expect(incrCalls).toContainEqual(["paid:u_1:room_1", -60]); // 再减整周期
  });

  it("付费房余额不足 → 402 insufficient_balance，计数保留待重试", async () => {
    roomStore.getRoom.mockResolvedValue({
      id: "room_1",
      ownerId: "u_owner",
      isPaid: true,
      pricePerMinCoins: 1,
    });
    redisMock.incrby.mockResolvedValueOnce(60);
    wallet.transferCoins.mockRejectedValueOnce(
      Object.assign(new Error("insufficient_balance"), { code: "INSUFFICIENT_BALANCE" }),
    );

    const e = await svc().heartbeat("room_1", "u_1").catch((err) => err);
    expect(e).toBeInstanceOf(HttpException);
    expect(e.getStatus()).toBe(402);
    expect(httpBody(e)).toEqual({ code: 402, data: { ok: false, reason: "insufficient_balance" } });
    // 回退了本 tick（-10），但没有减整周期（-60）
    const incrCalls = redisMock.incrby.mock.calls;
    expect(incrCalls).toContainEqual(["paid:u_1:room_1", -10]);
    expect(incrCalls).not.toContainEqual(["paid:u_1:room_1", -60]);
  });

  it("VIP 不豁免付费房：付费房内 VIP 仍走计费", async () => {
    roomStore.getRoom.mockResolvedValue({
      id: "room_1",
      ownerId: "u_owner",
      isPaid: true,
      pricePerMinCoins: 1,
    });
    db.q1.mockResolvedValue({ n: "1" }); // VIP 生效
    redisMock.incrby.mockResolvedValueOnce(60);

    const res = await svc().heartbeat("room_1", "u_1");
    expect(res).toEqual({ ok: true, mode: "paid" }); // 不是 vip
    expect(wallet.transferCoins).toHaveBeenCalledTimes(1);
  });
});

describe("VipService.status", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    db.q1.mockResolvedValue(null);
  });

  it("未开通：active=false, expiresAt=0，配置字段齐全", async () => {
    const res = await svc().status("u_1");
    expect(res).toEqual({
      active: false,
      expiresAt: 0,
      priceCoins: 500,
      durationHours: 24,
      enabled: true,
      freeTrialSeconds: 180,
      permanent: false,
      packages: [{ days: 1, coins: 500, permanent: false }],
    });
  });

  it("生效中：active=true + 到期时间", async () => {
    const exp = Date.now() + 60_000;
    db.q1.mockResolvedValueOnce({ expires_at: String(exp) });
    const res = await svc().status("u_1");
    expect(res.active).toBe(true);
    expect(res.expiresAt).toBe(exp);
  });
});

describe("VipService.settings 默认值兜底", () => {
  it("配置缺失时用契约默认值", async () => {
    system.getConfig.mockResolvedValueOnce({});
    const s = await svc().settings();
    expect(s).toEqual({
      vipEnabled: true,
      vipPriceCoins: 500,
      vipDurationHours: 24,
      freeTrialSeconds: 180,
      paidRoomEnabled: true,
      packages: [{ days: 1, coins: 500, permanent: false }],
    });
  });
});
