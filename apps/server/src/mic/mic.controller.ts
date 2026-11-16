import { Body, Controller, Get, Post, Query, Req, UseGuards } from "@nestjs/common";
import { AuthGuard, OptionalAuthGuard, type AuthedRequest } from "../common/guards";
import { assertRateLimit } from "../common/rate-limit";
import { MicService } from "./mic.service";

@Controller("mic")
export class MicController {
  constructor(private readonly mic: MicService) {}

  /** 房间麦位信息（观众看谁在麦上、价格；房主额外看到排队名单） */
  @Get("list")
  @UseGuards(OptionalAuthGuard)
  list(@Req() req: AuthedRequest, @Query("roomId") roomId: string) {
    return this.mic.list(roomId, req.user?.sub);
  }

  /** 申请连麦（立即扣费，房主同意后上麦） */
  @Post("apply")
  @UseGuards(AuthGuard)
  async apply(@Req() req: AuthedRequest, @Body() body: { roomId: string }) {
    await assertRateLimit(`mic-apply:${req.user!.sub}`, 5, 60, "申请太频繁，请稍后再试");
    return this.mic.apply(body.roomId, req.user!.sub, req.user!.name ?? "用户");
  }

  /** 房主同意上麦 */
  @Post("approve")
  @UseGuards(AuthGuard)
  approve(@Req() req: AuthedRequest, @Body() body: { applicationId: string }) {
    return this.mic.approve(body.applicationId, req.user!.sub);
  }

  /** 房主拒绝（全额退款） */
  @Post("reject")
  @UseGuards(AuthGuard)
  reject(@Req() req: AuthedRequest, @Body() body: { applicationId: string }) {
    return this.mic.reject(body.applicationId, req.user!.sub);
  }

  /** 下麦 / 取消申请（待审批时取消自动退款） */
  @Post("end")
  @UseGuards(AuthGuard)
  end(@Req() req: AuthedRequest, @Body() body: { applicationId: string }) {
    return this.mic.end(body.applicationId, req.user!.sub);
  }

  /** 房主连麦管理面板 */
  @Get("owner-list")
  @UseGuards(AuthGuard)
  ownerList(@Req() req: AuthedRequest, @Query("roomId") roomId: string) {
    return this.mic.ownerList(roomId, req.user!.sub);
  }

  /** 推流端点：查自己在麦上的连麦，返回推流密钥与推/拉流地址（无则 NOT_FOUND） */
  @Get("publish")
  @UseGuards(AuthGuard)
  publish(@Req() req: AuthedRequest) {
    return this.mic.publishInfo(req.user!.sub);
  }
}
