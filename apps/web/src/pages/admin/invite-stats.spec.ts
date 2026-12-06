import { describe, expect, it } from "vitest";
import {
  filterInviteUsers,
  inviteCodesCsv,
  inviteUsersCsv,
  netSpend,
  randomInviteCode,
  registerLinkOf,
  sortInviteUsers,
  SPEND_LABELS,
  summarizeInviteUsers,
  yuan,
  type InviteUserRow,
} from "./invite-stats";

/**
 * 「邀请统计」页的纯函数回归（无 IO）：
 * 消费口径（净额 = 花出去的 − 退回）、筛选、稳定排序、汇总、导出、注册链接、随机邀请码
 */
const row = (over: Partial<InviteUserRow> = {}): InviteUserRow => ({
  id: "u_1",
  username: "user",
  name: "User",
  email: "user@example.com",
  inviteCode: "PROMO2026",
  createdAt: 1000,
  banned: false,
  coins: 50,
  orderCount: 2,
  paidFen: 1980,
  paidCoins: 1980,
  spend: 100,
  refund: 0,
  income: 0,
  withdrawal: 0,
  adminAdjust: 0,
  spendByType: { gift_send: 80, vip_pay: 20 },
  lastSpendAt: 5000,
  ...over,
});

describe("口径换算", () => {
  it("消费按净额：花出去的减去没花成退回来的", () => {
    expect(netSpend({ spend: 100, refund: 0 })).toBe(100);
    expect(netSpend({ spend: 100, refund: 30 })).toBe(70);
    expect(netSpend({ spend: 0, refund: 0 })).toBe(0);
  });

  it("分转元保留两位；是整元也带 .00", () => {
    expect(yuan(1980)).toBe("19.80");
    expect(yuan(100)).toBe("1.00");
    expect(yuan(5)).toBe("0.05");
    expect(yuan(0)).toBe("0.00");
  });
});

describe("筛选", () => {
  const rows = [
    row({ id: "a", username: "alpha", name: "Alice", email: "alice@example.com", inviteCode: "PROMO2026" }),
    row({ id: "b", username: "bob", name: "Bob", email: "bob@example.com", inviteCode: null, spend: 0, spendByType: {}, lastSpendAt: null, orderCount: 0, paidFen: 0, paidCoins: 0 }),
    row({ id: "c", username: "carol", name: "Carol", email: "carol@example.com", inviteCode: "OTHER", spend: 50, refund: 50, orderCount: 0, paidFen: 0, paidCoins: 0 }),
    row({ id: "d", username: "dave", name: "Dave", email: "dave@example.com", inviteCode: null }),
  ];

  it("不筛就是全部", () => {
    expect(filterInviteUsers(rows, {}).map((r) => r.id)).toEqual(["a", "b", "c", "d"]);
  });

  it("有 / 无消费按净额算：花 50 退 50 算没消费", () => {
    expect(filterInviteUsers(rows, { spend: "spent" }).map((r) => r.id)).toEqual(["a", "d"]);
    expect(filterInviteUsers(rows, { spend: "unspent" }).map((r) => r.id)).toEqual(["b", "c"]);
  });

  it("有 / 无充值看已核账的订单笔数", () => {
    expect(filterInviteUsers(rows, { spend: "paid" }).map((r) => r.id)).toEqual(["a", "d"]);
    expect(filterInviteUsers(rows, { spend: "unpaid" }).map((r) => r.id)).toEqual(["b", "c"]);
  });

  it("关键词匹配用户名 / 昵称 / 邮箱 / 邀请码 / ID，不分大小写、忽略首尾空格", () => {
    expect(filterInviteUsers(rows, { keyword: "ALICE" }).map((r) => r.id)).toEqual(["a"]);
    expect(filterInviteUsers(rows, { keyword: "carol@example" }).map((r) => r.id)).toEqual(["c"]);
    expect(filterInviteUsers(rows, { keyword: "promo" }).map((r) => r.id)).toEqual(["a"]);
    expect(filterInviteUsers(rows, { keyword: "  dave " }).map((r) => r.id)).toEqual(["d"]);
    expect(filterInviteUsers(rows, { keyword: "zzz" })).toEqual([]);
  });

  it("关键词和消费情况可以叠加", () => {
    expect(filterInviteUsers(rows, { keyword: "carol", spend: "unspent" }).map((r) => r.id)).toEqual(["c"]);
    expect(filterInviteUsers(rows, { keyword: "carol", spend: "spent" })).toEqual([]);
  });
});

describe("排序", () => {
  const rows = [
    row({ id: "x", createdAt: 300, paidFen: 500, coins: 10 }),
    row({ id: "y", createdAt: 200, paidFen: 500, coins: 90 }),
    row({ id: "z", createdAt: 100, paidFen: 900, coins: 40 }),
  ];

  it("按任意金额列升降序；相同值按注册时间倒序、再按 ID", () => {
    expect(sortInviteUsers(rows, "paidFen", "desc").map((r) => r.id)).toEqual(["z", "x", "y"]);
    expect(sortInviteUsers(rows, "paidFen", "asc").map((r) => r.id)).toEqual(["x", "y", "z"]);
    expect(sortInviteUsers(rows, "coins", "asc").map((r) => r.id)).toEqual(["x", "z", "y"]);
    expect(sortInviteUsers(rows, "createdAt", "desc").map((r) => r.id)).toEqual(["x", "y", "z"]);
  });

  it("不改原数组", () => {
    const copy = [...rows];
    sortInviteUsers(rows, "coins", "desc");
    expect(rows).toEqual(copy);
  });
});

describe("汇总", () => {
  it("合计人数、充值人数、充值金额（分）、消费、收入、余额", () => {
    const s = summarizeInviteUsers([
      row({ id: "a", paidFen: 1000, spend: 80, refund: 0, income: 5, coins: 20 }),
      row({ id: "b", orderCount: 0, paidFen: 0, spend: 30, refund: 10, income: 0, coins: 0 }),
      row({ id: "c", orderCount: 3, paidFen: 500, spend: 0, refund: 0, income: 7, coins: 1 }),
    ]);
    expect(s).toEqual({ users: 3, payers: 2, paidFen: 1500, spend: 110, refund: 10, income: 12, coins: 21 });
    expect(netSpend(s)).toBe(100);
    expect(summarizeInviteUsers([])).toEqual({ users: 0, payers: 0, paidFen: 0, spend: 0, refund: 0, income: 0, coins: 0 });
  });
});

describe("导出", () => {
  it("账号明细：每个账号一行，金额是元、消费是净额，消费分类各占一列", () => {
    const csv = inviteUsersCsv([row({ username: "alice", inviteCode: "PROMO2026" })]);
    expect(csv.headers[0]).toBe("ID");
    expect(csv.headers).toContain("消费(币)");
    expect(csv.headers.slice(-SPEND_LABELS.length)).toEqual(SPEND_LABELS.map(([, label]) => `${label}(币)`));
    const at = (name: string) => csv.body[0][csv.headers.indexOf(name)];
    expect(at("用户名")).toBe("alice");
    expect(at("邀请码")).toBe("PROMO2026");
    expect(at("充值金额(元)")).toBe("19.80");
    expect(at("充值得到(币)")).toBe(1980);
    expect(at("消费(币)")).toBe(100);
    expect(at("送礼(币)")).toBe(80);
    expect(at("付费房(币)")).toBe(0);
    expect(csv.body[0]).toHaveLength(csv.headers.length);
  });

  it("账号明细：没填邀请码留空，没消费过时间留空", () => {
    const csv = inviteUsersCsv([row({ inviteCode: null, lastSpendAt: null })]);
    expect(csv.body[0][csv.headers.indexOf("邀请码")]).toBe("");
    expect(csv.body[0][csv.headers.indexOf("最后消费时间")]).toBe("");
  });

  it("邀请码列表：状态、各汇总列", () => {
    const csv = inviteCodesCsv([
      {
        code: "PROMO2026",
        remark: "地推",
        createdBy: "u_admin",
        disabled: true,
        createdAt: 1000,
        updatedAt: 1000,
        users: 3,
        payers: 1,
        paidFen: 990,
        paidCoins: 990,
        spend: 40,
        refund: 5,
        income: 0,
        balance: 955,
      },
    ]);
    const at = (name: string) => csv.body[0][csv.headers.indexOf(name)];
    expect(at("邀请码")).toBe("PROMO2026");
    expect(at("状态")).toBe("已停用");
    expect(at("充值金额(元)")).toBe("9.90");
    expect(at("消费(币)")).toBe(35);
    expect(csv.body[0]).toHaveLength(csv.headers.length);
  });
});

describe("注册链接与随机邀请码", () => {
  it("注册链接带上 invite 参数，取当前站点地址；末尾多余的斜杠不重复", () => {
    expect(registerLinkOf("PROMO2026", "https://live.example.com")).toBe("https://live.example.com/register?invite=PROMO2026");
    expect(registerLinkOf("A-B", "http://127.0.0.1:3000/")).toBe("http://127.0.0.1:3000/register?invite=A-B");
  });

  it("随机邀请码：8 位、只用那套字母表（没有 I / O / 0 / 1）", () => {
    for (let i = 0; i < 50; i++) {
      const c = randomInviteCode();
      expect(c).toMatch(/^[A-HJ-NP-Z2-9]{8}$/);
    }
    expect(randomInviteCode(12)).toHaveLength(12);
    // 随机源固定时的取值（边界：0 和刚小于 1）
    expect(randomInviteCode(4, () => 0)).toBe("AAAA");
    expect(randomInviteCode(4, () => 0.999999)).toBe("9999");
  });
});
