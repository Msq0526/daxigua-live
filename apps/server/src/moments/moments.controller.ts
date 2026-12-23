import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Post,
  Query,
  Req,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from "@nestjs/common";
import { FileInterceptor } from "@nestjs/platform-express";
import type { CanActivate } from "@nestjs/common";
import { Injectable } from "@nestjs/common";
import { ErrorCode, Keys } from "@starlive/shared";
import { BizException } from "../common/errors";
import {
  AdminPerm,
  AdminPermGuard,
  AuthGuard,
  RequireAdminGuard,
  type AuthedRequest,
} from "../common/guards";
import { redis } from "../common/redis";
import { siteBaseForRequest } from "../common/site-base";
import { MAX_IMAGE_SIZE, MomentsService } from "./moments.service";

type UploadFile = { mimetype?: string; size?: number; buffer?: Buffer };

/** 后台「功能开关 → 瓜友圈」关掉时，用户端所有瓜友圈接口直接拒绝（管理员审核接口不受影响） */
@Injectable()
export class MomentsEnabledGuard implements CanActivate {
  async canActivate(): Promise<boolean> {
    try {
      const v = await redis().hget(Keys.systemFeatures, "momentsEnabled");
      if (v === "false" || v === "0") {
        throw new BizException(ErrorCode.FORBIDDEN, "瓜友圈暂未开放", 403);
      }
    } catch (e) {
      if (e instanceof BizException) throw e;
    }
    return true;
  }
}

/** 用户端瓜友圈（全部要求登录；瓜友圈开放开关见 MomentsEnabledGuard） */
@Controller("moments")
@UseGuards(AuthGuard, MomentsEnabledGuard)
export class MomentsController {
  constructor(private readonly moments: MomentsService) {}

  /** 上传配图（multipart field=file，单张 ≤ 8MB） */
  @Post("images")
  @UseInterceptors(FileInterceptor("file", { limits: { fileSize: MAX_IMAGE_SIZE } }))
  uploadImage(@Req() req: AuthedRequest, @UploadedFile() file: UploadFile | undefined) {
    return this.moments.uploadImage(file, req.user!.sub);
  }

  /** 已通过审核的公开动态流 */
  @Get("feed")
  async feed(
    @Req() req: AuthedRequest,
    @Query("page") page?: string,
    @Query("pageSize") pageSize?: string,
  ) {
    const base = await siteBaseForRequest(req);
    return this.moments.feed(req.user!.sub, Number(page ?? 1), Number(pageSize ?? 20), base);
  }

  /** 我的动态（含待审核 / 已拒绝） */
  @Get("mine")
  async mine(
    @Req() req: AuthedRequest,
    @Query("page") page?: string,
    @Query("pageSize") pageSize?: string,
  ) {
    const base = await siteBaseForRequest(req);
    return this.moments.myPosts(req.user!.sub, Number(page ?? 1), Number(pageSize ?? 20), base);
  }

  /** 发布动态（先进入待审核，人工通过后才公开显示） */
  @Post("posts")
  async createPost(
    @Req() req: AuthedRequest,
    @Body() body: { title?: unknown; content?: unknown; images?: unknown },
  ) {
    const base = await siteBaseForRequest(req);
    return this.moments.createPost(req.user!.sub, body ?? {}, base);
  }

  @Delete("posts/:id")
  deletePost(@Req() req: AuthedRequest, @Param("id") id: string) {
    return this.moments.deleteOwnPost(req.user!.sub, id);
  }

  @Post("posts/:id/like")
  toggleLike(@Req() req: AuthedRequest, @Param("id") id: string) {
    return this.moments.toggleLike(req.user!.sub, id);
  }

  @Post("posts/:id/report")
  reportPost(
    @Req() req: AuthedRequest,
    @Param("id") id: string,
    @Body() body: { reason?: unknown },
  ) {
    return this.moments.report(req.user!.sub, { postId: id }, body?.reason);
  }

  @Get("posts/:id/comments")
  comments(
    @Req() req: AuthedRequest,
    @Param("id") id: string,
    @Query("page") page?: string,
    @Query("pageSize") pageSize?: string,
  ) {
    return this.moments.listComments(
      req.user!.sub,
      id,
      Number(page ?? 1),
      Number(pageSize ?? 50),
    );
  }

  @Post("posts/:id/comments")
  addComment(
    @Req() req: AuthedRequest,
    @Param("id") id: string,
    @Body() body: { content?: unknown },
  ) {
    return this.moments.addComment(req.user!.sub, id, body ?? {});
  }

  @Delete("comments/:id")
  deleteComment(@Req() req: AuthedRequest, @Param("id") id: string) {
    return this.moments.deleteOwnComment(req.user!.sub, id);
  }

  @Post("comments/:id/report")
  reportComment(
    @Req() req: AuthedRequest,
    @Param("id") id: string,
    @Body() body: { reason?: unknown },
  ) {
    return this.moments.report(req.user!.sub, { commentId: id }, body?.reason);
  }
}

/** 后台瓜友圈内容治理（权限 moderation.moments；moderation.* / 超管自动覆盖） */
@Controller("admin/moments")
@UseGuards(RequireAdminGuard, AdminPermGuard)
export class MomentsAdminController {
  constructor(private readonly moments: MomentsService) {}

  @Get("posts")
  @AdminPerm("moderation.moments")
  async posts(
    @Req() req: AuthedRequest,
    @Query("status") status?: string,
    @Query("page") page?: string,
    @Query("pageSize") pageSize?: string,
  ) {
    const base = await siteBaseForRequest(req);
    return this.moments.adminListPosts(status, Number(page ?? 1), Number(pageSize ?? 20), base);
  }

  @Post("post-review")
  @AdminPerm("moderation.moments")
  reviewPost(
    @Req() req: AuthedRequest,
    @Body() body: { id?: string; action?: string; reason?: string },
  ) {
    return this.moments.adminReviewPost(
      req.user!.sub,
      body?.id ?? "",
      body?.action ?? "",
      body?.reason,
    );
  }

  @Post("post-delete")
  @AdminPerm("moderation.moments")
  deletePost(@Req() req: AuthedRequest, @Body() body: { id?: string }) {
    return this.moments.adminDeletePost(req.user!.sub, body?.id ?? "");
  }

  @Get("comments")
  @AdminPerm("moderation.moments")
  comments(
    @Query("status") status?: string,
    @Query("page") page?: string,
    @Query("pageSize") pageSize?: string,
  ) {
    return this.moments.adminListComments(status, Number(page ?? 1), Number(pageSize ?? 20));
  }

  @Post("comment-review")
  @AdminPerm("moderation.moments")
  reviewComment(
    @Req() req: AuthedRequest,
    @Body() body: { id?: string; action?: string; reason?: string },
  ) {
    return this.moments.adminReviewComment(
      req.user!.sub,
      body?.id ?? "",
      body?.action ?? "",
      body?.reason,
    );
  }

  @Post("comment-delete")
  @AdminPerm("moderation.moments")
  deleteComment(@Req() req: AuthedRequest, @Body() body: { id?: string }) {
    return this.moments.adminDeleteComment(req.user!.sub, body?.id ?? "");
  }

  @Get("reports")
  @AdminPerm("moderation.moments")
  async reports(@Req() req: AuthedRequest, @Query("status") status?: string) {
    const base = await siteBaseForRequest(req);
    return this.moments.adminListReports(status, base);
  }

  @Post("report-process")
  @AdminPerm("moderation.moments")
  processReport(
    @Req() req: AuthedRequest,
    @Body() body: { id?: string; action?: string; deleteContent?: boolean },
  ) {
    return this.moments.adminProcessReport(
      req.user!.sub,
      body?.id ?? "",
      body?.action ?? "",
      body?.deleteContent === true,
    );
  }
}
