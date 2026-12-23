import { Body, Controller, Get, Param, Post, Put, Query, Req, Res, UseGuards } from "@nestjs/common";
import type { Response } from "express";
import { ErrorCode } from "@starlive/shared";
import { writeAdminAuditLog } from "../common/audit";
import { BizException } from "../common/errors";
import {
  AdminPerm,
  AdminPermAny,
  AdminPermGuard,
  RequireAdminGuard,
  type AuthedRequest,
} from "../common/guards";
import { clientIp } from "../common/rate-limit";
import type { UploadActorContext } from "./vod-upload-audit";
import { VodUploadService, type InitUploadInput, type LocalImportInput } from "./vod-upload.service";

/** 管理操作人 + 请求 IP（best-effort；拿不到 IP 时为 null） */
function actorOf(req: AuthedRequest): UploadActorContext {
  let ip: string | null = null;
  try {
    ip = clientIp(req) || null;
    if (ip === "unknown") ip = null;
  } catch {
    ip = null;
  }
  return { actorId: req.user?.sub ? String(req.user.sub) : null, ip };
}

/**
 * 后台「视频库」：本地上传视频的分片上传与管理（权限 content.upload）。
 * 每一片是一个独立的请求，远低于反向代理的请求体上限，所以 Caddy / nginx 的 30MB 限制不用动。
 */
@Controller("admin/vod-upload")
@UseGuards(RequireAdminGuard, AdminPermGuard)
export class AdminVodUploadController {
  constructor(private readonly uploads: VodUploadService) {}

  /** 上限、分片大小、允许的格式、转换策略、磁盘剩余 */
  @Get("config")
  @AdminPerm("content.upload")
  config() {
    return this.uploads.settings();
  }

  /** 开始上传：返回上传 id、分片大小、已收到的分片（续传） */
  @Post("init")
  @AdminPerm("content.upload")
  init(@Req() req: AuthedRequest, @Body() body: InitUploadInput) {
    return this.uploads.init(body ?? {}, String(req.user!.sub), actorOf(req).ip);
  }

  /** 传一片：请求体就是这一片的二进制内容（application/octet-stream），服务端直接流式写盘 */
  @Put("chunk")
  @AdminPerm("content.upload")
  chunk(@Req() req: AuthedRequest, @Query("uploadId") uploadId?: string, @Query("index") index?: string) {
    return this.uploads.chunk(uploadId ?? "", Number(index), req);
  }

  @Get("status")
  @AdminPerm("content.upload")
  status(@Query("uploadId") id?: string) {
    return this.uploads.status(id ?? "");
  }

  /** 分片传齐：交给后台处理（合并 → 转换 → 入库），页面轮询 status */
  @Post("complete")
  @AdminPerm("content.upload")
  async complete(@Req() req: AuthedRequest, @Body() body: { id?: string }) {
    const r = await this.uploads.complete(body?.id ?? "", actorOf(req));
    await writeAdminAuditLog("vod.upload_complete", req.user!.sub, { id: r.id });
    return r;
  }

  @Post("abort")
  @AdminPerm("content.upload")
  async abort(@Req() req: AuthedRequest, @Body() body: { id?: string }) {
    const r = await this.uploads.abort(body?.id ?? "", actorOf(req));
    await writeAdminAuditLog("vod.upload_abort", req.user!.sub, { id: body?.id ?? "" });
    return r;
  }

  @Get("list")
  @AdminPerm("content.upload")
  list(
    @Query("status") status?: string,
    @Query("tag") tag?: string,
    @Query("category") category?: string,
    @Query("kw") kw?: string,
    @Query("uploader") uploader?: string,
    @Query("source") source?: string,
    @Query("page") page?: string,
    @Query("pageSize") pageSize?: string,
  ) {
    return this.uploads.list({
      status,
      tag,
      category,
      kw,
      uploader,
      source,
      page: Number(page),
      pageSize: Number(pageSize),
    });
  }

  /** 全局上传历史 / 审计事件（也用于单条视频时间线：传 uploadId）；有上传或审计权限都能看 */
  @Get("audit")
  @AdminPermAny("content.upload", "content.audit")
  audit(
    @Query("action") action?: string,
    @Query("actorId") actorId?: string,
    @Query("uploadId") uploadId?: string,
    @Query("kw") kw?: string,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("page") page?: string,
    @Query("pageSize") pageSize?: string,
  ) {
    return this.uploads.listAudit({
      action,
      actorId,
      uploadId,
      kw,
      from,
      to,
      page: Number(page),
      pageSize: Number(pageSize),
    });
  }

  /** 服务器本地导入目录浏览（只读根；相对路径） */
  @Get("local/list")
  @AdminPerm("content.upload")
  localList(@Query("path") path?: string) {
    return this.uploads.listLocal(path ?? "");
  }

  /** 服务器本地路径导入：勾选文件 / 整个子目录，异步复制 → 转码 → 入库 */
  @Post("local/import")
  @AdminPerm("content.upload")
  async localImport(@Req() req: AuthedRequest, @Body() body: LocalImportInput) {
    const r = await this.uploads.importLocal(body ?? {}, actorOf(req));
    await writeAdminAuditLog("vod.local_import", req.user!.sub, {
      queued: r.queued.length,
      skipped: r.skipped.length,
    });
    return r;
  }

  /** 扫描已入库视频的重复项（按本地文件 SHA-256 分组） */
  @Get("duplicates")
  @AdminPerm("content.upload")
  duplicates() {
    return this.uploads.scanDuplicates();
  }

  /** 清理重复视频：只删被选中的重复项，每组至少保留一条 */
  @Post("dedup-cleanup")
  @AdminPerm("content.upload")
  async dedupCleanup(@Req() req: AuthedRequest, @Body() body: { deleteIds?: string[] }) {
    const r = await this.uploads.deleteDuplicates(body?.deleteIds, actorOf(req));
    await writeAdminAuditLog("vod.upload_dedup_cleanup", req.user!.sub, {
      removed: r.removed,
      skipped: r.skipped.length,
    });
    return r;
  }

  @Post("update")
  @AdminPerm("content.upload")
  async update(
    @Req() req: AuthedRequest,
    @Body() body: { id?: string; title?: string; category?: string; sort?: number; tagIds?: string[] },
  ) {
    if (!body?.id) throw new BizException(ErrorCode.INVALID_AMOUNT, "缺少 id");
    const item = await this.uploads.update(body.id, body, actorOf(req));
    await writeAdminAuditLog("vod.upload_update", req.user!.sub, { id: item.id, name: item.title });
    return item;
  }

  @Post("delete")
  @AdminPerm("content.upload")
  async remove(@Req() req: AuthedRequest, @Body() body: { id?: string }) {
    if (!body?.id) throw new BizException(ErrorCode.INVALID_AMOUNT, "缺少 id");
    const r = await this.uploads.remove([body.id], actorOf(req), { batch: false });
    await writeAdminAuditLog("vod.upload_delete", req.user!.sub, { id: body.id });
    return r;
  }

  @Post("batch-delete")
  @AdminPerm("content.upload")
  async removeMany(@Req() req: AuthedRequest, @Body() body: { ids?: string[] }) {
    const r = await this.uploads.remove(body?.ids, actorOf(req), { batch: true });
    await writeAdminAuditLog("vod.upload_delete_batch", req.user!.sub, { ids: body?.ids ?? [], removed: r.removed });
    return r;
  }

  /** 处理失败的重试 */
  @Post("reprocess")
  @AdminPerm("content.upload")
  async reprocess(@Req() req: AuthedRequest, @Body() body: { id?: string }) {
    const r = await this.uploads.reprocess(body?.id ?? "", actorOf(req));
    await writeAdminAuditLog("vod.upload_reprocess", req.user!.sub, { id: r.id });
    return r;
  }
}

/**
 * 播放：地址形如 /api/vod-media/<影视id>/<令牌>/video.mp4（兼容旧版 /video），
 * 令牌 6~12 小时有效、绑定这一条视频；同一时间窗口内所有观众拿到同一个 URL，
 * 配合 public 缓存头让 CDN 跨用户缓存（扩展名方便 CDN 按静态视频规则识别）。
 * 不走登录态：网页播放器和 App 都不带请求头，凭据在地址里。sendFile 自带断点续传（Range），可以拖进度条。
 */
@Controller("vod-media")
export class VodMediaController {
  constructor(private readonly uploads: VodUploadService) {}

  @Get(":id/:token/:file")
  async video(
    @Param("id") id: string,
    @Param("token") token: string,
    @Param("file") file: string,
    @Res() res: Response,
  ) {
    if (!/^video(?:\.(?:mp4|webm))?$/.test(file)) {
      throw new BizException(ErrorCode.NOT_FOUND, "视频文件不存在", 404);
    }
    if (!(await this.uploads.verifyMediaToken(token, id))) {
      throw new BizException(ErrorCode.FORBIDDEN, "播放地址无效或已过期，请重新打开影片", 403);
    }
    const media = await this.uploads.resolveMediaFile(id);
    if (!media) throw new BizException(ErrorCode.NOT_FOUND, "视频文件不存在", 404);
    // no-transform：不让 gzip 中间件碰视频流；同一 URL 允许 CDN / 浏览器共享缓存一小时
    res.setHeader("Cache-Control", "public, max-age=3600, no-transform");
    sendMediaFile(res, media, "视频文件不存在");
  }
}

/** 封面图：公开（地址里只有上传 id，猜不到；列表本来就要登录才看得到） */
@Controller("vod-cover")
export class VodCoverController {
  constructor(private readonly uploads: VodUploadService) {}

  @Get(":id")
  async cover(@Param("id") id: string, @Res() res: Response) {
    const file = await this.uploads.resolveCoverFile(id);
    if (!file) throw new BizException(ErrorCode.NOT_FOUND, "封面不存在", 404);
    res.setHeader("Cache-Control", "public, max-age=86400");
    sendMediaFile(res, file, "封面不存在");
  }
}

/**
 * 把文件发出去。带了回调之后，express 会把发不出去的原因交给回调而不自己应答，
 * 所以要按真实原因回状态码：请求的范围超出文件长度是 416（播放器据此重新请求），其余一律 404。
 */
function sendMediaFile(res: Response, file: string, notFoundMessage: string): void {
  res.sendFile(file, (err) => {
    if (!err || res.headersSent) return;
    if ((err as { status?: unknown }).status === 416) {
      res.status(416).json({ code: ErrorCode.INVALID_AMOUNT, message: "range not satisfiable" });
      return;
    }
    res.status(404).json({ code: ErrorCode.NOT_FOUND, message: notFoundMessage });
  });
}
