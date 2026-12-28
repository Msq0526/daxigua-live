import {
  All,
  Body,
  Controller,
  Get,
  Param,
  Post,
  Query,
  Req,
  Res,
  UploadedFile,
  UseGuards,
  UseInterceptors,
  type RawBodyRequest,
} from "@nestjs/common";
import { FileInterceptor } from "@nestjs/platform-express";
import type { Request, Response } from "express";
import { AuthGuard, type AuthedRequest } from "../common/guards";
import { assertRateLimit } from "../common/rate-limit";
import { ERR_CALLBACK_IGNORED } from "../payment/payment.service";
import { WalletService } from "./wallet.service";

/** 这些网关要求纯文本 success 应答，否则会持续重试通知 */
const TEXT_CALLBACK_PROVIDERS = new Set(["epay", "alipay", "localpay"]);

@Controller()
export class WalletController {
  constructor(private readonly wallet: WalletService) {}

  @Get("balance")
  @UseGuards(AuthGuard)
  balance(@Req() req: AuthedRequest) {
    return this.wallet.balance(req.user!.sub);
  }

  @Get("balance/transactions")
  @UseGuards(AuthGuard)
  transactions(@Req() req: AuthedRequest, @Query("limit") limit?: string) {
    return this.wallet.transactions(req.user!.sub, Number(limit ?? 50));
  }

  @Get("withdrawal/distribute")
  @UseGuards(AuthGuard)
  getDistribute(@Req() req: AuthedRequest) {
    return this.wallet.getDistribute(req.user!.sub);
  }

  @Post("withdrawal/distribute")
  @UseGuards(AuthGuard)
  setDistribute(
    @Req() req: AuthedRequest,
    @Body() body: { payeeId: string; payeeName: string },
  ) {
    return this.wallet.setDistribute(req.user!.sub, body);
  }

  @Post("withdrawal/request")
  @UseGuards(AuthGuard)
  requestWithdrawal(@Req() req: AuthedRequest, @Body() body: { amount: number }) {
    return this.wallet.requestWithdrawal(req.user!.sub, body.amount);
  }

  @Post("payment/create-order")
  @UseGuards(AuthGuard)
  async createOrder(
    @Req() req: AuthedRequest,
    @Body() body: { coins: number; provider: string },
  ) {
    await assertRateLimit(`create-order:${req.user!.sub}`, 10, 60, "下单太频繁，请稍后再试");
    // 币数在这里转成数字再传下去：请求体里给字符串 "100" 也按 100 处理，其余非法值由服务层拒绝
    return this.wallet.createOrder(req.user!.sub, Number(body?.coins), String(body?.provider ?? ""));
  }

  /** 我的充值订单（含收款码备注码与审核状态）；?provider= 只看某个通道的 */
  @Get("payment/orders")
  @UseGuards(AuthGuard)
  myOrders(@Req() req: AuthedRequest, @Query("limit") limit?: string, @Query("provider") provider?: string) {
    return this.wallet.myOrders(req.user!.sub, Number(limit ?? 20), provider);
  }

  /** 用户声明已转账（收款码渠道）→ 订单进入待人工核对 */
  @Post("payment/claim")
  @UseGuards(AuthGuard)
  async claim(
    @Req() req: AuthedRequest,
    @Body() body: { orderId: string; payerNote?: string; screenshotUrl?: string },
  ) {
    await assertRateLimit(`claim-order:${req.user!.sub}`, 10, 60, "提交太频繁，请稍后再试");
    return this.wallet.claimOrder(req.user!.sub, body.orderId, {
      payerNote: body.payerNote,
      screenshotUrl: body.screenshotUrl,
    });
  }

  /** 用户上传付款截图（收款码订单）：multipart field=file → { url }，提交核对时随 screenshotUrl 带上 */
  @Post("payment/claim-shot")
  @UseGuards(AuthGuard)
  @UseInterceptors(FileInterceptor("file", { limits: { fileSize: 5 * 1024 * 1024 } }))
  async claimShot(
    @Req() req: AuthedRequest,
    @UploadedFile() file: { mimetype?: string; size?: number; buffer?: Buffer } | undefined,
  ) {
    await assertRateLimit(`claim-shot:${req.user!.sub}`, 20, 60, "上传太频繁，请稍后再试");
    return this.wallet.saveClaimScreenshot(file);
  }

  @Post("payment/order-sync")
  @UseGuards(AuthGuard)
  syncOrder(@Req() req: AuthedRequest, @Body() body: { orderId: string }) {
    return this.wallet.syncOrder(req.user!.sub, body.orderId);
  }

  @All("payment/callback/:provider")
  async paymentCallback(
    @Param("provider") provider: string,
    @Body() body: Record<string, unknown>,
    @Query() query: Record<string, string>,
    @Req() req: RawBodyRequest<Request>,
    @Res() res: Response,
  ) {
    try {
      // 易支付等网关异步通知使用 GET 查询参数，需合并 query 与 body；
      // rawBody/headers 供 Stripe 等签名校验类网关使用
      const result = await this.wallet.paymentCallback(provider, {
        body: { ...query, ...body },
        rawBody: req.rawBody?.toString("utf8") ?? "",
        headers: req.headers,
      });
      // 易支付/支付宝/本地支付接口要求纯文本 success 应答，否则会持续重试通知
      if (TEXT_CALLBACK_PROVIDERS.has(provider)) return res.send("success");
      return res.json({ code: 0, message: "ok", data: result });
    } catch (e) {
      // 网关发来的无关事件（如 Stripe 非支付事件、支付宝 TRADE_CLOSED）：
      // 按各网关约定应答“已收到”，避免无限重试
      if ((e as { code?: number })?.code === ERR_CALLBACK_IGNORED) {
        if (TEXT_CALLBACK_PROVIDERS.has(provider)) return res.send("success");
        return res.json({ received: true });
      }
      // 本地支付接口（pay-local-api）的转发器只认 HTTP 2xx：
      // 业务异常默认也是 HTTP 200，必须显式改成非 2xx，否则上游会误以为已经入账而不再重试
      if (provider === "localpay") {
        // eslint-disable-next-line no-console
        console.error("[payment/localpay] callback failed:", (e as Error)?.message ?? e);
        return res.status(400).send("fail");
      }
      throw e;
    }
  }
}
