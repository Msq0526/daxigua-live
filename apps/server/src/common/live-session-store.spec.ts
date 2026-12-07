import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * 直播场次收益存储：
 *   - 礼物入账：只累加当前 live 场次；金额 <= 0 直接忽略
 *   - 封盘：把该房间 status='live' 的场次置 ended 并写 ended_at / updated_at
 *   - 范围汇总：以 live_sessions 表为准，按上海时区切天，算总额 / 场次 / 笔数 / 平均 / 日汇总
 * MySQL 全部 mock，不连真实数据库。
 */
const db = vi.hoisted(() => ({
  q: vi.fn(async (_sql: string, _params: unknown[] = []) => [] as unknown[]),
  q1: vi.fn(async (_sql: string, _params: unknown[] = []) => null as unknown),
}));
vi.mock("./mysql", () => ({ q: db.q, q1: db.q1 }));
vi.mock("./audit", () => ({ genId: () => "ls_test" }));

import {
  addGiftToLiveSession,
  earningsDayRange,
  earningsMonthRange,
  earningsPresetRange,
  endLiveSession,
  listLiveSessions,
  summarizeLiveEarnings,
} from "./live-session-store";

const norm = (sql: string) => sql.replace(/\s+/g, " ").trim();

beforeEach(() => {
  vi.clearAllMocks();
  db.q.mockResolvedValue([]);
});

describe("addGiftToLiveSession", () => {
  it("把礼物金额和笔数累加到该房间当前 live 场次", async () => {
    await addGiftToLiveSession("room_1", 66);
    expect(db.q).toHaveBeenCalledTimes(1);
    const [sql, params] = db.q.mock.calls[0] as [string, unknown[]];
    const s = norm(sql);
    expect(s).toContain("gift_total = gift_total + ?");
    expect(s).toContain("gift_count = gift_count + 1");
    expect(s).toContain("WHERE room_id=? AND status='live'");
    expect(params[0]).toBe(66);
    expect(params[1]).toBeTypeOf("number");
    expect(params[2]).toBe("room_1");
  });

  it("金额非正数：不写库", async () => {
    await addGiftToLiveSession("room_1", 0);
    await addGiftToLiveSession("room_1", -5);
    expect(db.q).not.toHaveBeenCalled();
  });
});

describe("endLiveSession", () => {
  it("封盘该房间当前 live 场次，并写 updated_at", async () => {
    await endLiveSession("room_1");
    expect(db.q).toHaveBeenCalledTimes(1);
    const [sql, params] = db.q.mock.calls[0] as [string, unknown[]];
    const s = norm(sql);
    expect(s).toContain("SET status='ended', ended_at=?");
    expect(s).toContain("updated_at=?");
    expect(s).toContain("WHERE room_id=? AND status='live'");
    expect(params[1]).toBeTypeOf("number");
    expect(params[2]).toBe("room_1");
  });
});

describe("listLiveSessions 分页兜底", () => {
  it("NaN / 小数 / 超大 pageSize 收敛到合法 LIMIT，不影响查询", async () => {
    db.q1.mockResolvedValueOnce({ c: 1 });
    db.q.mockResolvedValue([]);
    const r = await listLiveSessions("u1", { page: Number.NaN, pageSize: 1e9 });
    expect(r.total).toBe(1);
    const [, params] = db.q.mock.calls[0] as [string, unknown[]];
    expect(params).toEqual(["u1", 100, 0]);
  });
});

describe("时间范围（Asia/Shanghai）", () => {
  // 2026-12-07 12:00:00 +08:00
  const NOW = Date.UTC(2026, 11, 7, 4, 0, 0);

  it("今天 / 昨天 / 本月 / 上月", () => {
    const today = earningsPresetRange("today", NOW);
    expect(today.label).toBe("2026-12-07");
    expect(today.from).toBe(Date.UTC(2026, 11, 6, 16, 0, 0));
    expect(today.to - today.from).toBe(86400_000);

    expect(earningsPresetRange("yesterday", NOW).label).toBe("2026-12-06");
    expect(earningsPresetRange("month", NOW).label).toBe("2026-12");
    expect(earningsPresetRange("month", NOW).from).toBe(Date.UTC(2026, 11, 1) - 8 * 3600_000);
    expect(earningsPresetRange("lastMonth", NOW).label).toBe("2026-11");
    expect(earningsPresetRange("lastMonth", NOW).to).toBe(earningsPresetRange("month", NOW).from);
  });

  it("一月跨年：上个月是上一年 12 月", () => {
    const jan = Date.UTC(2026, 0, 15, 4, 0, 0); // 2026-01-15 12:00 +08:00
    expect(earningsPresetRange("lastMonth", jan).label).toBe("2025-12");
  });

  it("自定义某天 / 某月；非法日期返回 null", () => {
    const day = earningsDayRange("2026-12-07");
    expect(day).not.toBeNull();
    expect(day!.from).toBe(Date.UTC(2026, 11, 6, 16, 0, 0));
    expect(day!.to - day!.from).toBe(86400_000);
    expect(day!.label).toBe("2026-12-07");

    const month = earningsMonthRange("2026-02");
    expect(month).not.toBeNull();
    expect(month!.to - month!.from).toBe(28 * 86400_000); // 2026 不是闰年
    expect(month!.label).toBe("2026-02");

    expect(earningsDayRange("2026-02-30")).toBeNull();
    expect(earningsMonthRange("2026-13")).toBeNull();
    expect(earningsMonthRange("2026-1")).toBeNull();
  });
});

describe("summarizeLiveEarnings", () => {
  it("按场次聚合总额、笔数、平均、日汇总，并带上场次明细", async () => {
    // 2026-12-07 12:00 +08:00
    const now = Date.UTC(2026, 11, 7, 4, 0, 0);
    db.q.mockResolvedValue([
      {
        id: "ls_2",
        room_id: "room_1",
        owner_id: "u1",
        title: "晚场",
        started_at: Date.UTC(2026, 11, 6, 17, 0, 0), // 2026-12-07 01:00 +08:00
        ended_at: Date.UTC(2026, 11, 6, 18, 30, 0), // 时长 5400 秒
        gift_total: "100", // mysql2 bigNumberStrings 会返回字符串
        gift_count: "3",
        status: "ended",
        meta: null,
      },
      {
        id: "ls_1",
        room_id: "room_1",
        owner_id: "u1",
        title: null,
        started_at: Date.UTC(2026, 11, 6, 10, 0, 0), // 2026-12-06 18:00 +08:00
        ended_at: null, // 仍在播：时长算到 now
        gift_total: "50",
        gift_count: 2,
        status: "live",
        meta: null,
      },
    ]);

    const range = earningsMonthRange("2026-12")!;
    const r = await summarizeLiveEarnings("u1", range, now);

    expect(r.from).toBe(range.from);
    expect(r.to).toBe(range.to);
    expect(r.label).toBe("2026-12");
    expect(r.totalCoins).toBe(150);
    expect(r.sessionCount).toBe(2);
    expect(r.giftCount).toBe(5);
    expect(r.avgCoins).toBe(75);
    // 日汇总按日期升序
    expect(r.daily).toEqual([
      { date: "2026-12-06", coins: 50, sessionCount: 1, giftCount: 2 },
      { date: "2026-12-07", coins: 100, sessionCount: 1, giftCount: 3 },
    ]);
    // 场次明细保留 SQL 的倒序，并算出时长
    expect(r.sessions.map((s) => s.id)).toEqual(["ls_2", "ls_1"]);
    expect(r.sessions[0]).toMatchObject({
      roomId: "room_1",
      title: "晚场",
      durationSeconds: 5400,
      coins: 100,
      giftCount: 3,
      status: "ended",
    });
    expect(r.sessions[1].endedAt).toBeNull();
    expect(r.sessions[1].durationSeconds).toBe(18 * 3600);
    expect(r.sessions[1].status).toBe("live");
  });

  it("范围内没有场次：全部为 0 / 空数组", async () => {
    db.q.mockResolvedValue([]);
    const r = await summarizeLiveEarnings("u1", earningsDayRange("2026-12-07")!);
    expect(r.totalCoins).toBe(0);
    expect(r.sessionCount).toBe(0);
    expect(r.giftCount).toBe(0);
    expect(r.avgCoins).toBe(0);
    expect(r.daily).toEqual([]);
    expect(r.sessions).toEqual([]);
  });

  it("查询条件：owner_id + started_at 落在 [from, to)", async () => {
    const range = earningsDayRange("2026-12-07")!;
    await summarizeLiveEarnings("u1", range);
    const [sql, params] = db.q.mock.calls[0] as [string, unknown[]];
    const s = norm(sql);
    expect(s).toContain("FROM live_sessions");
    expect(s).toContain("owner_id=?");
    expect(s).toContain("started_at >= ?");
    expect(s).toContain("started_at < ?");
    expect(params).toEqual(["u1", range.from, range.to]);
  });
});
