import { Body, Controller, Delete, Get, Param, Post, Put, Query, Req, UseGuards } from "@nestjs/common";
import { ErrorCode } from "@starlive/shared";
import { AuthGuard, type AuthedRequest } from "../common/guards";
import { BizException } from "../common/errors";
import { assertRateLimit } from "../common/rate-limit";
import { ExternalService } from "./external.service";

/** 管理员判定（走 resolveAdmin，不硬编码用户名） */
async function requireSuperAdmin(userId: string): Promise<void> {
  const { resolveAdmin } = await import("../common/admin");
  const admin = await resolveAdmin(userId).catch(() => null);
  if (!admin) {
    throw new BizException(ErrorCode.FORBIDDEN, "仅管理员可执行该操作", 403);
  }
}

@Controller("external")
export class ExternalController {
  constructor(private readonly external: ExternalService) {}

  /** 解析源地址：支持 B站房间号/链接 → 返回真实可播 m3u8（预览用）；普通 URL 原样返回 */
  @Post("resolve")
  @UseGuards(AuthGuard)
  async resolve(@Req() req: AuthedRequest, @Body() body: { sourceUrl?: string }) {
    await assertRateLimit(`ext-resolve:${req.user!.sub}`, 30, 60, "操作太频繁，请稍后再试");
    const { hasPerm } = await import("../common/user-perms");
    if (!(await hasPerm(req.user!.sub, "external_source"))) {
      throw new BizException(ErrorCode.FORBIDDEN, "暂无添加免费直播源权限，请联系管理员", 403);
    }
    const raw = (body?.sourceUrl ?? "").trim();
    if (!raw) throw new BizException(ErrorCode.INVALID_AMOUNT, "请输入源地址");
    const { normalizeSourceUrl } = await import("./stream-resolver");
    const { probePlayable } = await import("../rooms/room-health.service");
    const normalized = await normalizeSourceUrl(raw);
    const reachable = await probePlayable(normalized.sourceUrl, 8000);
    return {
      ...normalized,
      reachable,
      message: reachable
        ? normalized.platform
          ? "平台源解析成功，源可达"
          : "源可达"
        : "源不可达（可能未开播或地址失效）",
    };
  }

  /** 添加免费直播源（需 external_source 权限，管理员恒可）：服务端自动创建观看房间并拉流 */
  @Post("sources")
  @UseGuards(AuthGuard)
  async create(
    @Req() req: AuthedRequest,
    @Body() body: { name: string; sourceUrl: string; consent?: boolean; tagIds?: string[] },
  ) {
    await assertRateLimit(`ext-create:${req.user!.sub}`, 10, 60, "操作太频繁，请稍后再试");
    // 权限收口：无 external_source 权限禁止添加免费直播源
    const { hasPerm } = await import("../common/user-perms");
    if (!(await hasPerm(req.user!.sub, "external_source"))) {
      throw new BizException(ErrorCode.FORBIDDEN, "暂无添加免费直播源权限，请联系管理员", 403);
    }
    return this.external.create(req.user!.sub, body);
  }

  /** 全量源列表（admin 内容源管理页）：附对应房间与状态 */
  @Get("sources")
  @UseGuards(AuthGuard)
  async listAll(@Req() req: AuthedRequest) {
    await requireSuperAdmin(req.user!.sub);
    return this.external.listAll();
  }

  /** 房间已添加的外部源列表（兼容旧调用方）：仅房主或管理员可见，否则 403 */
  @Get("sources/by-room")
  @UseGuards(AuthGuard)
  async listByRoom(@Req() req: AuthedRequest, @Query("roomId") roomId: string) {
    const rid = String(roomId ?? "").trim();
    const room = await (async () => {
      const { getRoom } = await import("../common/room-store");
      return getRoom(rid).catch(() => null);
    })();
    if (!room) throw new BizException(ErrorCode.NOT_FOUND, "房间不存在", 404);
    // 归属校验：房主或 admin 才能看该房间的源列表（否则泄露播放地址/源配置）
    if (room.ownerId !== req.user!.sub) {
      await requireSuperAdmin(req.user!.sub);
    }
    return this.external.list(rid);
  }

  /** 停止拉流（仅创建者或管理员）：房间同步置 idle */
  @Post("sources/stop")
  @UseGuards(AuthGuard)
  async stop(@Req() req: AuthedRequest, @Body() body: { id: string }) {
    await assertRateLimit(`ext-stop:${req.user!.sub}`, 20, 60, "操作太频繁，请稍后再试");
    return this.external.stop(body.id, req.user!.sub);
  }

  /** 编辑直播源（仅创建者或管理员）：名称→房间标题，地址→停止旧拉流+更新+重新拉起 */
  @Put("sources")
  @UseGuards(AuthGuard)
  async update(
    @Req() req: AuthedRequest,
    @Body() body: { id: string; name?: string; sourceUrl?: string; tagIds?: string[] },
  ) {
    await assertRateLimit(`ext-update:${req.user!.sub}`, 20, 60, "操作太频繁，请稍后再试");
    return this.external.update(body.id, req.user!.sub, {
      name: body.name,
      sourceUrl: body.sourceUrl,
      tagIds: body.tagIds,
    });
  }

  /** 删除直播源（仅创建者或管理员）：kill ffmpeg + 删 redirect 房 + 删源行 + 审计 */
  @Delete("sources")
  @UseGuards(AuthGuard)
  async remove(@Req() req: AuthedRequest, @Body() body: { id: string }) {
    await assertRateLimit(`ext-remove:${req.user!.sub}`, 20, 60, "操作太频繁，请稍后再试");
    return this.external.remove(body.id, req.user!.sub);
  }

  /** 批量删除直播源（仅创建者或管理员）：body {ids:[]}，不存在/已删的 id 跳过，审计一条 */
  @Delete("sources/batch")
  @UseGuards(AuthGuard)
  async removeBatch(@Req() req: AuthedRequest, @Body() body: { ids: string[] }) {
    await assertRateLimit(`ext-remove:${req.user!.sub}`, 20, 60, "操作太频繁，请稍后再试");
    return this.external.removeBatch(Array.isArray(body?.ids) ? body.ids : [], req.user!.sub);
  }

  /**
   * 一键遍历自动接入（多平台）：发现在线直播间 → 逐房间自动建源/建房/建标签/自动推流。
   * platform ∈ huya | douyu | douyin | bili（旧 /bili/* 路径保留兼容，语义不变）。
   * 后台任务执行（不阻塞），立即返回 {taskId}，前端轮询 /[platform]/auto-import/status?taskId= 拿进度。
   * 抖音：无公开列表接口（风控），触发即返回明确 error，前端转批量直链降级 UI。
   * 守卫：登录 + external_source 权限（与添加源一致）。
   */
  @Post(":platform/auto-import")
  @UseGuards(AuthGuard)
  async autoImport(
    @Req() req: AuthedRequest,
    @Param("platform") platform: string,
    @Body() body: { pages?: number; concurrency?: number },
  ) {
    await assertRateLimit(`ext-auto-import:${req.user!.sub}`, 3, 60, "操作太频繁，请稍后再试");
    const { hasPerm } = await import("../common/user-perms");
    if (!(await hasPerm(req.user!.sub, "external_source"))) {
      throw new BizException(ErrorCode.FORBIDDEN, "暂无添加免费直播源权限，请联系管理员", 403);
    }
    const { isImportPlatform, IMPORT_PLATFORMS } = await import("./import-platforms");
    if (!isImportPlatform(platform)) {
      throw new BizException(ErrorCode.INVALID_AMOUNT, "不支持的平台（huya|douyu|douyin|bili）", 404);
    }
    const pages = Number(body?.pages);
    const concurrency = Number(body?.concurrency);
    return this.external.startAutoImport(platform, req.user!.sub, {
      // B站推荐列表默认 10 页（每页约 12 个）；虎牙/斗鱼列表 120/页默认 1 页
      pages: Number.isFinite(pages) && pages > 0 ? Math.min(pages, 50) : undefined,
      concurrency: Number.isFinite(concurrency) && concurrency > 0 ? Math.min(concurrency, 10) : undefined,
    });
  }

  /** 一键遍历进度轮询：{taskId} 未知 → 404；内存 miss 回落 Redis 快照（重启后仍可查最近任务） */
  @Get(":platform/auto-import/status")
  @UseGuards(AuthGuard)
  async autoImportStatus(
    @Req() req: AuthedRequest,
    @Param("platform") platform: string,
    @Query("taskId") taskId: string,
  ) {
    await assertRateLimit(`ext-auto-import-status:${req.user!.sub}`, 60, 60, "操作太频繁，请稍后再试");
    const { hasPerm } = await import("../common/user-perms");
    if (!(await hasPerm(req.user!.sub, "external_source"))) {
      throw new BizException(ErrorCode.FORBIDDEN, "暂无添加免费直播源权限，请联系管理员", 403);
    }
    const { isImportPlatform } = await import("./import-platforms");
    if (!isImportPlatform(platform)) {
      throw new BizException(ErrorCode.INVALID_AMOUNT, "不支持的平台（huya|douyu|douyin|bili）", 404);
    }
    const id = String(taskId ?? "").trim();
    const progress = this.external.getAutoImportStatus(id) ?? (await this.external.getLastAutoImportById(id));
    if (!progress) {
      throw new BizException(ErrorCode.NOT_FOUND, "任务不存在或已过期", 404);
    }
    return progress;
  }

  /**
   * 最近一次一键遍历任务（按平台独立快照）+ 当前已接入源统计：
   * 重新打开页面时恢复展示（任务是否完成/成功多少），无需记住 taskId。
   */
  @Get(":platform/auto-import/last")
  @UseGuards(AuthGuard)
  async autoImportLast(
    @Req() req: AuthedRequest,
    @Param("platform") platform: string,
  ) {
    await assertRateLimit(`ext-auto-import-last:${req.user!.sub}`, 30, 60, "操作太频繁，请稍后再试");
    const { hasPerm } = await import("../common/user-perms");
    if (!(await hasPerm(req.user!.sub, "external_source"))) {
      throw new BizException(ErrorCode.FORBIDDEN, "暂无添加免费直播源权限，请联系管理员", 403);
    }
    const { isImportPlatform } = await import("./import-platforms");
    if (!isImportPlatform(platform)) {
      throw new BizException(ErrorCode.INVALID_AMOUNT, "不支持的平台（huya|douyu|douyin|bili）", 404);
    }
    const last = await this.external.getLastAutoImport(platform);
    const stats = await this.external.getBiliImportStats();
    return { last, stats };
  }

  /**
   * 抖音批量直链接入（降级方案）：抖音无公开列表接口（风控），
   * 前端粘贴直链列表（每行一个 https://live.douyin.com/{房间号}）→ 本接口解析。
   * 复用 auto-import 后台任务协议：立即返回 {taskId}，进度走 /douyin/auto-import/status。
   */
  @Post("douyin/auto-import/batch-add")
  @UseGuards(AuthGuard)
  async douyinBatchAdd(@Req() req: AuthedRequest, @Body() body: { urls?: string[] }) {
    await assertRateLimit(`ext-auto-import:${req.user!.sub}`, 3, 60, "操作太频繁，请稍后再试");
    const { hasPerm } = await import("../common/user-perms");
    if (!(await hasPerm(req.user!.sub, "external_source"))) {
      throw new BizException(ErrorCode.FORBIDDEN, "暂无添加免费直播源权限，请联系管理员", 403);
    }
    const urls = Array.isArray(body?.urls) ? body.urls.map((u) => String(u ?? "").trim()).filter(Boolean) : [];
    if (urls.length === 0) {
      throw new BizException(ErrorCode.INVALID_AMOUNT, "请提供抖音直播间直链列表（urls）");
    }
    if (urls.length > 50) {
      throw new BizException(ErrorCode.INVALID_AMOUNT, "单批最多 50 个直链，请分批提交");
    }
    return this.external.startDouyinBatchImport(req.user!.sub, urls);
  }

  /* -------- 旧 B站路径兼容（语义 = /bili/auto-import*，保留以免前端旧部署失效） -------- */

  /** @deprecated 用 POST /external/:platform/auto-import */
  @Post("bili/auto-import")
  @UseGuards(AuthGuard)
  async autoImportBili(@Req() req: AuthedRequest, @Body() body: { pages?: number; concurrency?: number }) {
    return this.autoImport(req, "bili", body);
  }

  /** @deprecated 用 GET /external/:platform/auto-import/status */
  @Get("bili/auto-import/status")
  @UseGuards(AuthGuard)
  async autoImportBiliStatus(@Req() req: AuthedRequest, @Query("taskId") taskId: string) {
    return this.autoImportStatus(req, "bili", taskId);
  }

  /** @deprecated 用 GET /external/:platform/auto-import/last */
  @Get("bili/auto-import/last")
  @UseGuards(AuthGuard)
  async autoImportBiliLast(@Req() req: AuthedRequest) {
    return this.autoImportLast(req, "bili");
  }
}
