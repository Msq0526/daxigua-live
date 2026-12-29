import { parsePackages } from "../vip/vip.service";

/**
 * 充值金额策略：
 * - 最低充值额 = 后台 VIP 档位里「1 天」的价格（后台改 VIP 价格，最低充值自动跟着变）
 * - 快捷金额 = [最低充值额, 50, 100, 1000]，去重；自定义金额仍然由用户输入
 * 这是纯函数，供 /system/config 和下单校验共用，避免客户端和服务端各自维护一套常量。
 */
export function rechargePolicy(cfg: Record<string, string>): {
  minRechargeCoins: number;
  rechargePresets: number[];
} {
  const fallbackPrice = Number(cfg.vip_price_coins ?? 500) || 500;
  const fallbackHours = Number(cfg.vip_duration_hours ?? 24) || 24;
  const packages = parsePackages(cfg.vip_packages, fallbackHours, fallbackPrice);
  const oneDay = packages.find((p) => !p.permanent && p.days === 1);
  const minRechargeCoins = Math.max(1, Math.floor(oneDay?.coins ?? fallbackPrice));
  const rechargePresets = Array.from(new Set([minRechargeCoins, 50, 100, 1000]));
  return { minRechargeCoins, rechargePresets };
}
