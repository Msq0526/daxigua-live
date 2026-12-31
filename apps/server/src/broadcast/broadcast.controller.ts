import { Body, Controller, Get, Post, Req, UseGuards } from "@nestjs/common";
import { RequireAdminGuard, AuthGuard, type AuthedRequest, AdminPerm, AdminPermGuard } from "../common/guards";
import { assertRateLimit } from "../common/rate-limit";
import { BroadcastService } from "./broadcast.service";

@Controller("broadcast")
export class BroadcastController {
  constructor(private readonly broadcast: BroadcastService) {}

  /** 提交开播申请（登录用户；一人一条 pending，重复 409） */
  @Post("apply")
  @UseGuards(AuthGuard)
  async apply(
    @Req() req: AuthedRequest,
    @Body() body: { note?: string },
  ) {
    await assertRateLimit(`bc-apply:${req.user!.sub}`, 5, 300, "申请太频繁，请稍后再试");
    return this.broadcast.apply(req.user!.sub, body ?? {});
  }

  /** 查自己的申请状态 */
  @Get("my")
  @UseGuards(AuthGuard)
  my(@Req() req: AuthedRequest) {
    return this.broadcast.myApplication(req.user!.sub);
  }

  /** 待审列表（admin） */
  @Get("pending")
  @AdminPerm("users.perms")
  @UseGuards(RequireAdminGuard, AdminPermGuard)
  pending() {
    return this.broadcast.listPending();
  }

  /** 全部申请（admin，含历史） */
  @Get("applications")
  @AdminPerm("users.perms")
  @UseGuards(RequireAdminGuard, AdminPermGuard)
  applications() {
    return this.broadcast.listAll(100);
  }

  /** 审批（admin）：approve → 授予 broadcast 权限；reject → 写拒绝原因 */
  @Post("review")
  @AdminPerm("users.perms")
  @UseGuards(RequireAdminGuard, AdminPermGuard)
  review(
    @Req() req: AuthedRequest,
    @Body() body: { id: string; approve: boolean; reason?: string },
  ) {
    return this.broadcast.review(body.id, { approve: !!body.approve, reason: body.reason }, req.user!.sub);
  }

  /** 后台开播 / 直播源权限小表（admin）：全部用户 + broadcast/external_source 勾选状态 */
  @Get("user-perms")
  @AdminPerm("users.perms")
  @UseGuards(RequireAdminGuard, AdminPermGuard)
  userPerms() {
    return this.broadcast.listUserPerms();
  }

  /** 直接授权/收回（admin only）：POST /broadcast/grant {userId, perm, grant} */
  @Post("grant")
  @AdminPerm("users.perms")
  @UseGuards(RequireAdminGuard, AdminPermGuard)
  grant(
    @Req() req: AuthedRequest,
    @Body() body: { userId: string; perm: string; grant: boolean },
  ) {
    return this.broadcast.grant(body.userId, body.perm, body.grant !== false, req.user!.sub);
  }
}
