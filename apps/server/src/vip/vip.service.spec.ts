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
      if (s.includes("SUM(watched_seconds)")) {
        // 全站合计：该身份在所有房间的行加总
        const total = [...trialRows]
          .filter(([k]) => k.startsWith(`${params[0]}:`))
          .reduce((n, [, v]) => n + v, 0);
        return [[{ total }], []];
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

// 播放会话（流地址鉴权凭据）：这里只验证「观看心跳 ↔ 凭据」的交互，实现见 play-session.spec.ts
const play = vi.hoisted(() => ({
  issue: vi.fn(async () => "sid_new"),
  renew: vi.fn(async () => false),
  revoke: vi.fn(async () => undefined),
  get: vi.fn(async () => null),
}));
vi.mock("../common/play-session", () => ({
  issueRoomPlaySession: play.issue,
  renewRoomPlaySession: play.renew,
  revokePlaySession: play.revoke,
  getPlaySession: play.get,
  PLAY_SESSION_TTL_MS: 90_000,
}));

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

/** 后台权限：默认既不是超管、也没有「编辑直播间」权限 */
const adminMock = vi.hoisted(() => ({
  resolveAdmin: vi.fn(async () => ({ isSuperAdmin: false, permissions: [] })),
  adminHasAnyPerm: vi.fn(async () => false),
}));
vi.mock("../common/admin", () => adminMock);

/** 进房准入：默认没被踢出 / 拉黑 */
const entry = vi.hoisted(() => ({
  roomEntryDenial: vi.fn(async (): Promise<"kicked" | "blacklisted" | null> => null),
}));
vi.mock("../common/room-authority", () => ({ roomEntryDenial: entry.roomEntryDenial }));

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
import { parsePackages, VipService } from "./vip.service";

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

  it("非房主、也没有「编辑直播间」权限（包括只有「房管」权限点的账号）→ 403", async () => {
    await expect(
      svc().paidToggle("room_1", "u_stranger", { enabled: true, pricePerMinCoins: 10 }),
    ).rejects.toMatchObject({ code: ErrorCode.FORBIDDEN });
    expect(adminMock.adminHasAnyPerm).toHaveBeenCalledWith("u_stranger", ["rooms.write"]);
    expect(db.q).not.toHaveBeenCalled();
  });

  it("有「编辑直播间」权限的管理员也能设（后台「房间管理」里设置付费）", async () => {
    adminMock.adminHasAnyPerm.mockResolvedValue(true);
    const res = await svc().paidToggle("room_1", "u_ops", { enabled: true, pricePerMinCoins: 8 });
    expect(res).toEqual({ roomId: "room_1", isPaid: true, pricePerMinCoins: 8 });
    expect(String(db.q.mock.calls[0][0])).toContain("UPDATE rooms SET is_paid");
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
  /** 放行时固定带一个播放凭据 sid_new（由 issue 桩签发） */
  const WITH_SID = (mode: string, extra: Record<string, unknown> = {}) => ({ ok: true, mode, playSid: "sid_new", ...extra });

  beforeEach(() => {
    vi.clearAllMocks();
    db.q.mockResolvedValue([]);
    db.q1.mockResolvedValue(null);
    redisMock.incrby.mockResolvedValue(10);
    play.issue.mockResolvedValue("sid_new");
    play.renew.mockResolvedValue(false);
    play.get.mockResolvedValue(null);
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

  it("被踢出 / 拉黑的人：心跳 403、手里的凭据作废，不产生任何计费和试看累计", async () => {
    entry.roomEntryDenial.mockResolvedValueOnce("kicked");
    await expect(svc().heartbeat("room_1", "u_1", "sid_old")).rejects.toMatchObject({
      code: ErrorCode.ROOM_KICKED,
      message: "你已被踢出直播间",
    });
    expect(entry.roomEntryDenial).toHaveBeenCalledWith("room_1", { userId: "u_1" });
    expect(play.revoke).toHaveBeenCalledWith("sid_old");
    expect(db.tx).not.toHaveBeenCalled();
    expect(play.issue).not.toHaveBeenCalled();

    entry.roomEntryDenial.mockResolvedValueOnce("blacklisted");
    await expect(svc().heartbeat("room_1", "u:u_1")).rejects.toMatchObject({ code: ErrorCode.ROOM_BLACKLISTED });

    // 游客按游客身份查
    entry.roomEntryDenial.mockResolvedValueOnce("blacklisted");
    await expect(svc().heartbeat("room_1", "g:g_1", "sid_g")).rejects.toMatchObject({
      code: ErrorCode.ROOM_BLACKLISTED,
      message: "你已被房主拉黑，无法观看这个直播间",
    });
    expect(entry.roomEntryDenial).toHaveBeenLastCalledWith("room_1", { guestId: "g_1" });
    expect(play.revoke).toHaveBeenCalledWith("sid_g");
    expect(db.tx).not.toHaveBeenCalled();
  });

  it("进房准入检查出错时不影响正常观众（按没被拦处理）", async () => {
    entry.roomEntryDenial.mockRejectedValueOnce(new Error("redis down"));
    roomStore.getRoom.mockResolvedValueOnce({ id: "room_1", ownerId: "u_1", isPaid: false, pricePerMinCoins: 0 });
    expect(await svc().heartbeat("room_1", "u_1")).toEqual(WITH_SID("owner"));
  });

  it("房主 → mode=owner，不产生任何计费", async () => {
    roomStore.getRoom.mockResolvedValueOnce({
      id: "room_1",
      ownerId: "u_1",
      isPaid: false,
      pricePerMinCoins: 0,
    });
    const res = await svc().heartbeat("room_1", "u_1");
    expect(res).toEqual(WITH_SID("owner"));
    expect(wallet.transferCoins).not.toHaveBeenCalled();
    expect(db.q).not.toHaveBeenCalled();
  });

  it("免费房 + VIP 生效 → mode=vip，不累计试看", async () => {
    db.q1.mockImplementation(async (sql: string) => {
      if (String(sql).includes("COUNT(*)")) return { n: "1" }; // isVipActive
      return null;
    });
    const res = await svc().heartbeat("room_1", "u_1");
    expect(res).toEqual(WITH_SID("vip"));
    expect(db.q).not.toHaveBeenCalled(); // 不碰 watch_trials
  });

  it("免费房试看：同事务原子 UPSERT + SELECT 读回，累计与剩余秒数正确", async () => {
    const s = svc();
    let last;
    for (let i = 1; i <= 3; i += 1) {
      last = await s.heartbeat("room_1", "u_1");
      // 10/20/30 → 剩余 170/160/150（配置 180）
      expect(last).toEqual(WITH_SID("trial", { remainingSeconds: 180 - i * 10 }));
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
    expect(await s.heartbeat("room_1", "u_1")).toEqual(WITH_SID("trial", { remainingSeconds: 10 }));
    // 再一次：累计 180 ≥ 180 → 402 trial_expired；带在手里的凭据同时被吊销
    const e = await s.heartbeat("room_1", "u_1", "sid_live").catch((err) => err);
    expect(e).toBeInstanceOf(HttpException);
    expect(e.getStatus()).toBe(402);
    expect(httpBody(e)).toEqual({ code: 402, data: { ok: false, reason: "trial_expired" } });
    expect(play.revoke).toHaveBeenCalledWith("sid_live");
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

    expect(res).toEqual(WITH_SID("paid"));
    expect(wallet.transferCoins).not.toHaveBeenCalled();
    expect(redisMock.incrby).toHaveBeenCalledWith("paid:u_1:room_1", 10);
    expect(redisMock.expire).toHaveBeenCalledWith("paid:u_1:room_1", 7200);
  });

  it("付费房满 60 秒：观众→房主 room_fee 结算一次，计数回到 0（本次心跳的 10 秒算进下一个周期）", async () => {
    roomStore.getRoom.mockResolvedValue({
      id: "room_1",
      ownerId: "u_owner",
      isPaid: true,
      pricePerMinCoins: 3,
    });
    // 用一个真的会累加的计数器：已经看了 50 秒，这次心跳 +10 正好满一分钟
    let counter = 50;
    redisMock.incrby.mockImplementation(async (_key: string, n: number) => String((counter += n)));
    const res = await svc().heartbeat("room_1", "u_1");

    expect(res).toEqual(WITH_SID("paid"));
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
    expect(incrCalls).toContainEqual(["paid:u_1:room_1", -60]);
    // 以前是「先回退 10 秒、再减 60」，结算后计数落在 -10 → 观众每 70 秒才扣一次钱
    expect(incrCalls).not.toContainEqual(["paid:u_1:room_1", -10]);
    expect(counter).toBe(0);
  });

  it("付费房满 60 秒连续两轮：每 6 次心跳扣一次，不会越扣越慢", async () => {
    roomStore.getRoom.mockResolvedValue({
      id: "room_1",
      ownerId: "u_owner",
      isPaid: true,
      pricePerMinCoins: 3,
    });
    let counter = 0;
    redisMock.incrby.mockImplementation(async (_key: string, n: number) => String((counter += n)));
    // 一共 13 次心跳 = 130 秒：第 6 次、第 12 次各扣一次；剩下的 10 秒留在计数里
    for (let i = 0; i < 13; i++) await svc().heartbeat("room_1", "u_1");
    expect(wallet.transferCoins).toHaveBeenCalledTimes(2);
    expect(counter).toBe(10);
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

    const e = await svc().heartbeat("room_1", "u_1", "sid_paid").catch((err) => err);
    expect(e).toBeInstanceOf(HttpException);
    expect(e.getStatus()).toBe(402);
    expect(httpBody(e)).toEqual({ code: 402, data: { ok: false, reason: "insufficient_balance" } });
    // 余额不足：凭据被吊销，流随后中断
    expect(play.revoke).toHaveBeenCalledWith("sid_paid");
    // 回退了本 tick（-10），但没有减整周期（-60）：下个心跳满 60 再试
    const incrCalls = redisMock.incrby.mock.calls;
    expect(incrCalls).toContainEqual(["paid:u_1:room_1", -10]);
    expect(incrCalls).not.toContainEqual(["paid:u_1:room_1", -60]);
  });

  it("付费房扣费时数据库出错 → 原样上抛（500），同样回退本次心跳，下个心跳重试", async () => {
    roomStore.getRoom.mockResolvedValue({
      id: "room_1",
      ownerId: "u_owner",
      isPaid: true,
      pricePerMinCoins: 1,
    });
    redisMock.incrby.mockResolvedValueOnce(60);
    wallet.transferCoins.mockRejectedValueOnce(Object.assign(new Error("db down"), { code: "ER_BAD_FIELD_ERROR" }));
    await expect(svc().heartbeat("room_1", "u_1")).rejects.toThrow("db down");
    expect(redisMock.incrby.mock.calls).toContainEqual(["paid:u_1:room_1", -10]);
    expect(redisMock.incrby.mock.calls).not.toContainEqual(["paid:u_1:room_1", -60]);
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
    expect(res).toEqual(WITH_SID("paid")); // 不是 vip
    expect(wallet.transferCoins).toHaveBeenCalledTimes(1);
  });

  describe("播放凭据（playSid）：心跳就是凭据的续期", () => {
    // 试看累计是粘性的（前面的用例已把 u_1 在 room_1 的试看耗尽），这里换一个全新的观众
    const U = "u_fresh_viewer";

    it("带着自己的会话来 → 原样续期并返回同一个 sid；没带 / 带了别人的 → 新签一个", async () => {
      play.renew.mockResolvedValue(true);
      const mine = await svc().heartbeat("room_1", U, "sid_mine");
      expect(mine).toMatchObject({ ok: true, mode: "trial", playSid: "sid_mine" });
      expect(play.renew).toHaveBeenCalledWith("sid_mine", `u:${U}`, "room_1", expect.any(Number));

      play.renew.mockResolvedValue(false);
      const fresh = await svc().heartbeat("room_1", U, "sid_not_mine");
      expect(fresh.playSid).toBe("sid_new");
    });

    it("试看剩余时间越少，凭据寿命越短（到期后最多再活 15 秒，防止停发心跳来拖时间）", async () => {
      const s = svc();
      const U2 = "u_fresh_viewer_2"; // 试看累计粘性，换个没用过的观众
      await s.heartbeat("room_1", U2); // 10 秒：剩余 170 秒 + 15 秒余量 > 固定周期 90 秒 → 取 90 秒
      const firstTtl = play.issue.mock.calls[0][0].ttlMs;
      expect(firstTtl).toBe(90_000);
      for (let i = 0; i < 10; i += 1) await s.heartbeat("room_1", U2); // 累计到 110：剩 70 秒 → 凭据只活 85 秒
      const laterTtl = play.issue.mock.calls.at(-1)![0].ttlMs;
      expect(laterTtl).toBe((180 - 110) * 1000 + 15_000);
      expect(laterTtl).toBeLessThan(firstTtl);
    });

    it("会员 / 房主 / 付费房的凭据按固定周期续期（不受试看影响）", async () => {
      db.q1.mockImplementation(async (sql: string) => (String(sql).includes("COUNT(*)") ? { n: "1" } : null));
      const vip = await svc().heartbeat("room_1", "u_vip_viewer");
      expect(vip.mode).toBe("vip");
      expect(play.issue.mock.calls[0][0].ttlMs).toBe(90_000);

      play.issue.mockClear();
      const owner = await svc().heartbeat("room_1", "u_owner");
      expect(owner.mode).toBe("owner");
      expect(play.issue.mock.calls[0][0].ttlMs).toBe(90_000);
    });

    it("密码房：必须带着进房时（已验密码）签发的自己的会话来续期，否则「需要密码」", async () => {
      roomStore.getRoom.mockResolvedValue({
        id: "room_1",
        ownerId: "u_owner",
        isPaid: false,
        pricePerMinCoins: 0,
        passwordHash: "hashed",
      });
      // BizException 的响应体就是消息字符串本身
      const messageOf = (e: unknown) => {
        const r = (e as HttpException).getResponse();
        return typeof r === "string" ? r : (r as { message?: string }).message;
      };
      // 没带会话
      expect(messageOf(await svc().heartbeat("room_1", U).catch((e) => e))).toBe("需要密码");
      // 带了别人的 / 别的房间的 / 通话级的会话
      for (const fake of [
        { subject: "u:u_other", roomId: "room_1" },
        { subject: `u:${U}`, roomId: "room_other" },
        { subject: `u:${U}`, roomId: "room_1", callId: "pv_x" },
      ]) {
        play.get.mockResolvedValueOnce(fake);
        expect(messageOf(await svc().heartbeat("room_1", U, "sid_fake").catch((e) => e))).toBe("需要密码");
      }
      expect(play.issue).not.toHaveBeenCalled();

      // 带着自己的会话 → 正常续期
      play.get.mockResolvedValueOnce({ subject: `u:${U}`, roomId: "room_1" });
      play.renew.mockResolvedValueOnce(true);
      expect(await svc().heartbeat("room_1", U, "sid_mine")).toMatchObject({ ok: true, mode: "trial", playSid: "sid_mine" });
    });
  });

  describe("游客：试看按签名身份记账（此前每次进房都送一段新的试看，刷新即可无限白看）", () => {
    const G = "g:g_guest_1";

    beforeEach(() => {
      // trialRows 是整个文件共享的：上一条用例把这个游客的试看用完了，这里清掉重来
      db.trialRows.delete(`${G}:room_1`);
      db.q1.mockImplementation(async (sql: string, params: unknown[] = []) => {
        const s = String(sql);
        if (!s.includes("AS used")) return null;
        const used = s.includes("SUM(watched_seconds)")
          ? [...db.trialRows].filter(([k]) => k.startsWith(`${params[0]}:`)).reduce((n, [, v]) => n + v, 0)
          : db.trialRows.get(`${params[0]}:${params[1]}`) ?? 0;
        return { used };
      });
    });

    it("进房签发凭据（guestEntry）：新游客拿到凭据；试看越少凭据寿命越短；用完了不给", async () => {
      const s = svc();
      // 一点都没看过：剩余 180 秒 + 15 秒余量 > 90 秒上限 → 取 90 秒
      expect(await s.guestEntry(G, "room_1")).toEqual({ playSid: "sid_new" });
      expect(play.issue.mock.calls[0][0]).toEqual({ subject: G, roomId: "room_1", ttlMs: 90_000 });

      // 看过 120 秒：剩余 60 秒 → 凭据只活 75 秒
      db.trialRows.set(`${G}:room_1`, 120);
      await s.guestEntry(G, "room_1");
      expect(play.issue.mock.calls.at(-1)![0].ttlMs).toBe(60_000 + 15_000);

      // 用完了：不给凭据，告诉前端是试看到期（不是黑屏）
      db.trialRows.set(`${G}:room_1`, 180);
      play.issue.mockClear();
      expect(await s.guestEntry(G, "room_1")).toEqual({ reason: "trial_expired" });
      expect(play.issue).not.toHaveBeenCalled();
    });

    it("被踢出 / 拉黑的游客拿不到播放凭据（绕开进房接口直接调也没用）", async () => {
      const s = svc();
      entry.roomEntryDenial.mockResolvedValueOnce("kicked");
      await expect(s.guestEntry(G, "room_1")).rejects.toMatchObject({ code: ErrorCode.ROOM_KICKED });
      entry.roomEntryDenial.mockResolvedValueOnce("blacklisted");
      await expect(s.guestEntry(G, "room_1")).rejects.toMatchObject({
        code: ErrorCode.ROOM_BLACKLISTED,
        message: "你已被房主拉黑，无法观看这个直播间",
      });
      expect(entry.roomEntryDenial).toHaveBeenCalledWith("room_1", { guestId: "g_guest_1" });
      expect(play.issue).not.toHaveBeenCalled();
    });

    it("游客心跳：免费房按签名身份累计试看，不查会员、不可能是房主", async () => {
      const s = svc();
      const first = await s.heartbeat("room_1", G);
      expect(first).toEqual(WITH_SID("trial", { remainingSeconds: 170 }));
      expect(db.trialRows.get(`${G}:room_1`)).toBe(10);
      // 累计键是带 g: 前缀的签名身份，不会和用户 ID 撞（用户 ID 前缀是 u:）
      expect(db.conn.execute.mock.calls[0][1][0]).toBe(G);
      // 会员查询（memberships）只对登录用户做
      expect(db.q1).not.toHaveBeenCalled();
    });

    it("游客试看是粘性的：心跳到 402 之后，重进（guestEntry）也拿不到凭据", async () => {
      const s = svc();
      db.trialRows.set(`${G}:room_1`, 170);
      const e = await s.heartbeat("room_1", G, "sid_guest").catch((err) => err);
      expect(e.getStatus()).toBe(402);
      expect(httpBody(e)).toEqual({ code: 402, data: { ok: false, reason: "trial_expired" } });
      expect(play.revoke).toHaveBeenCalledWith("sid_guest");
      expect(await s.guestEntry(G, "room_1")).toEqual({ reason: "trial_expired" });
    });

    it("付费房：游客没有钱包 → 不给凭据 / 心跳 402 insufficient_balance，不产生扣费与试看累计", async () => {
      roomStore.getRoom.mockResolvedValue({
        id: "room_1",
        ownerId: "u_owner",
        isPaid: true,
        pricePerMinCoins: 5,
      });
      expect(await svc().guestEntry(G, "room_1")).toEqual({ reason: "insufficient_balance" });
      const e = await svc().heartbeat("room_1", G, "sid_guest").catch((err) => err);
      expect(httpBody(e)).toEqual({ code: 402, data: { ok: false, reason: "insufficient_balance" } });
      expect(play.revoke).toHaveBeenCalledWith("sid_guest");
      expect(wallet.transferCoins).not.toHaveBeenCalled();
      expect(redisMock.incrby).not.toHaveBeenCalled();
      expect(db.conn.execute).not.toHaveBeenCalled();
    });

    it("密码房：游客同样必须带着验过密码的那个会话来续期", async () => {
      roomStore.getRoom.mockResolvedValue({ id: "room_1", ownerId: "u_owner", passwordHash: "hashed" });
      play.get.mockResolvedValueOnce({ subject: "u:someone_else", roomId: "room_1" });
      const e = await svc().heartbeat("room_1", G, "sid_fake").catch((err) => err);
      expect((e as HttpException).getResponse()).toBe("需要密码");
      play.get.mockResolvedValueOnce({ subject: G, roomId: "room_1" });
      play.renew.mockResolvedValueOnce(true);
      expect(await svc().heartbeat("room_1", G, "sid_mine")).toMatchObject({ mode: "trial", playSid: "sid_mine" });
    });
  });

  describe("试看额度按全站累计（默认）：换房间不会重新计时", () => {
    const U = "u_site_viewer";
    const baseConfig = {
      vip_enabled: "true",
      vip_price_coins: "500",
      vip_duration_hours: "24",
      free_trial_seconds: "180",
      paid_room_enabled: "true",
    };
    const clearRows = (prefix: string) => {
      for (const k of [...db.trialRows.keys()]) if (k.startsWith(`${prefix}:`)) db.trialRows.delete(k);
    };

    beforeEach(() => {
      clearRows(U);
      system.getConfig.mockResolvedValue({ ...baseConfig });
      // 游客进房不走事务，直接读「已用秒数」：这里按全站合计回答
      db.q1.mockImplementation(async (sql: string, params: unknown[] = []) => {
        const s = String(sql);
        if (!s.includes("AS used")) return null;
        const used = s.includes("SUM(watched_seconds)")
          ? [...db.trialRows].filter(([k]) => k.startsWith(`${params[0]}:`)).reduce((n, [, v]) => n + v, 0)
          : db.trialRows.get(`${params[0]}:${params[1]}`) ?? 0;
        return { used };
      });
    });

    it("登录观众：在 A 房间看了 120 秒 → 进 B 房间只剩 50 秒；额度用完后回 A / 去 C 都看不了", async () => {
      db.trialRows.set(`${U}:room_a`, 120);
      const first = await svc().heartbeat("room_b", U);
      expect(first).toMatchObject({ ok: true, mode: "trial", remainingSeconds: 50 }); // 120 + 本 tick 10
      for (let i = 0; i < 5; i++) await svc().heartbeat("room_b", U).catch(() => undefined); // 全站累计到 180（最后一拍即 402）
      for (const room of ["room_a", "room_b", "room_c"]) {
        const e = await svc().heartbeat(room, U).catch((err) => err);
        expect(httpBody(e), room).toEqual({ code: 402, data: { ok: false, reason: "trial_expired" } });
      }
    });

    it("游客同样按全站累计：在 A 房间看过 120 秒 → 进 B 房间凭据只剩 75 秒；用完后别的房间也不发", async () => {
      const G2 = "g:g_site";
      clearRows(G2);
      db.trialRows.set(`${G2}:room_a`, 120);
      play.issue.mockClear();
      expect(await svc().guestEntry(G2, "room_b")).toEqual({ playSid: "sid_new" });
      expect(play.issue.mock.calls[0][0].ttlMs).toBe(60_000 + 15_000);
      db.trialRows.set(`${G2}:room_a`, 180);
      play.issue.mockClear();
      expect(await svc().guestEntry(G2, "room_c")).toEqual({ reason: "trial_expired" });
      expect(play.issue).not.toHaveBeenCalled();
      clearRows(G2);
    });

    it("后台把范围切回「每个直播间单独计算」：各房间互不影响", async () => {
      system.getConfig.mockResolvedValue({ ...baseConfig, trial_scope: "room" });
      db.trialRows.set(`${U}:room_a`, 180);
      expect(await svc().heartbeat("room_b", U)).toMatchObject({ ok: true, mode: "trial", remainingSeconds: 170 });
      const e = await svc().heartbeat("room_a", U).catch((err) => err);
      expect(httpBody(e)).toEqual({ code: 402, data: { ok: false, reason: "trial_expired" } });
      db.q1.mockImplementation(async (sql: string, params: unknown[] = []) =>
        String(sql).includes("AS used") ? { used: db.trialRows.get(`${params[0]}:${params[1]}`) ?? 0 } : null,
      );
      play.issue.mockClear();
      // 同一个游客身份：room_a 已用完，room_c 仍是满额度
      db.trialRows.set("g:g_room:room_a", 180);
      expect(await svc().guestEntry("g:g_room", "room_a")).toEqual({ reason: "trial_expired" });
      expect(await svc().guestEntry("g:g_room", "room_c")).toEqual({ playSid: "sid_new" });
      expect(play.issue.mock.calls[0][0].ttlMs).toBe(90_000);
      clearRows("g:g_room");
    });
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

  it("角色带会员权益：没有充值记录也生效，按永久会员展示", async () => {
    db.q1.mockImplementation(async (sql: string) => {
      if (String(sql).includes("MAX(r.grants_vip)")) {
        return { vip: 1, broadcast: 0, external_source: 0 };
      }
      return null;
    });
    const res = await svc().status("u_role");
    expect(res.active).toBe(true);
    expect(res.permanent).toBe(true);
    expect(res.expiresAt).toBe(4102444800000);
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
      trialScope: "site",
      paidRoomEnabled: true,
      packages: [{ days: 1, coins: 500, permanent: false }],
    });
  });

  it("试看范围：只有明确配成 room 才按房间各算各的，其它取值一律按全站累计", async () => {
    system.getConfig.mockResolvedValueOnce({ trial_scope: "room" });
    expect((await svc().settings()).trialScope).toBe("room");
    for (const bad of ["", "global", "SITE", undefined]) {
      system.getConfig.mockResolvedValueOnce({ trial_scope: bad });
      expect((await svc().settings()).trialScope, String(bad)).toBe("site");
    }
    system.getConfig.mockResolvedValue({});
  });
});

describe("parsePackages：会员档位配置（后台「会员」卡片）", () => {
  it("正常的档位：天数、币数取整；天数 0 = 永久", () => {
    expect(
      parsePackages('[{"days":1,"coins":50,"label":"日卡"},{"days":"7","coins":"299.9"},{"days":0,"coins":3000}]', 24, 500),
    ).toEqual([
      { days: 1, coins: 50, permanent: false },
      { days: 7, coins: 299, permanent: false },
      { days: 0, coins: 3000, permanent: true },
    ]);
  });

  it("没配 / 配错了 → 回退旧的单档（按小时数折成天）", () => {
    expect(parsePackages(undefined, 24, 500)).toEqual([{ days: 1, coins: 500, permanent: false }]);
    expect(parsePackages("", 48, 800)).toEqual([{ days: 2, coins: 800, permanent: false }]);
    expect(parsePackages("not json", 24, 500)).toEqual([{ days: 1, coins: 500, permanent: false }]);
    expect(parsePackages("{}", 24, 500)).toEqual([{ days: 1, coins: 500, permanent: false }]);
    expect(parsePackages("[]", 24, 500)).toEqual([{ days: 1, coins: 500, permanent: false }]);
    expect(parsePackages("null", 24, 500)).toEqual([{ days: 1, coins: 500, permanent: false }]);
  });

  it("写得不对的档位丢掉：不会把「0 币」「空天数」凑成一个便宜的永久档卖出去", () => {
    expect(
      parsePackages('[{"coins":0},{"days":-1,"coins":50},{"days":null,"coins":100},{"coins":"abc"},{"days":true,"coins":100},{"days":7,"coins":120},"x",null]', 24, 500),
    ).toEqual([{ days: 7, coins: 120, permanent: false }]);
    // 全都不对：回退
    expect(parsePackages('[{"coins":0},{"days":null,"coins":100}]', 24, 500)).toEqual([
      { days: 1, coins: 500, permanent: false },
    ]);
  });
});
