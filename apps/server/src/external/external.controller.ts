import { Body, Controller, Delete, Get, Post, Put, Query, Req, UseGuards } from "@nestjs/common";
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

  /** 房间已添加的外部源列表（兼容旧调用方） */
  @Get("sources/by-room")
  @UseGuards(AuthGuard)
  listByRoom(@Query("roomId") roomId: string) {
    return this.external.list(roomId ?? "");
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
}
