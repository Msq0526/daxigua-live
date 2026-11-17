import { Body, Controller, Delete, Get, Param, Post, Put, Req, UseGuards } from "@nestjs/common";
import { ErrorCode } from "@starlive/shared";
import { writeAdminAuditLog } from "../common/audit";
import { AuthGuard, RequireAdminGuard, type AuthedRequest } from "../common/guards";
import { BizException } from "../common/errors";
import { VipService } from "../vip/vip.service";
import {
  createVodSource,
  deleteVodSource,
  getVodSource,
  incrVodPlayCount,
  listHotVodCards,
  listVodCards,
  listVodSources,
  updateVodSource,
  type VodSourceInput,
} from "./vod-store";

/** 管理端影视源 CRUD（管理员鉴权；url 仅管理员可见） */
@Controller("admin/vod")
@UseGuards(RequireAdminGuard)
export class AdminVodController {
  @Get("list")
  list() {
    return listVodSources();
  }

  @Post("create")
  async create(@Req() req: AuthedRequest, @Body() body: VodSourceInput) {
    const row = await createVodSource(validate(body));
    await writeAdminAuditLog("vod.create", req.user!.sub, { id: row.id, name: row.name });
    return row;
  }

  @Put("update")
  async update(
    @Req() req: AuthedRequest,
    @Body() body: Partial<VodSourceInput> & { id?: string },
  ) {
    const row = await updateVodSource(requireId(body.id), body);
    if (!row) throw new BizException(ErrorCode.NOT_FOUND, "影视源不存在");
    await writeAdminAuditLog("vod.update", req.user!.sub, { id: row.id, name: row.name });
    return row;
  }

  @Delete("delete")
  async remove(@Req() req: AuthedRequest, @Body() body: { id?: string }) {
    const ok = await deleteVodSource(requireId(body.id));
    if (!ok) throw new BizException(ErrorCode.NOT_FOUND, "影视源不存在");
    await writeAdminAuditLog("vod.delete", req.user!.sub, { id: body.id });
    return { ok: true };
  }
}

/** 用户端影视点播（登录可见卡片；会员才能拿播放地址） */
@Controller("vod")
export class VodController {
  constructor(private readonly vip: VipService) {}

  /** 影视列表（需登录）：只回 id/name/cover/category/sort/playCount，绝不返回 url */
  @Get("list")
  @UseGuards(AuthGuard)
  list() {
    return listVodCards();
  }

  /** 热门影视：按播放量 top100（登录可见卡片，url 仍不下发） */
  @Get("hot")
  @UseGuards(AuthGuard)
  hot() {
    return listHotVodCards(100);
  }

  /** 播放地址下发（需登录 + 会员）：url 只在此按需返回；成功下发计数 +1 */
  @Get(":id/play")
  @UseGuards(AuthGuard)
  async play(@Req() req: AuthedRequest, @Param("id") id: string) {
    const active = await this.vip.isVipActive(req.user!.sub);
    if (!active) {
      throw new BizException(ErrorCode.FORBIDDEN, "开通会员后可观看", 403);
    }
    const row = await getVodSource(id);
    if (!row) throw new BizException(ErrorCode.NOT_FOUND, "影片不存在");
    await incrVodPlayCount(id);
    return { playUrl: row.url };
  }
}

function requireId(id: string | undefined): string {
  const v = (id ?? "").trim();
  if (!v) throw new BizException(ErrorCode.INVALID_AMOUNT, "缺少 id");
  return v;
}

function validate(input: VodSourceInput): VodSourceInput {
  const name = (input?.name ?? "").trim();
  const url = (input?.url ?? "").trim();
  if (!name || name.length > 128) throw new BizException(ErrorCode.INVALID_AMOUNT, "名称必填且 ≤128 字");
  if (!/^(https?|rtmps?):\/\//i.test(url) || url.length > 512) {
    throw new BizException(ErrorCode.INVALID_AMOUNT, "地址必须以 http(s):// 或 rtmp(s):// 开头且 ≤512 字");
  }
  const cover = (input?.cover ?? "").trim() || null;
  if (cover && cover.length > 512) throw new BizException(ErrorCode.INVALID_AMOUNT, "封面地址过长");
  const category = (input?.category ?? "").trim() || "电视剧";
  if (category.length > 32) throw new BizException(ErrorCode.INVALID_AMOUNT, "分类过长");
  return {
    name,
    url,
    cover,
    category,
    sort: Math.floor(Number(input?.sort ?? 0)) || 0,
  };
}
