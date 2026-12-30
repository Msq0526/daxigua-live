import { Body, Controller, Get, Post, Req, UseGuards } from "@nestjs/common";
import { callMonitorSession, withPlayToken } from "../common/play-session";
import { RequireAdminGuard, AdminPerm, AdminPermGuard, type AuthedRequest } from "../common/guards";
import { buildPvWhepUrl, pvOwnerStreamKey, pvStreamKey } from "./pv-stream";
import { PrivateCallService } from "./private-call.service";
import { PvRecordingService } from "./pv-recording.service";

/** 管理后台 1v1 私密通话监看 + 通话录像回看（需 moderation.private_call 权限，超管恒可） */
@Controller("admin/pv")
@UseGuards(RequireAdminGuard, AdminPermGuard)
@AdminPerm("moderation.private_call")
export class PvAdminController {
  constructor(
    private readonly svc: PrivateCallService,
    private readonly recordings: PvRecordingService,
  ) {}

  @Get("active")
  async active(@Req() req: AuthedRequest) {
    const calls = await this.svc.sweepExpiredThenList();
    const out: Array<Record<string, unknown>> = [];
    for (const c of calls) {
      // 每位监看的管理员拿自己独立的 60 秒监看凭据（不与通话双方共用，也不会影响双方的续期）
      const tok = await callMonitorSession(c.id, req.user!.sub);
      const caller = pvStreamKey(c.id);
      const owner = pvOwnerStreamKey(c.id);
      out.push({
        callId: c.id,
        roomId: c.roomId,
        userId: c.userId,
        userName: c.userName,
        status: c.status,
        minutes: c.minutes,
        priceCoins: c.priceCoins,
        createdAt: c.createdAt,
        expiresAt: c.expiresAt,
        /** 监看地址：发起者摄像头 / 主播摄像头（仅后台与双方可见；流地址本身不鉴权，凭据在这里给） */
        callerWhepUrl: withPlayToken(buildPvWhepUrl(caller) ?? "", tok) || undefined,
        ownerWhepUrl: withPlayToken(buildPvWhepUrl(owner) ?? "", tok) || undefined,
        callerPlaybackUrl: withPlayToken(`/hls/${caller}/index.m3u8`, tok),
        ownerPlaybackUrl: withPlayToken(`/hls/${owner}/index.m3u8`, tok),
      });
    }
    return out;
  }

  /** 私密通话录像列表：按通话分组，每组含发起者 / 主播两路录像地址 */
  @Get("recordings")
  recordingList() {
    return this.recordings.list();
  }

  /** 删除一条私密通话录像（文件 + 索引） */
  @Post("recordings/delete")
  recordingDelete(@Body() body: { recordingId: string }) {
    return this.recordings.remove(body.recordingId);
  }
}
