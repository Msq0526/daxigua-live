import fs from "fs";
import { fileURLToPath } from "url";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * 邀请码存储单测（mock ./mysql，不连真实数据库）：
 *   - 邀请码规范化与格式（统一大写）
 *   - 增改查用到的 SQL 和参数
 *   - 「邀请统计」的查询范围（按码 / 全部）和统计口径
 *   - 流水类型对账：数据库枚举必须包含代码能写的全部类型
 *     （出过一次「代码写 room_fee、枚举里只有 room_pay」，付费房扣费一直失败却没人发现）
 */
const db = vi.hoisted(() => ({
  q: vi.fn(async (_sql: string, _params: unknown[] = []) => [] as unknown[]),
  q1: vi.fn(async (_sql: string, _params: unknown[] = []) => null as unknown),
  exec: vi.fn(async (_sql: string, _params: unknown[] = []) => ({ affectedRows: 1 })),
}));

vi.mock("./mysql", () => db);

import {
  createInviteCode,
  getInviteCode,
  INCOME_TYPES,
  inviteCodeStats,
  INVITE_CODE_RE,
  listInviteUsers,
  normalizeInviteCode,
  REFUND_TYPES,
  SPEND_TYPES,
  toInviteUserStats,
  updateInviteCode,
} from "./invite-store";

describe("邀请码规范化与格式", () => {
  it("去首尾空格、转大写；不是字符串返回空", () => {
    expect(normalizeInviteCode("  promo2026 ")).toBe("PROMO2026");
    expect(normalizeInviteCode("a-b_c")).toBe("A-B_C");
    expect(normalizeInviteCode(123)).toBe("");
    expect(normalizeInviteCode(undefined)).toBe("");
    expect(normalizeInviteCode(null)).toBe("");
  });

  it("格式：2–32 位，字母 / 数字 / 下划线 / 连字符", () => {
    for (const ok of ["AB", "A1", "PROMO_2026", "A".repeat(32), "a-b-c", "x9"]) {
      expect(INVITE_CODE_RE.test(normalizeInviteCode(ok)), ok).toBe(true);
    }
    for (const bad of ["A", "A".repeat(33), "有中文", "A B", "A.B", "A/B", "A+B", "", "ＡＢ"]) {
      expect(INVITE_CODE_RE.test(bad), bad).toBe(false);
    }
  });
});

describe("邀请码增改查", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("getInviteCode：按主键查；空串不查库", async () => {
    db.q1.mockResolvedValueOnce({
      code: "PROMO2026",
      remark: "备注",
      created_by: "u_admin",
      disabled: "1",
      created_at: "1700000000000",
      updated_at: "1700000000001",
    });
    const rec = await getInviteCode("PROMO2026");
    expect(db.q1).toHaveBeenCalledTimes(1);
    expect(String(db.q1.mock.calls[0][0])).toContain("FROM invite_codes WHERE code = ?");
    expect(rec).toEqual({
      code: "PROMO2026",
      remark: "备注",
      createdBy: "u_admin",
      disabled: true,
      createdAt: 1700000000000,
      updatedAt: 1700000000001,
      shortUrl: null,
      shortUrlId: null,
    });

    db.q1.mockClear();
    expect(await getInviteCode("")).toBeNull();
    expect(db.q1).not.toHaveBeenCalled();
  });

  it("createInviteCode：默认没停用，参数顺序 code / remark / createdBy / 时间", async () => {
    const rec = await createInviteCode({ code: "NEWCODE", remark: "说明", createdBy: "u_admin" });
    const [sql, params] = db.exec.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain("INSERT INTO invite_codes");
    // 普通账号：SQL 里带一账号一码的兜底
    expect(sql).toContain("WHERE NOT EXISTS (SELECT 1 FROM invite_codes WHERE created_by = ?)");
    expect(params.slice(0, 3)).toEqual(["NEWCODE", "说明", "u_admin"]);
    expect(rec).toMatchObject({ code: "NEWCODE", remark: "说明", createdBy: "u_admin", disabled: false });
  });

  it("createInviteCode：超管豁免（unlimited）时不加一账号一码条件，直接插入", async () => {
    await createInviteCode({ code: "SECOND", remark: "", createdBy: "u_super", unlimited: true });
    const [sql, params] = db.exec.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain("INSERT INTO invite_codes");
    expect(sql).not.toContain("WHERE NOT EXISTS");
    expect(params).toEqual(["SECOND", "", "u_super", expect.any(Number), expect.any(Number)]);
  });

  it("updateInviteCode：只改传进来的那一项；什么都没传不执行", async () => {
    await updateInviteCode("PROMO2026", { remark: "新备注" });
    let [sql, params] = db.exec.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain("remark = ?");
    expect(sql).not.toContain("disabled = ?");
    expect(params[0]).toBe("新备注");
    expect(params[params.length - 1]).toBe("PROMO2026");

    await updateInviteCode("PROMO2026", { disabled: true });
    [sql, params] = db.exec.mock.calls[1] as [string, unknown[]];
    expect(sql).toContain("disabled = ?");
    expect(sql).not.toContain("remark = ?");
    expect(params[0]).toBe(1);

    await updateInviteCode("PROMO2026", { disabled: false });
    expect((db.exec.mock.calls[2] as [string, unknown[]])[1][0]).toBe(0);

    db.exec.mockClear();
    expect(await updateInviteCode("PROMO2026", {})).toBe(false);
    expect(db.exec).not.toHaveBeenCalled();
  });
});

describe("邀请统计的查询", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("按邀请码：流水只汇总这个码的账号，参数是同一个码（先汇总范围、后过滤）", async () => {
    await listInviteUsers("PROMO2026");
    const [sql, params] = db.q.mock.calls[0] as [string, unknown[]];
    expect(params).toEqual(["PROMO2026", "PROMO2026"]);
    expect(sql).toContain("WHERE user_id IN (SELECT id FROM users WHERE invite_code = ?)");
    expect(sql).toMatch(/\bWHERE u\.invite_code = \?\s+ORDER BY u\.created_at DESC/);
    expect(sql).toContain("FROM payment_orders WHERE status = 'paid'");
  });

  it("不传码 = 全部账号：不过滤，统计范围也不限定", async () => {
    await listInviteUsers();
    const [sql, params] = db.q.mock.calls[0] as [string, unknown[]];
    expect(params).toEqual([]);
    expect(sql).not.toContain("WHERE u.invite_code");
    expect(sql).toContain("WHERE user_id IN (SELECT id FROM users WHERE 1 = 1)");
  });

  it("统计口径：消费只算花出去的负数流水，收入只算进来的正数流水（付费房的房主所得也算收入）", async () => {
    await inviteCodeStats();
    const sql = String(db.q.mock.calls[0][0]);
    for (const t of SPEND_TYPES) expect(sql, t).toContain(`type = '${t}' AND amount < 0 THEN -amount`);
    expect(sql).toContain(`type IN (${REFUND_TYPES.map((t) => `'${t}'`).join(", ")}) AND amount > 0 THEN amount`);
    expect(sql).toContain(
      `(type IN (${INCOME_TYPES.map((t) => `'${t}'`).join(", ")}) OR type = 'room_fee') AND amount > 0 THEN amount`,
    );
    expect(sql).toContain("COALESCE(SUM(w.coins), 0) AS balance");
    expect(sql).toContain("WHERE u.invite_code IS NOT NULL");
    expect(sql).toContain("GROUP BY u.invite_code");
  });

  it("toInviteUserStats：数据库的字符串数字转数字，没有流水的是 0", () => {
    const s = toInviteUserStats({
      id: "u_1",
      username: "alice",
      name: null,
      email: null,
      invite_code: "PROMO2026",
      banned: "0",
      created_at: "1700000000000",
      coins: "120",
      order_cnt: "2",
      paid_fen: "1980",
      paid_coins: "1980",
      spend: "88",
      refund: "3",
      income: "10",
      withdrawal: "5",
      admin_adjust: "-2",
      gift: "80",
      redpacket: "0",
      mic: "0",
      pv: "5",
      vip: "3",
      room: "0",
      lottery: "0",
      last_spend_at: "1700000123456",
    });
    expect(s).toMatchObject({
      name: "alice",
      email: "",
      inviteCode: "PROMO2026",
      banned: false,
      coins: 120,
      orderCount: 2,
      paidFen: 1980,
      spend: 88,
      refund: 3,
      income: 10,
      withdrawal: 5,
      adminAdjust: -2,
      spendByType: { gift_send: 80, pv_pay: 5, vip_pay: 3 },
      lastSpendAt: 1700000123456,
    });

    const empty = toInviteUserStats({
      id: "u_2",
      username: "bob",
      name: "Bob",
      email: "b@x.io",
      invite_code: null,
      banned: 1,
      created_at: 1,
      coins: null,
      order_cnt: null,
      paid_fen: null,
      paid_coins: null,
      spend: null,
      refund: null,
      income: null,
      withdrawal: null,
      admin_adjust: null,
      gift: null,
      redpacket: null,
      mic: null,
      pv: null,
      vip: null,
      room: null,
      lottery: null,
      last_spend_at: null,
    });
    expect(empty).toMatchObject({
      inviteCode: null,
      banned: true,
      coins: 0,
      orderCount: 0,
      spend: 0,
      refund: 0,
      income: 0,
      lastSpendAt: null,
    });
    expect(Object.values(empty.spendByType).every((v) => v === 0)).toBe(true);
  });
});

describe("流水类型对账", () => {
  /** 最后一个重定义 wallet_transactions.type 枚举的迁移里的全部枚举值 */
  function latestTypeEnum(): { file: string; values: string[] } {
    const dir = fileURLToPath(new URL("../../db/migrations/", import.meta.url));
    const files = fs
      .readdirSync(dir)
      .filter((f) => f.endsWith(".sql"))
      .sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
    let found = { file: "", values: [] as string[] };
    for (const f of files) {
      const m = fs.readFileSync(`${dir}/${f}`, "utf8").match(/MODIFY COLUMN type\s+ENUM\(([^)]*)\)/i);
      if (m) found = { file: f, values: m[1].split(",").map((s) => s.trim().replace(/^'|'$/g, "")) };
    }
    return found;
  }

  it("数据库枚举包含代码能写的全部流水类型", () => {
    const shared = fs.readFileSync(fileURLToPath(new URL("../../../../packages/shared/src/types.ts", import.meta.url)), "utf8");
    const block = shared.match(/export type TransactionType =([\s\S]*?);/)?.[1] ?? "";
    const writable = [...block.matchAll(/"([a-z_]+)"/g)].map((m) => m[1]);
    expect(writable.length).toBeGreaterThan(10);

    const dbEnum = latestTypeEnum();
    expect(dbEnum.file).not.toBe("");
    expect(dbEnum.values).toContain("room_fee");
    // 统计口径里列的类型必须都是真实存在的流水类型
    expect(writable).toEqual(expect.arrayContaining([...SPEND_TYPES, ...REFUND_TYPES, ...INCOME_TYPES]));
    const missing = writable.filter((t) => !dbEnum.values.includes(t));
    expect(missing, `${dbEnum.file} 的枚举里缺：${missing.join(", ")}`).toEqual([]);
  });
});
