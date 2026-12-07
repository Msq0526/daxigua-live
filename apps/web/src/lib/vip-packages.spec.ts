import { describe, expect, it } from "vitest";
import { validVipPackages, vipBadgeText, vipPackageLabel, vipPriceHint } from "./vip-packages";

/**
 * 会员价格的展示口径：以「后台配置的档位」为准，没有档位才退回旧的单档写法。
 * 之前付费墙、后台概览各写各的，后台改了价格页面还显示 500 币 / 24 小时。
 */
describe("vipPackageLabel", () => {
  it("永久会员 / 1 天 / N 天", () => {
    expect(vipPackageLabel({ days: 0, coins: 500 })).toBe("永久会员");
    expect(vipPackageLabel({ days: 30, coins: 100, permanent: true })).toBe("永久会员");
    expect(vipPackageLabel({ days: 1, coins: 50 })).toBe("1 天");
    expect(vipPackageLabel({ days: 30, coins: 500 })).toBe("30 天");
    expect(vipPackageLabel(undefined)).toBe("永久会员");
  });
});

describe("validVipPackages", () => {
  it("丢掉价格不对的档位；没有档位信息返回空数组", () => {
    expect(validVipPackages(undefined)).toEqual([]);
    expect(validVipPackages(null)).toEqual([]);
    expect(validVipPackages("x" as never)).toEqual([]);
    expect(
      validVipPackages([
        { days: 1, coins: 50 },
        { days: 7, coins: 0 },
        { days: 30, coins: Number.NaN },
        { days: 0, coins: 3000, permanent: true },
      ]),
    ).toEqual([
      { days: 1, coins: 50 },
      { days: 0, coins: 3000, permanent: true },
    ]);
  });
});

describe("vipPriceHint", () => {
  it("有档位：不超过 3 档逐个列出", () => {
    expect(
      vipPriceHint([
        { days: 30, coins: 100 },
        { days: 0, coins: 500, permanent: true },
      ]),
    ).toBe("30 天 100 币 · 永久会员 500 币");
  });

  it("档位多了：只说共几档、最低多少", () => {
    const many = [1, 7, 30, 365].map((days) => ({ days, coins: days * 10 }));
    expect(vipPriceHint(many)).toBe("共 4 档，最低 10 币起");
  });

  it("没有档位：退回旧的单档写法（后台改了价格就显示新的）；两样都没有返回空串", () => {
    expect(vipPriceHint([], { coins: 800, hours: 48 })).toBe("800 币 / 48 小时");
    expect(vipPriceHint(undefined, { coins: 800 })).toBe("800 币 / 24 小时");
    expect(vipPriceHint([{ days: 1, coins: 0 }], { coins: 800 })).toBe("800 币 / 24 小时");
    expect(vipPriceHint(undefined)).toBe("");
  });
});

describe("vipBadgeText（后台概览顶上的徽标）", () => {
  it("开 / 关、有档位 / 没档位", () => {
    const three = [1, 7, 30].map((days) => ({ days, coins: days * 20 }));
    expect(vipBadgeText({ vipEnabled: true, vipPackages: three, currencySymbol: "币" })).toBe("会员 · 开 · 3 档 · 最低 20币");
    expect(vipBadgeText({ vipEnabled: false, vipPackages: three })).toBe("会员 · 关 · 3 档");
    expect(vipBadgeText({ vipEnabled: true })).toBe("会员 · 开");
    expect(vipBadgeText({ vipEnabled: false })).toBe("会员 · 关");
  });

  it("只有一档时把这一档直接写出来", () => {
    expect(
      vipBadgeText({
        vipEnabled: true,
        vipPackages: [{ days: 0, coins: 3000, permanent: true }],
        currencySymbol: "币",
      }),
    ).toBe("会员 · 开 · 永久会员 3000币");
  });

  it("没配档位：用旧的单档价格，不能再写死 500 币 / 24 小时", () => {
    expect(
      vipBadgeText({ vipEnabled: true, vipPriceCoins: 800, vipDurationHours: 72, currencySymbol: "SC" }),
    ).toBe("会员 · 开 · 800SC / 72 小时");
  });
});
