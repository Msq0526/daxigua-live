import { Controller, Get, Post, Req, UseGuards } from "@nestjs/common";
import { RequireAdminGuard, type AuthedRequest, AdminPerm, AdminPermGuard } from "../common/guards";
import { config } from "../config/config";
import { RoomHealthService } from "./room-health.service";

/**
 * 导入频道健康检查（admin）：
 * GET  /room-health/stats   最近一次看流的结果（在播 / 下架 / 等出画面各多少）
 * POST /room-health/run     立即检查：马上看一轮服务器自己的流，下架的频道也全部马上探一遍
 */
@Controller("room-health")
export class RoomHealthController {
  constructor(private readonly health: RoomHealthService) {}

  @Get("stats")
  @AdminPerm("rooms.health")
  @UseGuards(RequireAdminGuard, AdminPermGuard)
  stats() {
    return {
      enabled: config.roomHealthEnabled,
      last: this.health.lastStats,
    };
  }

  @Post("run")
  @AdminPerm("rooms.health")
  @UseGuards(RequireAdminGuard, AdminPermGuard)
  async run(@Req() req: AuthedRequest) {
    const stats = await this.health.triggerNow();
    return { ok: true, by: req.user!.sub, stats };
  }
}
