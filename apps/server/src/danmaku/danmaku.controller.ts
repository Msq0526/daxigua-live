import { Body, Controller, Get, Post, Query, Req, Res, UseGuards } from "@nestjs/common";
import type { Response } from "express";
import { ensureGuestId } from "../common/guest-identity";
import { OptionalAuthGuard, type AuthedRequest } from "../common/guards";
import { DanmakuService } from "./danmaku.service";

@Controller("danmaku")
export class DanmakuController {
  constructor(private readonly danmaku: DanmakuService) {}

  /**
   * 发弹幕。发言身份只认服务端认定的那一个：
   * - 登录用户 → 账号（昵称 / 头像取库里的值）；
   * - 游客 → 签名 Cookie 里的游客 ID，昵称由服务端按该 ID 生成（「游客_xxxx」）。
   * 请求体里的 guestId / name 不采信——否则换个 ID 就能绕过房间禁言与限频，还能冒充别人发言。
   */
  @Post("send")
  @UseGuards(OptionalAuthGuard)
  async send(
    @Req() req: AuthedRequest,
    @Body() body: { roomId: string; content: string },
    @Res({ passthrough: true }) res: Response,
  ) {
    const guestId = req.user?.sub ? undefined : await ensureGuestId(req, res);
    return this.danmaku.send({
      roomId: body.roomId,
      content: body.content,
      userId: req.user?.sub,
      guestId,
      name: req.user?.sub ? (req.user.name ?? "用户") : `游客_${(guestId ?? "").slice(-4)}`,
    });
  }

  @Get("list")
  list(@Query("roomId") roomId: string, @Query("since") since?: string) {
    return this.danmaku.list(roomId, since ? Number(since) : undefined);
  }

  @Get("recent")
  recent(@Query("roomId") roomId: string) {
    return this.danmaku.recent(roomId);
  }
}
