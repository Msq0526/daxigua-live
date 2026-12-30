/**
 * 充值金额策略：
 * - 上游本地易支付通道最低 10 元，自定义充值最低 10（当前 1 元 = 1 西瓜币）
 * - 快捷金额固定为 [10, 50, 100, 1000]，不再跟随 VIP 一天价格
 * 供 /system/config 和下单校验共用，避免客户端和服务端各自维护一套常量。
 */
export function rechargePolicy(_cfg: Record<string, string>): {
  minRechargeCoins: number;
  rechargePresets: number[];
} {
  return { minRechargeCoins: 10, rechargePresets: [10, 50, 100, 1000] };
}
