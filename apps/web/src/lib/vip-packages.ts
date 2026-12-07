/**
 * 会员价格的展示口径（网页几处共用：付费墙、后台概览）。
 * 价格以「后台配置的档位」为准；没有档位信息时才退回旧的单档写法（X 币 / N 小时）。
 * 之前这几处各写各的，有的还写死了旧字段，后台改了价格页面还显示 500 币 / 24 小时。
 */

export interface VipPackageView {
  days: number;
  coins: number;
  permanent?: boolean;
  label?: string;
}

/** 一个档位的时长说法：永久会员 / 1 天 / 30 天 */
export function vipPackageLabel(p: Partial<VipPackageView> | undefined): string {
  if (!p || p.permanent || !p.days || p.days <= 0) return "永久会员";
  return p.days === 1 ? "1 天" : `${p.days} 天`;
}

/** 有效的档位（去掉价格不对的）；没有就返回空数组 */
export function validVipPackages(packages: VipPackageView[] | undefined | null): VipPackageView[] {
  if (!Array.isArray(packages)) return [];
  return packages.filter((p) => p && Number.isFinite(Number(p.coins)) && Number(p.coins) > 0);
}

/**
 * 价格提示（一句话）：
 * - 有档位：不超过 3 档就逐个列出来（「30 天 100 币 · 永久 500 币」），多了就说「共 N 档，最低 X 币起」；
 * - 没有档位：退回旧的单档写法（「500 币 / 24 小时」），两样都没有返回空串。
 */
export function vipPriceHint(
  packages: VipPackageView[] | undefined | null,
  legacy?: { coins?: number; hours?: number },
): string {
  const list = validVipPackages(packages);
  if (list.length > 0) {
    if (list.length <= 3) {
      return list.map((p) => `${vipPackageLabel(p)} ${p.coins} 币`).join(" · ");
    }
    const min = Math.min(...list.map((p) => Number(p.coins)));
    return `共 ${list.length} 档，最低 ${min} 币起`;
  }
  if (legacy?.coins != null) {
    return `${legacy.coins} 币 / ${legacy.hours ?? 24} 小时`;
  }
  return "";
}

/** 后台概览顶上那个徽标的文字：会员 · 开 · 3 档 · 最低 100 币 */
export function vipBadgeText(cfg: {
  vipEnabled: boolean;
  vipPackages?: VipPackageView[];
  vipPriceCoins?: number;
  vipDurationHours?: number;
  currencySymbol?: string;
}): string {
  const on = cfg.vipEnabled;
  const list = validVipPackages(cfg.vipPackages);
  const symbol = cfg.currencySymbol || "币";
  if (!on) {
    return list.length > 0 ? `会员 · 关 · ${list.length} 档` : "会员 · 关";
  }
  if (list.length === 0) {
    return cfg.vipPriceCoins != null
      ? `会员 · 开 · ${cfg.vipPriceCoins}${symbol} / ${cfg.vipDurationHours ?? 24} 小时`
      : "会员 · 开";
  }
  const min = Math.min(...list.map((p) => Number(p.coins)));
  return list.length === 1
    ? `会员 · 开 · ${vipPackageLabel(list[0])} ${min}${symbol}`
    : `会员 · 开 · ${list.length} 档 · 最低 ${min}${symbol}`;
}
