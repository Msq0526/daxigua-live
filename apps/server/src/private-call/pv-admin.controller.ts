import { Controller, Get, UseGuards } from "@nestjs/common";
import { RequireAdminGuard, AdminPerm, AdminPermGuard } from "../common/guards";
import { buildPvWhepUrl, pvStreamKey } from "./pv-stream";
import { PrivateCallService } from "./private-call.service";

/** 管理后台 1v1 私密通话监看（超管）：进行中的通话 + 双方信息 + WHEP 监看地址 */
@Controller("admin/pv")
@UseGuards(RequireAdminGuard, AdminPermGuard)
@AdminPerm("moderation.private_call")
export class PvAdminController {
  constructor(private readonly svc: PrivateCallService) {}

  @Get("active")
  async active() {
    const calls = await this.svc.sweepExpiredThenList();
    return calls.map((c) => {
      const sk = pvStreamKey(c.id);
      return {
        callId: c.id,
        roomId: c.roomId,
        userId: c.userId,
        userName: c.userName,
        status: c.status,
        minutes: c.minutes,
        priceCoins: c.priceCoins,
        createdAt: c.createdAt,
        expiresAt: c.expiresAt,
        /** 监看地址（发起者摄像头；仅后台/双方可见） */
        whepUrl: buildPvWhepUrl(sk),
      };
    });
  }
}
