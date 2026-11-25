import { Body, Controller, Get, Post, Req, UseGuards } from "@nestjs/common";
import { ErrorCode } from "@starlive/shared";
import { AuthGuard, type AuthedRequest } from "../common/guards";
import { BizException } from "../common/errors";
import { assertRateLimit } from "../common/rate-limit";
import { PrivateCallService } from "./private-call.service";

/** 1v1 私密视频通话（仅双方与后台可见；档位计费，后台自定义价格） */
@Controller("pv")
export class PrivateCallController {
  constructor(private readonly svc: PrivateCallService) {}

  /** 通话配置（开关 + 档位；游客可看，进房弹窗用） */
  @Get("config")
  async config() {
    return this.svc.config();
  }

  /** 房间通话视图（按身份裁剪：发起者含流地址，主播含审批队列与对方画面地址，观众仅最小元数据） */
  @Get("list")
  @UseGuards(AuthGuard)
  async list(@Req() req: AuthedRequest, @Body() _body: unknown) {
    return this.svc.roomView(this.roomIdOf(req), req.user!.sub);
  }

  /** 发起申请：选档一次性扣费 */
  @Post("apply")
  @UseGuards(AuthGuard)
  async apply(
    @Req() req: AuthedRequest,
    @Body() body: { roomId: string; packageIndex?: number; userName?: string },
  ) {
    if (!body?.roomId) throw new BizException(ErrorCode.INVALID_AMOUNT, "缺少 roomId");
    await assertRateLimit(`pv-apply:${req.user!.sub}`, 5, 60, "操作太频繁，请稍后再试");
    // 申请人的显示名取库里的值：请求体里的 userName 不采信（否则可以在主播的审批队列里冒充任何人）
    return this.svc.apply(
      body.roomId,
      req.user!.sub,
      req.user!.name ?? "用户",
      Math.max(0, Math.floor(Number(body.packageIndex ?? 0)) || 0),
    );
  }

  /** 主播同意 */
  @Post("approve")
  @UseGuards(AuthGuard)
  async approve(@Req() req: AuthedRequest, @Body() body: { callId: string }) {
    if (!body?.callId) throw new BizException(ErrorCode.INVALID_AMOUNT, "缺少 callId");
    return this.svc.approve(body.callId, req.user!.sub);
  }

  /** 主播拒绝（全额退款） */
  @Post("reject")
  @UseGuards(AuthGuard)
  async reject(@Req() req: AuthedRequest, @Body() body: { callId: string }) {
    if (!body?.callId) throw new BizException(ErrorCode.INVALID_AMOUNT, "缺少 callId");
    return this.svc.reject(body.callId, req.user!.sub);
  }

  /** 挂断/取消（双方；pending 取消全额退款） */
  @Post("end")
  @UseGuards(AuthGuard)
  async end(@Req() req: AuthedRequest, @Body() body: { callId: string }) {
    if (!body?.callId) throw new BizException(ErrorCode.INVALID_AMOUNT, "缺少 callId");
    const { resolveAdmin } = await import("../common/admin");
    const a = await resolveAdmin(req.user!.sub).catch(() => null);
    return this.svc.end(body.callId, req.user!.sub, !!(a?.isSuperAdmin || a?.permissions.includes("*")));
  }

  /** 发起者推流端点（WHIP + 播放地址） */
  @Get("publish")
  @UseGuards(AuthGuard)
  async publish(@Req() req: AuthedRequest) {
    const r = await this.svc.myPublish(req.user!.sub);
    if (!r) throw new BizException(ErrorCode.NOT_FOUND, "无进行中的私密通话", 404);
    return r;
  }

  /**
   * 主播端：接通后取「看发起者这路流的地址 + 自己这路流的推流地址 + 播放凭据」。
   * 与 active-stream 返回一致（旧路径保留，兼容已发布的客户端）。
   */
  @Get("owner-publish")
  @UseGuards(AuthGuard)
  async ownerPublish(@Req() req: AuthedRequest, @Body() _body: unknown) {
    const r = await this.svc.ownerPublish(this.roomIdOf(req), req.user!.sub);
    if (!r) throw new BizException(ErrorCode.NOT_FOUND, "无进行中的私密通话", 404);
    return r;
  }

  /** 主播端：当前通话双方的画面 / 推流地址（= owner-publish） */
  @Get("active-stream")
  @UseGuards(AuthGuard)
  async activeStream(@Req() req: AuthedRequest, @Body() _body: unknown) {
    const r = await this.svc.roomActiveStream(this.roomIdOf(req), req.user!.sub);
    if (!r) throw new BizException(ErrorCode.NOT_FOUND, "无进行中的私密通话", 404);
    return r;
  }

  /** roomId 解析：GET 场景取 query，POST 取 body（统一封装） */
  private roomIdOf(req: AuthedRequest): string {
    return String((req as unknown as { query?: Record<string, string> }).query?.roomId ?? req.body?.roomId ?? "");
  }
}
