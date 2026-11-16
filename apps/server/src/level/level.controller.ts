import { Controller, Get, Req, UseGuards } from "@nestjs/common";
import { AuthGuard, OptionalAuthGuard, type AuthedRequest } from "../common/guards";
import { getLevelConfig, getLevelMe } from "../common/level-store";

@Controller("level")
export class LevelController {
  /** 我的充值等级状态（登录用户；无行/未达标返回 level=0） */
  @Get("me")
  @UseGuards(AuthGuard)
  me(@Req() req: AuthedRequest) {
    return getLevelMe(req.user!.sub);
  }

  /** 公开等级表（宣传页 /levels 用，无需登录） */
  @Get("config")
  @UseGuards(OptionalAuthGuard)
  config() {
    return getLevelConfig();
  }
}
