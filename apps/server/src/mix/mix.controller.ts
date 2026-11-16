import { Body, Controller, Post, Req, UseGuards } from "@nestjs/common";
import { AuthGuard, type AuthedRequest } from "../common/guards";
import { MixService } from "./mix.service";

@Controller("mix")
export class MixController {
  constructor(private readonly mix: MixService) {}

  /** 手动触发混流图重算（房主/admin） */
  @Post("rebuild")
  @UseGuards(AuthGuard)
  async rebuild(@Req() req: AuthedRequest, @Body() body: { roomId: string }) {
    await this.mix.requireOwnerOrAdmin(body.roomId, req.user!.sub);
    return this.mix.rebuild(body.roomId);
  }

  /** 调试：当前混流状态（房主/admin） */
  @Post("status")
  @UseGuards(AuthGuard)
  async status(@Req() req: AuthedRequest, @Body() body: { roomId: string }) {
    await this.mix.requireOwnerOrAdmin(body.roomId, req.user!.sub);
    return this.mix.status(body.roomId);
  }
}
