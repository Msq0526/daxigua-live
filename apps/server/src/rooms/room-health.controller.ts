import { Controller, Get, Post, Req, UseGuards } from "@nestjs/common";
import { RequireAdminGuard, type AuthedRequest, AdminPerm, AdminPermGuard } from "../common/guards";
import { RoomHealthService } from "./room-health.service";

/**
 * redirect 房死链健康检查（admin）：
 * GET  /room-health/stats   最近一轮探测统计（首轮启动探测完成后有值）
 * POST /room-health/run     立即触发一轮全量探测（上一轮未结束时返回跳过）
 */
@Controller("room-health")
export class RoomHealthController {
  constructor(private readonly health: RoomHealthService) {}

  @Get("stats")
  @AdminPerm("rooms.health")
  @UseGuards(RequireAdminGuard, AdminPermGuard)
  stats() {
    return {
      enabled: true,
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
