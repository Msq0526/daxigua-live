import { Controller, Get, Query, Req, UseGuards } from "@nestjs/common";
import { ErrorCode } from "@starlive/shared";
import { BizException } from "../common/errors";
import { OptionalAuthGuard, type AuthedRequest } from "../common/guards";
import { isUserSocialEnabled } from "../common/social";
import { RoomsService } from "./rooms.service";

/** 公开用户主页（无需登录，登录后附带我的关注状态） */
@Controller("user")
export class UserController {
  constructor(private readonly rooms: RoomsService) {}

  @Get("public")
  @UseGuards(OptionalAuthGuard)
  async publicProfile(@Req() req: AuthedRequest, @Query("userId") userId: string) {
    if (!(await isUserSocialEnabled())) {
      throw new BizException(ErrorCode.FORBIDDEN, "用户主页已关闭", 403);
    }
    return this.rooms.publicProfile(req.user?.sub, userId);
  }
}
