import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * 充值等级 level-store 单测：
 *   - 阈值计算 computeLevel/levelFor（0~10，每级 ×10）
 *   - 月切换失效 isLevelActive（严格续费制：period_key 不匹配 / 当月充值未达阈值 → false）
 *   - 免费连麦扣减 consumeFreeMic（仅当月有效且剩余>0 才扣）
 *   - 升级补差 onRecharge（升级时 free_mic_left += 新总 - 旧总）
 * mock ./mysql 与 ./config-store，不连真实数据库。
 */
const db = vi.hoisted(() => ({
  q: vi.fn(),
  q1: vi.fn(),
  exec: vi.fn(async (_sql: string, _params: unknown[] = []) => ({ affectedRows: 1 })),
}));

const cfg = vi.hoisted(() => ({
  getBizConfig: vi.fn(async () => ({})),
}));

vi.mock("./mysql", () => ({
  q: db.q,
  q1: db.q1,
  exec: db.exec,
}));

vi.mock("./config-store", () => ({
  getBizConfig: cfg.getBizConfig,
}));

// isLevelActive 现内置超管短路（resolveAdmin）：本文件只测普通用户语义，mock 成非超管
vi.mock("./admin", () => ({
  resolveAdmin: vi.fn(async () => ({ isSuperAdmin: false, permissions: [] })),
}));

import { DEFAULT_LEVELS } from "./level-store";
import {
  consumeFreeMic,
  isLevelActive,
  levelConfig,
  levelFor,
  monthKey,
  onRecharge,
  type LevelStatusRow,
} from "./level-store";

const cur = monthKey();

function row(over: Partial<LevelStatusRow> = {}): LevelStatusRow {
  return {
    user_id: "u_1",
    level: 1,
    achieved_at: 1,
    period_key: cur,
    period_recharge: 1000,
    free_mic_left: 5,
    free_mic_total: 5,
    updated_at: 1,
    ...over,
  };
}

describe("computeLevel（阈值计算）", () => {
  it("0 币 → level 0；1000 → VIP1；10000 → VIP2；每级 ×10", () => {
    expect(levelFor(0, DEFAULT_LEVELS)).toBe(0);
    expect(levelFor(999, DEFAULT_LEVELS)).toBe(0);
    expect(levelFor(1000, DEFAULT_LEVELS)).toBe(1);
    expect(levelFor(10000, DEFAULT_LEVELS)).toBe(2);
    expect(levelFor(100000, DEFAULT_LEVELS)).toBe(3);
    expect(levelFor(1e12, DEFAULT_LEVELS)).toBe(10);
    expect(levelFor(Number.MAX_SAFE_INTEGER, DEFAULT_LEVELS)).toBe(10);
  });

  it("等级配置：VIP1 freeMic=5，每级 +10，VIP10=95", () => {
    expect(levelConfig(1, DEFAULT_LEVELS)?.freeMicPerMonth).toBe(5);
    expect(levelConfig(2, DEFAULT_LEVELS)?.freeMicPerMonth).toBe(15);
    expect(levelConfig(10, DEFAULT_LEVELS)?.freeMicPerMonth).toBe(95);
  });
});

describe("isLevelActive（自然月保持 / 严格续费制；超管短路另见 entry spec）", () => {
  it("当月 key + 当月充值达阈值 → active", async () => {
    expect(await isLevelActive(row(), DEFAULT_LEVELS)).toBe(true);
  });

  it("无行 / level=0 → 失效", async () => {
    expect(await isLevelActive(null, DEFAULT_LEVELS)).toBe(false);
    expect(await isLevelActive(row({ level: 0 }), DEFAULT_LEVELS)).toBe(false);
  });

  it("上月 key（period_key 过期）→ 标识失效（月切换丢标识）", async () => {
    expect(await isLevelActive(row({ period_key: "2026-10" }), DEFAULT_LEVELS)).toBe(false);
  });

  it("当月但充值额未达该级阈值（未续费）→ 失效（严格版）", async () => {
    // period_recharge 只有 500 < 1000，且 achieved_at 在更早周期（续费月场景）
    expect(await isLevelActive(row({ period_recharge: 500 }), DEFAULT_LEVELS)).toBe(false);
    // 恰好达阈值 → 有效
    expect(await isLevelActive(row({ period_recharge: 1000 }), DEFAULT_LEVELS)).toBe(true);
  });

  it("本月首达/升级（achieved_at 落在当前周期）→ 立即激活，无需续费判定", async () => {
    const now = Date.now();
    expect(await isLevelActive(row({ achieved_at: now, period_recharge: 0 }), DEFAULT_LEVELS)).toBe(true);
  });

  it("非当月但重新达标（累计够）不自动激活（需充值事件 roll 周期）", async () => {
    expect(await isLevelActive(row({ period_key: "2026-10", period_recharge: 5000 }), DEFAULT_LEVELS)).toBe(false);
  });
});

describe("consumeFreeMic（免费连麦扣减）", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("当月有效且剩余>0 → 扣 1 返回 true", async () => {
    db.q1.mockResolvedValueOnce(row());
    const ok = await consumeFreeMic("u_1");
    expect(ok).toBe(true);
    const sql = String(db.exec.mock.calls[0][0]);
    expect(sql).toContain("free_mic_left = free_mic_left - 1");
    expect(sql).toContain("free_mic_left > 0");
  });

  it("标识失效（上月）→ 不扣返回 false", async () => {
    db.q1.mockResolvedValueOnce(row({ period_key: "2026-10" }));
    const ok = await consumeFreeMic("u_1");
    expect(ok).toBe(false);
    expect(db.exec).not.toHaveBeenCalled();
  });

  it("剩余 0 → SQL 条件不命中，返回 false（原子扣减由 WHERE free_mic_left > 0 兜底）", async () => {
    db.q1.mockResolvedValueOnce(row({ free_mic_left: 0 }));
    db.exec.mockResolvedValueOnce({ affectedRows: 0 });
    const ok = await consumeFreeMic("u_1");
    expect(ok).toBe(false);
    expect(db.exec).toHaveBeenCalledTimes(1);
  });

  it("DB 更新 0 行（并发已扣完）→ false", async () => {
    db.q1.mockResolvedValueOnce(row());
    db.exec.mockResolvedValueOnce({ affectedRows: 0 });
    const ok = await consumeFreeMic("u_1");
    expect(ok).toBe(false);
  });
});

describe("onRecharge（充值入账：升级补差 / 月切换重置）", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("首次达标：建当前周期行，free_mic_total=5, left=5, period_recharge=充值额", async () => {
    db.q1.mockResolvedValueOnce({ total_recharged: 1000 }); // wallets
    db.q1.mockResolvedValueOnce(null); // 无旧行
    const r = await onRecharge("u_1", 1000);
    expect(r).toMatchObject({
      level: 1,
      period_key: cur,
      period_recharge: 1000,
      free_mic_total: 5,
      free_mic_left: 5,
    });
    const sql = String(db.exec.mock.calls[0][0]);
    expect(sql).toContain("ON DUPLICATE KEY UPDATE");
  });

  it("当月内升级（VIP1→VIP2）：补差 free_mic_left = 旧left + (15 - 5)", async () => {
    db.q1.mockResolvedValueOnce({ total_recharged: 10000 }); // wallets
    db.q1.mockResolvedValueOnce(row({ free_mic_left: 3, free_mic_total: 5 })); // 旧行 VIP1 已用 2 次
    const r = await onRecharge("u_1", 9000);
    expect(r).toMatchObject({ level: 2, free_mic_total: 15, free_mic_left: 3 + 10 });
  });

  it("月切换（上月行）：重置免费次数为新等级总额，period_recharge=这笔充值", async () => {
    db.q1.mockResolvedValueOnce({ total_recharged: 1000 });
    db.q1.mockResolvedValueOnce(row({ period_key: "2026-10", free_mic_left: 0, free_mic_total: 5 }));
    const r = await onRecharge("u_1", 1000);
    expect(r).toMatchObject({ level: 1, period_key: cur, period_recharge: 1000, free_mic_left: 5, free_mic_total: 5 });
  });

  it("未达 VIP1：不建行，返回旧行（不删）", async () => {
    db.q1.mockResolvedValueOnce({ total_recharged: 500 });
    db.q1.mockResolvedValueOnce(null);
    const r = await onRecharge("u_1", 500);
    expect(r).toBeNull();
    expect(db.exec).not.toHaveBeenCalled();
  });
});
