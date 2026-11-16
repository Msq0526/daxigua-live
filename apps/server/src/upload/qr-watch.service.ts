import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from "@nestjs/common";
import { config } from "../config/config";
import { QrService, type QrChannel } from "./qr.service";

/** 健康监测间隔：60s（个人码风控切换属低频事件，足够） */
const WATCH_INTERVAL_MS = 60_000;

/**
 * 收款码健康监测定时任务：
 * 检查两个频道的 active 图文件 + /qr/current 可达性 + system_config 一致性，
 * 异常时自动切换到最近一张健康的历史图并写审计日志。
 *
 * 能力边界（如实告知）：个人收款码是否被风控/限额无法从服务端探测，
 * 微信/支付宝不提供查询接口，真正「能否收到钱」只有真实支付能确认。
 * 本任务做的是配置/文件层健康检查；建议管理员上传多张备图轮换，
 * 发现收款异常时在后台一键切换。
 */
@Injectable()
export class QrWatchService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(QrWatchService.name);
  private timer?: NodeJS.Timeout;

  constructor(private readonly qr: QrService) {}

  onModuleInit(): void {
    // 启动稍等片刻（等端口监听）再开始第一轮检查
    this.timer = setInterval(() => void this.watch(), WATCH_INTERVAL_MS);
    this.timer.unref?.();
    setTimeout(() => void this.watch(), 15_000).unref?.();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  async watch(): Promise<void> {
    const baseUrl = `http://127.0.0.1:${config.port}`;
    for (const channel of ["alipay", "wechat"] as QrChannel[]) {
      try {
        const r = await this.qr.healthCheck(channel, baseUrl);
        if (!r.healthy) {
          this.logger.warn(`[qr-watch] ${channel}: ${r.action}${r.detail ? ` (${r.detail})` : ""}`);
        }
      } catch (e) {
        // 不让定时任务抛错影响主进程
        this.logger.error(`[qr-watch] ${channel} 检查失败：${(e as Error).message}`);
      }
    }
  }
}
