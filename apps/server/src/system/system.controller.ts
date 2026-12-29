import { Controller, Get, UseGuards } from "@nestjs/common";
import { createHash } from "crypto";
import { readFileSync, existsSync, statSync } from "fs";
import path from "path";
import { parseBackupDomains } from "../common/config-store";
import { rechargePolicy } from "../common/recharge-policy";
import { AuthGuard } from "../common/guards";
import { WEB_DOWNLOADS_DIR } from "../common/web-dist";
import { config } from "../config/config";
import { findLatestApk, type AppLatestInfo } from "./app-latest";
import { SystemService } from "./system.service";
import { parsePackages } from "../vip/vip.service";

/** 前端构建版本：取 web dist 的 index.html 内容哈希（每次构建必变，无需额外注入） */
function computeWebVersion(): string {
  const p = path.resolve(__dirname, "../../../web/dist/index.html");
  try {
    if (existsSync(p)) {
      return createHash("sha256").update(readFileSync(p)).digest("hex").slice(0, 16);
    }
  } catch {
    /* fallthrough */
  }
  return statSync(__dirname).mtimeMs.toString(36); // 兜底：server 构建时间
}

const WEB_VERSION = computeWebVersion();

@Controller("system")
export class SystemController {
  constructor(private readonly system: SystemService) {}

  /** 前端构建版本（公开）：旧页面每 60s 轮询，值变化即提示用户刷新（防旧页面按钮失效） */
  @Get("version")
  getVersion() {
    return { version: WEB_VERSION };
  }

  @Get("features")
  getFeatures() {
    return this.system.getFeatures();
  }

  /** 短链跳转（跳跳猫）后台入口：登录后给大西瓜后台菜单用；没配置时 url 为空串 */
  @Get("jump-admin")
  @UseGuards(AuthGuard)
  getJumpAdmin() {
    return { url: config.jumpAdminUrl };
  }

  /**
   * 最新 App 安装包（公开）：以 /downloads/ 目录里实际存在的 dxg_v<版本>.apk 为准，取版本最高的；
   * 一个都没有（全新部署还没出包）时四项都是 null。
   * App 启动后 /「我的 → 检查更新」拿它和自己的版本比，有新版就在 App 内下载并调起系统安装器。
   */
  @Get("app-latest")
  async getAppLatest(): Promise<AppLatestInfo> {
    return findLatestApk(WEB_DOWNLOADS_DIR);
  }

  /**
   * 备用域名（公开）：App 启动时拉一次并合并到本地地址表——主域名被墙 / 换域名时，
   * 运营只需在后台改「备用域名」，已安装的 App 会自动切换，不用重新发版。
   * 只返回 http(s) 源地址，不含任何密钥。
   */
  @Get("endpoints")
  async getEndpoints() {
    const cfg = await this.system.getConfig();
    return { domains: parseBackupDomains(cfg.backup_domains) };
  }

  @Get("announcement")
  getAnnouncement() {
    return this.system.getAnnouncement();
  }

  /** 公开配置：前端展示用（货币名称/图标/汇率/收款码/提示语），不含任何密钥 */
  @Get("config")
  async getPublicConfig() {
    const cfg = await this.system.getConfig();
    const { minRechargeCoins, vipOneDayCoins, rechargePresets } = rechargePolicy(cfg);
    return {
      currencyName: cfg.currency_name ?? "星币",
      currencySymbol: cfg.currency_symbol ?? "SC",
      currencyIcon: cfg.currency_icon ?? "",
      currencyAppVisible: cfg.currency_app_visible === "true",
      coinRatio: Number(cfg.gift_coin_ratio ?? 100) || 100,
      minWithdrawal: Number(cfg.min_withdrawal ?? 10),
      withdrawalFee: Number(cfg.withdrawal_fee ?? 20),
      // 收款码图片地址和提示、下面两个单档会员价格：新版客户端（网页、App 1.6.0 起）已经不读，留着给旧版 App（≤ 1.5.2）
      manualQrAlipay: cfg.manual_qr_alipay ?? "",
      manualQrWechat: cfg.manual_qr_wechat ?? "",
      manualPayTip: cfg.manual_pay_tip ?? "",
      vipEnabled: (cfg.vip_enabled ?? "true") !== "false",
      vipPriceCoins: Number(cfg.vip_price_coins ?? 500) || 500,
      vipDurationHours: Number(cfg.vip_duration_hours ?? 24) || 24,
      vipPackages: parsePackages(cfg.vip_packages, Number(cfg.vip_duration_hours ?? 24) || 24, Number(cfg.vip_price_coins ?? 500) || 500),
      minRechargeCoins,
      vipOneDayCoins,
      rechargePresets,
      freeTrialSeconds:
        cfg.free_trial_seconds === undefined ? 180 : Number(cfg.free_trial_seconds) || 0,
      paidRoomEnabled: (cfg.paid_room_enabled ?? "true") !== "false",
      customerServiceQq: cfg.customer_service_qq ?? "",
      customerServiceHours: cfg.customer_service_hours ?? "9:00-24:00",
      // 广场分区（categories）不再下发：广场改成了一行细分标签，网页和 App 都不读它了
    };
  }
}
