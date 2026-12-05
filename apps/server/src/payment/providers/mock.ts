import { createHmac, randomUUID, timingSafeEqual } from "crypto";
import type { PaymentOrderStatus, PaymentProvider, PayResult, VerifiedPayment } from "@starlive/shared";
import { BizException } from "../../common/errors";
import { getAppBaseUrl } from "../../common/runtime-config";
import { config } from "../../config/config";
import { asCallback } from "../common";

/**
 * mock 支付网关（C4 修复）：
 * - 注册/启用由 config 层决定：生产环境默认不注册，显式 PAYMENT_MOCK_ENABLED=true 才开启（仅限压测 / 联调）。
 * - queryOrder 不再恒返回 paid：沙箱语义改为「回调驱动入账 + 查单回放已验签回调的订单状态」，
 *   查单对未知订单一律返回 pending，杜绝「查单即免费入账」。
 * - verifyCallback 校验内部 HMAC 签名（orderId+amount+secret，密钥来自 JWT_SECRET 派生），
 *   伪造回调（不知道密钥）一律拒绝。
 */
export class MockProvider implements PaymentProvider {
  readonly name = "mock";

  /** 已验签回调过的订单：orderId → amount（queryOrder 回放依据，进程内存级即可——沙箱联调用） */
  private static readonly verifiedOrders = new Map<string, number>();

  private hmac(orderId: string, amount: string): string {
    // 密钥从 jwtSecret 派生（不引入新 env；沙箱与主站同密钥域）
    return createHmac("sha256", `mock-pay:${config.jwtSecret}`)
      .update(`${orderId}|${amount}`)
      .digest("hex");
  }

  /** 生成沙箱回调签名（仅供联调脚本/测试使用；生产环境 mock provider 不会被注册） */
  signCallback(orderId: string, amount: number): string {
    return this.hmac(orderId, String(amount));
  }

  async createOrder(order: {
    orderId: string;
    amount: number;
    coins: number;
    subject: string;
  }): Promise<PayResult> {
    // 沙箱：跳回充值页，用户（或联调脚本）携带正确签名的回调才入账
    return {
      type: "url",
      payload: `${await getAppBaseUrl()}/recharge?order=${order.orderId}`,
    };
  }

  async verifyCallback(payload: unknown): Promise<VerifiedPayment> {
    const { body } = asCallback(payload);
    const orderId = String(body?.orderId ?? "");
    const amount = Number(body?.amount ?? 0);
    const sign = String(body?.sign ?? "");
    if (!orderId || !Number.isFinite(amount) || amount <= 0) {
      throw new BizException(5001, "mock 回调参数缺失");
    }
    const expected = this.hmac(orderId, String(amount));
    const a = Buffer.from(expected, "utf8");
    const b = Buffer.from(sign, "utf8");
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      throw new BizException(5001, "mock 回调签名校验失败");
    }
    // 标记已验签（queryOrder 回放用）
    MockProvider.verifiedOrders.set(orderId, amount);
    return {
      orderId,
      amount,
      providerTradeNo: `mock_${randomUUID()}`,
    };
  }

  /** 查单：只有验签回调过的订单才返回 paid，其余一律 pending（原实现恒 paid = 免费充值） */
  async queryOrder(orderId: string): Promise<PaymentOrderStatus> {
    return MockProvider.verifiedOrders.has(orderId) ? "paid" : "pending";
  }

  async refund(orderId: string): Promise<void> {
    MockProvider.verifiedOrders.delete(orderId);
  }
}
