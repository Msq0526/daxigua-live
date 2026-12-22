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
import type { EarningsRange } from "../common/live-session-store";
import { RoomsService } from "./rooms.service";
import { ThumbnailService } from "./thumbnail.service";
import { OnDemandPullService } from "./on-demand-pull.service";
import { isUserSocialEnabled } from "../common/social";

async function requireUserSocial(): Promise<void> {
  if (!(await isUserSocialEnabled())) {
    throw new BizException(ErrorCode.FORBIDDEN, "社交功能已关闭", 403);
  }
}

@Controller("room")
export class RoomsController {
  constructor(
    private readonly rooms: RoomsService,
    private readonly thumbs: ThumbnailService,
    private readonly onDemand: OnDemandPullService,
  ) {}

  /**
   * 主播我的直播场次收益（每场一条，按开始时间倒序）。
   * 注意：这里只返回业务数据 { items, total }，由全局 TransformInterceptor 统一包成
   * { code, message, data }；不要再手写 code/data，否则客户端拿到的 data 里还套一层。
   */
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
    return { items, total };
  }

  /**
   * 按时间范围汇总主播收益（复盘用）。
   * 契约（时区一律按 Asia/Shanghai 切天/切月）：
   *   GET /room/my-earnings?range=today|yesterday|month|lastMonth
   *   GET /room/my-earnings?range=custom&date=YYYY-MM-DD   // 自定义某一天
   *   GET /room/my-earnings?range=custom&month=YYYY-MM     // 自定义某个月
   *   GET /room/my-earnings?from=<ms>&to=<ms>              // 任意区间，from 含、to 不含
   * 返回：总额、场次数、礼物笔数、平均每场、按天汇总、场次明细（数据以 live_sessions 表为准）。
   */
  @Get("my-earnings")
  @UseGuards(AuthGuard)
  async myEarnings(
    @Req() req: AuthedRequest,
    @Query("range") range?: string,
    @Query("date") date?: string,
    @Query("month") month?: string,
    @Query("from") from?: string,
    @Query("to") to?: string,
  ) {
    const store = await import("../common/live-session-store");
    let resolved: EarningsRange;

    if (from !== undefined || to !== undefined) {
      // 任意毫秒区间：优先于 range；两端都必须是有限数字且 to > from
      const f = Number(from);
      const t = Number(to);
      if (!from || !to || !Number.isFinite(f) || !Number.isFinite(t) || t <= f) {
        throw new BizException(ErrorCode.INVALID_AMOUNT, "时间范围不合法");
      }
      resolved = {
        from: f,
        to: t,
        label: `${store.shanghaiDateKey(f)} ~ ${store.shanghaiDateKey(t - 1)}`,
      };
    } else if (!range || range === "today" || range === "yesterday" || range === "month" || range === "lastMonth") {
      const preset: "today" | "yesterday" | "month" | "lastMonth" =
        range === "yesterday" || range === "month" || range === "lastMonth" ? range : "today";
      resolved = store.earningsPresetRange(preset);
    } else if (range === "custom") {
      if (date && month) {
        throw new BizException(ErrorCode.INVALID_AMOUNT, "自定义范围只能选一天或一个月");
      }
      const custom = date
        ? store.earningsDayRange(date)
        : month
          ? store.earningsMonthRange(month)
          : null;
      if (!custom) {
        throw new BizException(ErrorCode.INVALID_AMOUNT, "日期格式应为 YYYY-MM-DD 或 YYYY-MM");
      }
      resolved = custom;
    } else {
      throw new BizException(ErrorCode.INVALID_AMOUNT, "不支持的时间范围");
    }

    return store.summarizeLiveEarnings(req.user!.sub, resolved);
  }

  /**
   * 按需转推（旧版客户端还在调）：观众打开导入频道时触发——服务端确保 ffmpeg 转推在跑，
   * 返回平台自己的 HLS 播放地址。已在转推的房间直接复用（返回同一地址）。
   * 新版客户端不用调：/room/get 已经直接给服务器转推出来的地址，并顺手把转推拉起来。
   * 游客也能调，但只能看已经确认在播的频道。
   */
  @Post("play-redirect")
  @UseGuards(OptionalAuthGuard)
  async playRedirect(@Req() req: AuthedRequest, @Body() body: { roomId: string }) {
    if (!body?.roomId) throw new BizException(ErrorCode.INVALID_AMOUNT, "缺少 roomId");
    return this.onDemand.ensurePull(String(body.roomId), { guest: !req.user?.sub });
  }

  /**
   * 直播封面：一场直播截好的那张（读文件，不起 ffmpeg）；还没截好就现截一张，
   * 现截不出来回 404（前端显示占位图，下一次轮询再拿）。
   */
  @Get("thumbnail")
  async thumbnail(@Req() req: AuthedRequest, @Query("roomId") roomId: string, @Res() res: Response) {
    try {
      let file = await this.thumbs.resolve(roomId);
      if (!file) {
        // 现截要起 ffmpeg：按来源 IP 限流（30 次/分），防止循环换 roomId 打成 CPU DoS。
        // 已经截好的封面走不到这里，不受这个限制。
        // 按真实客户端 IP 算（开了 TRUST_PROXY 时取 X-Forwarded-For）：部署在反向代理后面时直接取连接的对端地址，
        // 拿到的是代理自己的地址——所有用户共用一个额度，人一多谁的封面都截不出来
        const { assertRateLimit, clientIp } = await import("../common/rate-limit");
        await assertRateLimit(`thumb:${clientIp(req)}`, 30, 60, "封面请求过于频繁，请稍后再试");
        file = await this.thumbs.resolve(roomId, 4000);
      }
      if (!file) return res.status(404).end();
      res.setHeader("Content-Type", "image/jpeg");
      await new Promise<void>((resolve, reject) => {
        // 浏览器缓存 30 秒（带 ETag，过期后重新验证是 304）：广场每 20 秒轮询一轮，不用每张都重新下载
        res.sendFile(file, { maxAge: 30_000 }, (err) => (err ? reject(err) : resolve()));
      });
    } catch {
      if (!res.headersSent) res.status(404).end();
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
    const room = await this.rooms.get(roomId, { userId: req.user?.sub, guestId }, password);
    // 导入频道：观众看服务器转推出来的流。转推是常驻的，这里只是兜底确保它在跑
    // （没起来就拉起来；拉不起来也不影响进房，播放器会自己等到有画面）。
    if (room.restream) {
      void this.onDemand
        .ensurePull(roomId, { guest: !req.user?.sub })
        .catch(() => undefined);
    }
    return room;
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
   * 直播广场（用户拍板：没有「全部」，只有一行细分标签）。
   * 返回 { rooms, hasMore:false, tags, tag }：
   *   rooms  自己开播的（在播，按人气）在前 + 当前标签下「广场池」里的导入直播间（最多 50 个，坏了自动补位）
   *   tags   标签行，只列广场池里有房间的标签，房间多的在前
   *   tag    这次实际选中的标签 id（没传 tag 时服务端选第一个）
   * 旧版客户端还会传 tab / page / pageSize：tab 仅用来区分「只看自己开播的 / 只看导入的」，分页参数不再起作用。
   * 搜索走 /room/list?q=（本接口不含 q 参数）。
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
      tag,
      ...(page ? { page: Number(page) } : {}),
      ...(pageSize ? { pageSize: Number(pageSize) } : {}),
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
  async viewers(@Query("roomId") roomId: string) {
    const result = await this.rooms.onlineViewers(roomId);
    if (await isUserSocialEnabled()) return result;
    // 社交关闭：不暴露在线观众身份，只保留人数（心跳的 viewerCount 照常）
    return { users: [], guestCount: result.guestCount };
  }

  @Post("follow")
  @UseGuards(AuthGuard)
  async follow(@Req() req: AuthedRequest, @Body() body: { targetUserId: string }) {
    await requireUserSocial();
    return this.rooms.follow(req.user!.sub, body.targetUserId);
  }

  @Post("unfollow")
  @UseGuards(AuthGuard)
  async unfollow(@Req() req: AuthedRequest, @Body() body: { targetUserId: string }) {
    await requireUserSocial();
    return this.rooms.unfollow(req.user!.sub, body.targetUserId);
  }

  @Get("follow-status")
  @UseGuards(OptionalAuthGuard)
  async followStatus(@Req() req: AuthedRequest, @Query("targetUserId") targetUserId: string) {
    await requireUserSocial();
    return this.rooms.followStatus(req.user?.sub, targetUserId);
  }

  @Get("following")
  @UseGuards(AuthGuard)
  async following(@Req() req: AuthedRequest) {
    await requireUserSocial();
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
