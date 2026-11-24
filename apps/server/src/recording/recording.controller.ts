import { Body, Controller, Get, Post, Query, Req, UseGuards } from "@nestjs/common";
import { AuthGuard, type AuthedRequest } from "../common/guards";
import { RecordingService } from "./recording.service";

@Controller("recording")
export class RecordingController {
  constructor(private readonly recording: RecordingService) {}

  /** 房间录播列表：仅房主 / 有录播权限的管理员（此前无鉴权，凭 roomId 可列出并拿到下载地址） */
  @Get("list")
  @UseGuards(AuthGuard)
  list(@Req() req: AuthedRequest, @Query("roomId") roomId: string) {
    return this.recording.list(roomId, req.user!.sub);
  }

  /** 录播下载地址：同上；其他人只能通过分享链接（share-info?token=）获取 */
  @Get("download")
  @UseGuards(AuthGuard)
  download(@Req() req: AuthedRequest, @Query("recordingId") recordingId: string) {
    return this.recording.download(recordingId, req.user!.sub);
  }

  @Post("share-create")
  @UseGuards(AuthGuard)
  createShare(
    @Req() req: AuthedRequest,
    @Body() body: { recordingId: string; permanent?: boolean },
  ) {
    return this.recording.createShare(body.recordingId, req.user!.sub, body.permanent === true);
  }

  @Get("share-info")
  shareInfo(@Query("token") token: string) {
    return this.recording.shareInfo(token);
  }

  @Get("share-list")
  @UseGuards(AuthGuard)
  listShares(@Req() req: AuthedRequest, @Query("roomId") roomId: string) {
    return this.recording.listShares(roomId, req.user!.sub);
  }

  @Post("share-revoke")
  @UseGuards(AuthGuard)
  revokeShare(@Req() req: AuthedRequest, @Body() body: { token: string }) {
    return this.recording.revokeShare(body.token, req.user!.sub);
  }
}
