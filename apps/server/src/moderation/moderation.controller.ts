import { Body, Controller, Get, Post, Query, Req, UseGuards } from "@nestjs/common";
import { AuthGuard, type AuthedRequest } from "../common/guards";
import { ModerationService } from "./moderation.service";

/**
 * 直播间内容治理接口（都要登录；每个接口自己校验操作者在这个房间里有没有房管权力）。
 * 权力：房主 / 房主任命的房管 / 有内容治理权限的管理员 / 持有「房管」权限点的账号。
 * 房管只能管普通观众，不能对房主、别的房管、管理员操作。
 */
@Controller()
export class ModerationController {
  constructor(private readonly moderation: ModerationService) {}

  /** 任命 / 撤销房管：只有房主（和有内容治理权限的管理员）可以 */
  @Post("room-moderators-manage")
  @UseGuards(AuthGuard)
  manageModerator(
    @Req() req: AuthedRequest,
    @Body() body: { roomId: string; targetUserId: string; action: "add" | "remove" },
  ) {
    if (body.action === "add") {
      return this.moderation.addModerator(body.roomId, req.user!.sub, body.targetUserId);
    }
    return this.moderation.removeModerator(body.roomId, req.user!.sub, body.targetUserId);
  }

  @Get("room-moderators-list")
  listModerators(@Query("roomId") roomId: string) {
    return this.moderation.listModerators(roomId);
  }

  /**
   * 禁言：durationSec 大于 0 = 定时；0 = 永久；-1 = 本场（下播自动解除）。
   * 可选时长见 MUTE_CHOICES_SEC（10 分钟 / 1 小时 / 本场 / 永久）。
   */
  @Post("room-user-mute")
  @UseGuards(AuthGuard)
  mute(
    @Req() req: AuthedRequest,
    @Body() body: { roomId: string; userId?: string; guestId?: string; durationSec?: number },
  ) {
    return this.moderation.mute(
      body.roomId,
      req.user!.sub,
      { userId: body.userId, guestId: body.guestId },
      Number(body.durationSec ?? 0),
    );
  }

  @Post("room-user-unmute")
  @UseGuards(AuthGuard)
  unmute(@Req() req: AuthedRequest, @Body() body: { roomId: string; identity: string }) {
    return this.moderation.unmute(body.roomId, req.user!.sub, body.identity);
  }

  /** 踢出直播间：立刻断流，一段时间内不能再进 */
  @Post("room-user-kick")
  @UseGuards(AuthGuard)
  kick(@Req() req: AuthedRequest, @Body() body: { roomId: string; userId?: string; guestId?: string }) {
    return this.moderation.kick(body.roomId, req.user!.sub, { userId: body.userId, guestId: body.guestId });
  }

  /** 拉黑：永远不能进这个直播间 */
  @Post("room-user-blacklist")
  @UseGuards(AuthGuard)
  blacklist(@Req() req: AuthedRequest, @Body() body: { roomId: string; userId?: string; guestId?: string }) {
    return this.moderation.blacklist(body.roomId, req.user!.sub, {
      userId: body.userId,
      guestId: body.guestId,
    });
  }

  /** 解除拉黑 */
  @Post("room-user-unblacklist")
  @UseGuards(AuthGuard)
  unblacklist(@Req() req: AuthedRequest, @Body() body: { roomId: string; identity: string }) {
    return this.moderation.unblacklist(body.roomId, req.user!.sub, body.identity);
  }

  /** 房间禁言名单 / 黑名单 / 治理日志：仅房主、房管、有内容治理权限的管理员可见 */
  @Get("room-muted-users")
  @UseGuards(AuthGuard)
  mutedUsers(@Req() req: AuthedRequest, @Query("roomId") roomId: string) {
    return this.moderation.mutedUsers(roomId, req.user!.sub);
  }

  @Get("room-blacklist")
  @UseGuards(AuthGuard)
  blacklistUsers(@Req() req: AuthedRequest, @Query("roomId") roomId: string) {
    return this.moderation.blacklistUsers(roomId, req.user!.sub);
  }

  @Get("room-moderation-log")
  @UseGuards(AuthGuard)
  moderationLog(@Req() req: AuthedRequest, @Query("roomId") roomId: string) {
    return this.moderation.moderationLog(roomId, req.user!.sub);
  }

  @Post("report-create")
  @UseGuards(AuthGuard)
  createReport(
    @Req() req: AuthedRequest,
    @Body() body: { roomId: string; danmakuId?: string; targetUserId?: string; reason: string },
  ) {
    return this.moderation.createReport({ reporterId: req.user!.sub, ...body });
  }
}
