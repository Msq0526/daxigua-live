import type { PaymentProvider, PayResult, VerifiedPayment } from "@starlive/shared";
import { getBizConfig } from "../../common/config-store";
import { getPaymentOrder } from "../../common/payment-store";

/**
 * 收款码（人工核账）渠道
 *
 * 流程：
 *   1) 用户下单 → createOrder 返回收款码图片 + 唯一备注码
 *   2) 用户转账后在前端点"我已完成转账"（填备注/交易号）→ 订单进入 pending_review
 *   3) 管理员在后台核对到账 → 确认入账（走 creditOrder，幂等）
 *
 * 因此本渠道没有网关回调：verifyCallback 直接抛错，queryOrder 只读本地订单状态。
 */
export class ManualProvider implements PaymentProvider {
  readonly name = "manual";

  /** 后台至少传过一张收款码才算配置好（一张都没有时不对用户开放这个通道） */
  async isConfigured(): Promise<boolean> {
    const cfg = await getBizConfig();
    return !!(cfg.manual_qr_alipay || cfg.manual_qr_wechat);
  }

  async createOrder(order: {
    orderId: string;
    amount: number;
    coins: number;
    subject: string;
  }): Promise<PayResult> {
    const cfg = await getBizConfig();
    const row = await getPaymentOrder(order.orderId);

    const payload = {
      orderId: order.orderId,
      remarkCode: row?.remarkCode ?? "",
      amount: order.amount,
      coins: order.coins,
      subject: order.subject,
      qrAlipay: cfg.manual_qr_alipay || "",
      qrWechat: cfg.manual_qr_wechat || "",
      tip: cfg.manual_pay_tip || "",
      currencyName: cfg.currency_name || "星币",
    };

    return {
      type: "qrcode",
      payload: JSON.stringify(payload),
      providerRef: `manual:${order.orderId}`,
    };
  }

  async verifyCallback(): Promise<VerifiedPayment> {
    throw new Error("manual 渠道没有回调，请由管理员在后台确认入账");
  }

  async queryOrder(orderId: string): Promise<"pending" | "paid" | "failed" | "refunded"> {
    const row = await getPaymentOrder(orderId);
    if (!row) return "failed";
    if (row.status === "paid") return "paid";
    if (row.status === "refunded") return "refunded";
    if (row.status === "failed" || row.status === "expired") return "failed";
    return "pending";
  }

  async refund(): Promise<void> {
    throw new Error("manual 渠道请线下退款后到后台手动处理");
  }
}
