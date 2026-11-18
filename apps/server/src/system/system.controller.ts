import { Controller, Get } from "@nestjs/common";
import { DEFAULT_CATEGORIES } from "../common/config-store";
import { SystemService } from "./system.service";

/** categories 允许存字符串或 JSON 数组，解析失败回退预定义分区 */
function parseCategories(raw: unknown): string[] {
  let v = raw;
  if (typeof v === "string") {
    try {
      v = JSON.parse(v);
    } catch {
      v = null;
    }
  }
  if (Array.isArray(v)) {
    const arr = v.filter((x): x is string => typeof x === "string" && x.length > 0);
    if (arr.length > 0) return arr;
  }
  return [...DEFAULT_CATEGORIES];
}

@Controller("system")
export class SystemController {
  constructor(private readonly system: SystemService) {}

  @Get("features")
  getFeatures() {
    return this.system.getFeatures();
  }

  @Get("announcement")
  getAnnouncement() {
    return this.system.getAnnouncement();
  }

  /** 公开配置：前端展示用（货币名称/图标/汇率/收款码/提示语），不含任何密钥 */
  @Get("config")
  async getPublicConfig() {
    const cfg = await this.system.getConfig();
    return {
      currencyName: cfg.currency_name ?? "星币",
      currencySymbol: cfg.currency_symbol ?? "SC",
      currencyIcon: cfg.currency_icon ?? "",
      currencyAppVisible: cfg.currency_app_visible === "true",
      coinRatio: Number(cfg.gift_coin_ratio ?? 100) || 100,
      minWithdrawal: Number(cfg.min_withdrawal ?? 10),
      withdrawalFee: Number(cfg.withdrawal_fee ?? 20),
      manualQrAlipay: cfg.manual_qr_alipay ?? "",
      manualQrWechat: cfg.manual_qr_wechat ?? "",
      manualPayTip: cfg.manual_pay_tip ?? "",
      vipEnabled: (cfg.vip_enabled ?? "true") !== "false",
      vipPriceCoins: Number(cfg.vip_price_coins ?? 500) || 500,
      vipDurationHours: Number(cfg.vip_duration_hours ?? 24) || 24,
      freeTrialSeconds:
        cfg.free_trial_seconds === undefined ? 180 : Number(cfg.free_trial_seconds) || 0,
      paidRoomEnabled: (cfg.paid_room_enabled ?? "true") !== "false",
      customerServiceQq: cfg.customer_service_qq ?? "",
      customerServiceHours: cfg.customer_service_hours ?? "9:00-24:00",
      categories: parseCategories(cfg.categories),
    };
  }
}
