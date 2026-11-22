import { Body, Controller, Get, Param, Post, Req, UseGuards } from "@nestjs/common";
import { AuthGuard, type AuthedRequest } from "../common/guards";
import { VipService } from "./vip.service";

@Controller("vip")
export class VipController {
  constructor(private readonly vip: VipService) {}

  /** 开通/续费会员：按档位扣币 + 写 memberships，返回到期时间/价格/是否永久 */
  @Post("purchase")
  @UseGuards(AuthGuard)
  purchase(@Req() req: AuthedRequest, @Body() body: { packageIndex?: number }) {
    return this.vip.purchase(req.user!.sub, Math.max(0, Math.floor(Number(body?.packageIndex ?? 0)) || 0));
  }

  /** 会员档位列表（后台自定义：天数/价格，days=0 表示永久） */
  @Get("packages")
  async packages() {
    const s = await this.vip.settings();
    return { vipEnabled: s.vipEnabled, packages: s.packages };
  }

  /** 我的会员状态 */
  @Get("status")
  @UseGuards(AuthGuard)
  status(@Req() req: AuthedRequest) {
    return this.vip.status(req.user!.sub);
  }
}

@Controller()
export class WatchController {
  constructor(private readonly vip: VipService) {}

  /** 观看心跳（前端每 10 秒一次）：房主免计费 / 免费房试看 / 付费房按分钟扣费 */
  @Post("watch/heartbeat")
  @UseGuards(AuthGuard)
  heartbeat(@Req() req: AuthedRequest, @Body() body: { roomId: string }) {
    return this.vip.heartbeat(body.roomId, req.user!.sub);
  }
}

@Controller("room")
export class PaidRoomController {
  constructor(private readonly vip: VipService) {}

  /**
   * 付费房开关（仅房主/admin）：设置 is_paid 与每分钟价格。
   * 价格校验 1..1000；关闭付费（enabled=false）时价格清零。
   */
  @Post(":roomId/paid-toggle")
  @UseGuards(AuthGuard)
  async paidToggle(
    @Req() req: AuthedRequest,
    @Param("roomId") roomId: string,
    @Body() body: { enabled: boolean; pricePerMinCoins: number },
  ) {
    return this.vip.paidToggle(roomId, req.user!.sub, {
      enabled: body.enabled === true,
      pricePerMinCoins: Number(body.pricePerMinCoins ?? 0),
    });
  }
}
