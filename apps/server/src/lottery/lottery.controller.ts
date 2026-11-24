import { Body, Controller, Get, Post, Query, Req, UseGuards } from "@nestjs/common";
import { AuthGuard, OptionalAuthGuard, type AuthedRequest } from "../common/guards";
import { LotteryService } from "./lottery.service";

@Controller("lottery")
export class LotteryController {
  constructor(private readonly lottery: LotteryService) {}

  @Post("create")
  @UseGuards(AuthGuard)
  create(
    @Req() req: AuthedRequest,
    @Body() body: { roomId: string; title: string; winnerCount: number; durationSec: number; prize?: "mic" },
  ) {
    return this.lottery.create({
      roomId: body.roomId,
      ownerId: req.user!.sub,
      title: body.title,
      winnerCount: body.winnerCount,
      durationSec: body.durationSec,
      prize: body.prize ?? "mic",
    });
  }

  @Post("join")
  @UseGuards(AuthGuard)
  join(@Req() req: AuthedRequest, @Body() body: { lotteryId: string }) {
    return this.lottery.join(body.lotteryId, req.user!.sub);
  }

  @Post("draw")
  @UseGuards(AuthGuard)
  draw(@Req() req: AuthedRequest, @Body() body: { lotteryId: string }) {
    return this.lottery.draw(body.lotteryId, req.user!.sub);
  }

  @Get("status")
  @UseGuards(AuthGuard)
  status(@Req() req: AuthedRequest, @Query("roomId") roomId: string) {
    return this.lottery.status(roomId, req.user!.sub);
  }

  @Get("get")
  get(@Query("roomId") roomId: string) {
    return this.lottery.get(roomId);
  }

  /** 历史抽奖：房间内任何人可看中奖昵称；中奖者的用户 ID 只给房主（避免公开用户 ID 列表） */
  @Get("history")
  @UseGuards(OptionalAuthGuard)
  history(@Req() req: AuthedRequest, @Query("roomId") roomId: string) {
    return this.lottery.history(roomId, req.user?.sub);
  }
}
