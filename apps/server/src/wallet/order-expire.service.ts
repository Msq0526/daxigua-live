import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { expireStalePaymentOrders } from "../common/payment-store";

/** 网关订单多久没付就作废 */
const GATEWAY_TTL_MS = 30 * 60_000;
/** 收款码订单多久没完成就作废（用户转账可能慢，留久一点） */
const MANUAL_TTL_MS = 120 * 60_000;
const INTERVAL_MS = 60_000;

/**
 * 充值订单自动过期。
 * 以前订单永远不会关闭：点了下单又没付、或者通道没配好下单失败的，都会一直挂在「待转账」里，
 * 用户看到一堆早就没用的订单。这里每分钟把超时没完成的订单置为已过期。
 * 只动「待支付」的；用户已经说「我转了」的（待核对）留给管理员处理。
 */
@Injectable()
export class OrderExpireService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(OrderExpireService.name);
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  onModuleInit(): void {
    this.timer = setInterval(() => void this.tick(), INTERVAL_MS);
    // 不持有事件循环：进程可以正常退出
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async tick(): Promise<number> {
    if (this.running) return 0;
    this.running = true;
    try {
      const n = await expireStalePaymentOrders({
        gatewayTtlMs: GATEWAY_TTL_MS,
        manualTtlMs: MANUAL_TTL_MS,
      });
      if (n > 0) this.logger.log(`关闭了 ${n} 笔超时未完成的充值订单`);
      return n;
    } catch (e) {
      // 数据库暂时不可用：这一轮跳过，下一分钟再试
      this.logger.warn(`订单过期检查失败（本轮跳过）: ${e instanceof Error ? e.message : String(e)}`);
      return 0;
    } finally {
      this.running = false;
    }
  }
}
