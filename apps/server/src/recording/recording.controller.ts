import { Body, Controller, Get, Param, Post, Query, Req, Res, UseGuards } from "@nestjs/common";
import type { Response } from "express";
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

  /** 本地录像文件：浏览器用 <video> 播放（支持 Range）；权限与列表 / 下载一致 */
  @Get("file/:recordingId")
  @UseGuards(AuthGuard)
  async file(
    @Req() req: AuthedRequest,
    @Param("recordingId") recordingId: string,
    @Query("download") download: string | undefined,
    @Res() res: Response,
  ) {
    const f = await this.recording.resolveFile(recordingId, req.user!.sub);
    res.setHeader("Content-Type", f.mime);
    res.setHeader(
      "Content-Disposition",
      `${download === "1" || download === "true" ? "attachment" : "inline"}; filename*=UTF-8''${encodeURIComponent(f.name)}`,
    );
    // 私密通话录像禁止任何中间缓存 / 搜索引擎索引
    res.setHeader("Cache-Control", "private, no-store");
    res.sendFile(f.filePath, (err) => {
      if (err && !res.headersSent) res.status(404).json({ code: 404, message: "录播文件不存在" });
    });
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
