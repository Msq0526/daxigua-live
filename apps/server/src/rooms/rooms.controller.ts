import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from "@nestjs/common";
import type { Response } from "express";
import { AuthGuard, OptionalAuthGuard, type AuthedRequest } from "../common/guards";
import { ensureGuestId } from "../common/guest-identity";
import { BizException } from "../common/errors";
import { ErrorCode } from "@starlive/shared";
import { RoomsService } from "./rooms.service";
import { ThumbnailService } from "./thumbnail.service";
import { OnDemandPullService } from "./on-demand-pull.service";

@Controller("room")
export class RoomsController {
  constructor(
    private readonly rooms: RoomsService,
    private readonly thumbs: ThumbnailService,
    private readonly onDemand: OnDemandPullService,
  ) {}

  /** 主播我的直播场次收益（每场一条，按开始时间倒序） */
  @Get("my-sessions")
  @UseGuards(AuthGuard)
  async mySessions(
    @Req() req: AuthedRequest,
    @Query("page") page?: string,
    @Query("pageSize") pageSize?: string,
  ) {
    const { listLiveSessions } = await import("../common/live-session-store");
    const { items, total } = await listLiveSessions(req.user!.sub, {
      page: page ? Number(page) : 1,
      pageSize: pageSize ? Number(pageSize) : 20,
    });
    return { code: 0, data: { items, total } };
  }

  /**
   * 按需转推：观众打开直链频道房（TVBox/聚合站导入的 flv/m3u8 直链）时触发——
   * 服务端即时起 ffmpeg 把源流转进 MediaMTX，返回平台自己的 HLS 播放地址
   * （App 端播放器只支持 HLS；直链透传存在签名时效/跨域问题）。
   * 已在转推的房间直接复用（返回同一地址）。
   */
  @Post("play-redirect")
  @UseGuards(AuthGuard)
  async playRedirect(@Req() req: AuthedRequest, @Body() body: { roomId: string }) {
    if (!body?.roomId) throw new BizException(ErrorCode.INVALID_AMOUNT, "缺少 roomId");
    return this.onDemand.ensurePull(String(body.roomId));
  }

  /** 自建房间直播封面（ffmpeg 截帧），失败/未开播返回 404，前端回退占位图 */
  @Get("thumbnail")
  async thumbnail(@Req() req: AuthedRequest, @Query("roomId") roomId: string, @Res() res: Response) {
    // 审计 M3 修复：按来源 IP 限流（60 次/分）——每次缓存未命中都会 spawn ffmpeg 抓帧进程，
    // 不限流可被循环换 roomId 打成 CPU DoS
    const ip = req.socket?.remoteAddress ?? "unknown";
    const { assertRateLimit } = await import("../common/rate-limit");
    try {
      await assertRateLimit(`thumb:${ip}`, 60, 60, "封面请求过于频繁，请稍后再试");
      const buf = await this.thumbs.capture(roomId);
      res.setHeader("Content-Type", "image/jpeg");
      res.setHeader("Cache-Control", "public, max-age=10");
      res.send(buf);
    } catch {
      res.status(404).end();
    }
  }

  @Post("create")
  @UseGuards(AuthGuard)
  async create(
    @Req() req: AuthedRequest,
    @Body()
    body: {
      title: string;
      customRoomId?: string;
      announcement?: string;
      isPublic?: boolean;
      password?: string;
      category?: string;
      tags?: string[];
    },
  ) {
    // 开播权限收口：无 broadcast 权限（且非超管）禁止建房/开播
    const { hasPerm } = await import("../common/user-perms");
    if (!(await hasPerm(req.user!.sub, "broadcast"))) {
      throw new BizException(ErrorCode.FORBIDDEN, "暂无开播权限，请向管理员申请", 403);
    }
    return this.rooms.create(req.user!.sub, body);
  }

  @Get("get")
  @UseGuards(OptionalAuthGuard)
  async get(
    @Req() req: AuthedRequest,
    @Res({ passthrough: true }) res: Response,
    @Query("roomId") roomId: string,
    @Query("password") password?: string,
  ) {
    // 游客身份以服务端签发的签名 Cookie 为准（请求体 / 本地存储里的 guestId 不采信）。
    // 签发被限频（禁了 Cookie 的浏览器每个请求都会被当成新游客）时不让进房失败：
    // 房间照常返回，只是没有播放凭据（前端弹付费墙引导登录）。
    const guestId = req.user?.sub
      ? undefined
      : await ensureGuestId(req, res).catch(() => undefined);
    return this.rooms.get(roomId, { userId: req.user?.sub, guestId }, password);
  }

  @Get("list")
  @UseGuards(OptionalAuthGuard)
  list(
    @Req() req: AuthedRequest,
    @Query("mine") mine?: string,
    @Query("category") category?: string,
    @Query("q") q?: string,
  ) {
    // mine 只信任 JWT 身份，不接受查询参数指定 userId（防枚举他人房间）
    return this.rooms.list({
      userId: req.user?.sub,
      mine: mine === "true",
      publicOnly: mine !== "true",
      category,
      q,
    });
  }

  /**
   * 广场四标签聚合（用户拍板）：全部/娱乐直播/热门直播/精彩直播。
   *   tab=all           所有直播房间（normal active 排最前）
   *   tab=entertainment 普通用户开播房（room_type=normal 且 active）
   *   tab=hot           观看数 top50 降序
   *   tab=wonderful     redirect 房（TVBox 订阅/外部源），DB 分页每页 50
   * 可选 tag=<标签id>：wonderful 下按标签过滤（tab 内二级筛选 chips）。
   * 返回 { rooms, hasMore }。搜索走 /room/list?q=（本接口不含 q 参数）。
   */
  @Get("plaza")
  @UseGuards(OptionalAuthGuard)
  plaza(
    @Query("tab") tab?: string,
    @Query("page") page?: string,
    @Query("pageSize") pageSize?: string,
    @Query("tag") tag?: string,
  ) {
    return this.rooms.plaza({
      tab,
      page: page ? Number(page) : undefined,
      pageSize: pageSize ? Number(pageSize) : undefined,
      tag,
    });
  }

  @Post("update")
  @UseGuards(AuthGuard)
  update(
    @Req() req: AuthedRequest,
    @Body() body: { roomId: string; title?: string; isPublic?: boolean },
  ) {
    return this.rooms.update(body.roomId, req.user!.sub, body);
  }

  @Post("tags-update")
  @UseGuards(AuthGuard)
  updateTags(
    @Req() req: AuthedRequest,
    @Body() body: { roomId: string; category?: string; tags?: string[] },
  ) {
    return this.rooms.updateTags(body.roomId, req.user!.sub, body);
  }

  @Post("announcement-update")
  @UseGuards(AuthGuard)
  updateAnnouncement(
    @Req() req: AuthedRequest,
    @Body() body: { roomId: string; announcement: string },
  ) {
    return this.rooms.updateAnnouncement(body.roomId, req.user!.sub, body.announcement);
  }

  @Post("stream-reset")
  @UseGuards(AuthGuard)
  resetStream(@Req() req: AuthedRequest, @Body() body: { roomId: string }) {
    return this.rooms.resetStream(body.roomId, req.user!.sub);
  }

  @Delete("delete")
  @UseGuards(AuthGuard)
  remove(@Req() req: AuthedRequest, @Body() body: { roomId: string }) {
    return this.rooms.remove(body.roomId, req.user!.sub);
  }

  @Post(":roomId/heartbeat")
  @UseGuards(OptionalAuthGuard)
  async heartbeat(
    @Req() req: AuthedRequest,
    @Param("roomId") roomId: string,
    @Res({ passthrough: true }) res: Response,
  ) {
    // 在线心跳的游客身份同样只认签名 Cookie（房管按这个身份禁言游客）
    const guestId = req.user?.sub ? undefined : await ensureGuestId(req, res);
    return this.rooms.heartbeat(roomId, { userId: req.user?.sub, guestId });
  }

  @Get("viewers")
  viewers(@Query("roomId") roomId: string) {
    return this.rooms.onlineViewers(roomId);
  }

  @Post("follow")
  @UseGuards(AuthGuard)
  follow(@Req() req: AuthedRequest, @Body() body: { targetUserId: string }) {
    return this.rooms.follow(req.user!.sub, body.targetUserId);
  }

  @Post("unfollow")
  @UseGuards(AuthGuard)
  unfollow(@Req() req: AuthedRequest, @Body() body: { targetUserId: string }) {
    return this.rooms.unfollow(req.user!.sub, body.targetUserId);
  }

  @Get("follow-status")
  @UseGuards(OptionalAuthGuard)
  followStatus(@Req() req: AuthedRequest, @Query("targetUserId") targetUserId: string) {
    return this.rooms.followStatus(req.user?.sub, targetUserId);
  }

  @Get("following")
  @UseGuards(AuthGuard)
  following(@Req() req: AuthedRequest) {
    return this.rooms.followingList(req.user!.sub);
  }

  @Post(":roomId/stream-status")
  @UseGuards(AuthGuard)
  setStatus(
    @Req() req: AuthedRequest,
    @Param("roomId") roomId: string,
    @Body() body: { status: "idle" | "connected" | "active" },
  ) {
    return this.rooms.setStatus(roomId, body.status, req.user!.sub);
  }
}
