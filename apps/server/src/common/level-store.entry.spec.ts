import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * 进场特效档位映射单测：
 * - entryEffectTier：VIP1~2=0、VIP3~5=1、VIP6~8=2、VIP9~10=3
 * - buildEntryEffect：admin 恒 VIP10/最高档；普通用户按 recharge_level_status 行取档；
 *   标识失效（period_key 过期）时徽标为空但档位仍在
 */
const db = vi.hoisted(() => ({
  q1: vi.fn(async (_sql: string, _params: unknown[] = []) => null as unknown),
  q: vi.fn(async (_sql: string, _params: unknown[] = []) => [] as unknown[]),
  exec: vi.fn(async (_sql: string, _params: unknown[] = []) => ({ affectedRows: 1 })),
}));

vi.mock("./mysql", () => db);

vi.mock("./admin", () => ({
  resolveAdmin: vi.fn(async (userId: string) =>
    userId === "u_admin" ? { isSuperAdmin: true, permissions: [] } : { isSuperAdmin: false, permissions: [] },
  ),
}));

import {
  buildEntryEffect,
  entryEffectTier,
  getActiveBadge,
  getLevelMe,
  isLevelActive,
  monthKey,
  type LevelStatusRow,
} from "./level-store";

function levelRow(level: number, over: Partial<LevelStatusRow> = {}): LevelStatusRow {
  const now = Date.now();
  return {
    user_id: "u_1",
    level,
    achieved_at: now,
    period_key: monthKey(now),
    period_recharge: 1_000_000_000,
    free_mic_left: 5,
    free_mic_total: 5,
    updated_at: now,
    ...over,
  };
}

describe("entryEffectTier（等级 → 特效档位映射）", () => {
  it("VIP1~2 → 0（普通进场）", () => {
    expect(entryEffectTier(0)).toBe(0);
    expect(entryEffectTier(1)).toBe(0);
    expect(entryEffectTier(2)).toBe(0);
  });

  it("VIP3~5 → 1（银色字幕条）", () => {
    expect(entryEffectTier(3)).toBe(1);
    expect(entryEffectTier(4)).toBe(1);
    expect(entryEffectTier(5)).toBe(1);
  });

  it("VIP6~8 → 2（金色字幕条 + 动画）", () => {
    expect(entryEffectTier(6)).toBe(2);
    expect(entryEffectTier(7)).toBe(2);
    expect(entryEffectTier(8)).toBe(2);
  });

  it("VIP9~10 → 3（全屏横幅 + 专属动画）", () => {
    expect(entryEffectTier(9)).toBe(3);
    expect(entryEffectTier(10)).toBe(3);
  });
});

describe("buildEntryEffect（join 时的进场消息等级注入）", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    db.q1.mockResolvedValue(null);
  });

  it("游客（未登录）→ level 0 / 无徽标 / tier 0", async () => {
    expect(await buildEntryEffect(undefined)).toEqual({ level: 0, levelBadge: "", effectTier: 0 });
  });

  it("普通用户 VIP3（标识有效）→ tier 1 + 🍇 徽标", async () => {
    db.q1.mockImplementation(async (sql: string) => {
      if (String(sql).includes("recharge_level_status")) return levelRow(3);
      if (String(sql).includes("wallets")) return { total_recharged: "100000" };
      return null;
    });
    const out = await buildEntryEffect("u_1");
    expect(out).toEqual({ level: 3, levelBadge: "🍇", effectTier: 1 });
  });

  it("admin（超管）恒按 VIP10 / 👑 / 最高档，不查等级表", async () => {
    const out = await buildEntryEffect("u_admin");
    expect(out).toEqual({ level: 10, levelBadge: "👑", effectTier: 3 });
    // 短路返回：不打 recharge_level_status
    const called = db.q1.mock.calls.filter(([sql]) => String(sql).includes("recharge_level_status"));
    expect(called).toHaveLength(0);
  });

  it("标识失效（上月 period_key）→ 档位按等级保留、徽标隐藏", async () => {
    const now = Date.now();
    const stale = levelRow(6, { period_key: "2000-01", achieved_at: now - 90 * 86400_000 });
    db.q1.mockImplementation(async (sql: string) => {
      if (String(sql).includes("recharge_level_status")) return stale;
      return null;
    });
    const out = await buildEntryEffect("u_1");
    expect(out.level).toBe(6);
    expect(out.effectTier).toBe(2);
    expect(out.levelBadge).toBe("");
  });
});

describe("超管短路（代码层：行过期/被清也不影响 admin 恒 VIP10）", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    db.q1.mockResolvedValue(null);
  });

  it("isLevelActive：admin 行已过期（上月 period_key）仍恒 true，且不打 recharge_level_status", async () => {
    const stale = levelRow(3, { user_id: "u_admin", period_key: "2000-01", achieved_at: 1, period_recharge: 0 });
    db.q1.mockImplementation(async (sql: string) => {
      if (String(sql).includes("recharge_level_status")) return stale;
      return null;
    });
    expect(await isLevelActive(stale, [])).toBe(true);
    const called = db.q1.mock.calls.filter(([sql]) => String(sql).includes("recharge_level_status"));
    expect(called).toHaveLength(0); // 短路发生在任何数据行读取之前
  });

  it("isLevelActive：skipAdminCheck=true 跳过判定，保持纯函数语义（过期行 → false）", async () => {
    const stale = levelRow(3, { period_key: "2000-01", achieved_at: 1, period_recharge: 0 });
    expect(await isLevelActive(stale, [], Date.now(), true)).toBe(false);
  });

  it("getLevelMe：admin 恒 level=10 / active / 👑 / 95 次免费连麦 / 无 nextLevel", async () => {
    const me = await getLevelMe("u_admin");
    expect(me.level).toBe(10);
    expect(me.active).toBe(true);
    expect(me.badge).toBe("👑");
    expect(me.freeMicLeft).toBe(95);
    expect(me.freeMicTotal).toBe(95);
    expect(me.nextLevel).toBeNull();
  });

  it("getActiveBadge：admin 恒 👑（普通用户走原判定）", async () => {
    expect(await getActiveBadge("u_admin")).toBe("👑");
    // 普通用户有效行 → 按行取徽标
    db.q1.mockImplementation(async (sql: string) => {
      if (String(sql).includes("recharge_level_status")) return levelRow(3);
      return null;
    });
    expect(await getActiveBadge("u_1")).toBe("🍇");
    // 普通用户过期行 → 空串
    db.q1.mockImplementation(async (sql: string) => {
      if (String(sql).includes("recharge_level_status"))
        return levelRow(3, { period_key: "2000-01", achieved_at: 1, period_recharge: 0 });
      return null;
    });
    expect(await getActiveBadge("u_1")).toBe("");
  });
});
