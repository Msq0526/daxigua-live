import { Body, Controller, Delete, Get, Param, Post, Put, Query, Req, UseGuards } from "@nestjs/common";
import { ErrorCode, Keys } from "@starlive/shared";
import { writeAdminAuditLog } from "../common/audit";
import { AuthGuard, RequireAdminGuard, type AuthedRequest, AdminPerm, AdminPermGuard } from "../common/guards";
import { BizException } from "../common/errors";
import { redis } from "../common/redis";
import { probePlayable } from "../rooms/room-health.service";
import { siteBaseForRequest } from "../common/site-base";
import { VipService } from "../vip/vip.service";
import {
  createVodSource,
  deleteVodSource,
  getVodSource,
  incrVodPlayCount,
  listHotVodCards,
  listUntaggedVodCards,
  listVodCards,
  listVodCardsByTag,
  listVodLinkSources,
  listVodTags,
  updateVodSource,
  type VodSourceInput,
  VOD_UNTAGGED_TAG_ID,
} from "./vod-store";
import { listContentTagsBatch } from "../tags/tag-store";
import { VodUploadService } from "../vod-upload/vod-upload.service";
import { LOCAL_URL_PREFIX } from "../vod-upload/vod-upload.util";

/** 管理端影视源 CRUD（管理员鉴权；url 仅管理员可见） */
@Controller("admin/vod")
@UseGuards(RequireAdminGuard, AdminPermGuard)
export class AdminVodController {
  @Get("list")
  @AdminPerm("content.read")
  async list() {
    // 管理列表附 tagIds（编辑表单回显所属标签；管理端可见，前台卡片投影仍不带）。
    // 后台上传的视频不在这里（由「视频库」管理），否则直链表单会把它的播放地址覆盖掉
    const rows = await listVodLinkSources();
    const tagMap = await listContentTagsBatch("vod", rows.map((r) => r.id));
    return rows.map((r) => ({ ...r, tagIds: tagMap.get(r.id) ?? [] }));
  }

  @Post("create")
  @AdminPerm("content.write")
  async create(@Req() req: AuthedRequest, @Body() body: VodSourceInput) {
    const input = validate(body);
    // 添加前预检（用户核心需求）：点播直链不可达 → 拒绝创建（http/https 才有探测意义，
    // rtmp(s) 播放器走流媒体协议、HTTP 探测不通属正常，跳过预检）
    if (/^https?:\/\//i.test(input.url)) {
      const reachable = await probePlayable(input.url, 8000);
      if (!reachable) {
        throw new BizException(ErrorCode.INVALID_AMOUNT, "源无法访问，已取消添加");
      }
    }
    const row = await createVodSource(input);
    await writeAdminAuditLog("vod.create", req.user!.sub, { id: row.id, name: row.name });
    return row;
  }

  @Put("update")
  @AdminPerm("content.write")
  async update(
    @Req() req: AuthedRequest,
    @Body() body: Partial<VodSourceInput> & { id?: string },
  ) {
    const id = requireId(body.id);
    await assertLinkSource(id);
    const row = await updateVodSource(id, body);
    if (!row) throw new BizException(ErrorCode.NOT_FOUND, "影视源不存在");
    await writeAdminAuditLog("vod.update", req.user!.sub, { id: row.id, name: row.name });
    return row;
  }

  @Delete("delete")
  @AdminPerm("content.write")
  async remove(@Req() req: AuthedRequest, @Body() body: { id?: string }) {
    const id = requireId(body.id);
    await assertLinkSource(id);
    const ok = await deleteVodSource(id);
    if (!ok) throw new BizException(ErrorCode.NOT_FOUND, "影视源不存在");
    await writeAdminAuditLog("vod.delete", req.user!.sub, { id });
    return { ok: true };
  }
}

/** 用户端影视点播（登录可见卡片；会员才能拿播放地址） */
@Controller("vod")
export class VodController {
  constructor(
    private readonly vip: VipService,
    private readonly uploads: VodUploadService,
  ) {}

  /**
   * 影视库对用户开没开（后台「功能开关 → 影视库」，默认关）。
   * 关着时公开的影视接口一律 403——旧版 App / 网页就算还留着影视页，也拿不到内容；后台的管理接口不受影响。
   */
  private async assertVodEnabled(): Promise<void> {
    const on = await redis().hget(Keys.systemFeatures, "vodEnabled");
    if (on !== "true" && on !== "1") {
      throw new BizException(ErrorCode.FORBIDDEN, "影视库暂未开放", 403);
    }
  }

  /**
   * 影视列表（需登录）：只回 id/name/cover/category/sort/playCount，绝不返回 url；?tag= 按标签过滤
   * （tag=__untagged 是「未分类」：没打任何标签的视频）。
   * 上传视频的封面要补成完整地址，且按这次请求访问的主机拼：走备用域名进来的，封面才加载得了。
   */
  @Get("list")
  @UseGuards(AuthGuard)
  async list(@Req() req: AuthedRequest, @Query("tag") tag?: string) {
    await this.assertVodEnabled();
    const base = await siteBaseForRequest(req);
    const tagId = (tag ?? "").trim();
    if (!tagId) return listVodCards(base);
    if (tagId === VOD_UNTAGGED_TAG_ID) return listUntaggedVodCards(base);
    return listVodCardsByTag(tagId, base);
  }

  /** 影视页的标签行（需登录）：只列下面还有视频的标签，有没打标签的视频时带一个「未分类」 */
  @Get("tags")
  @UseGuards(AuthGuard)
  async tags() {
    await this.assertVodEnabled();
    return listVodTags();
  }

  /** 热门影视：按播放量 top100（登录可见卡片，url 仍不下发） */
  @Get("hot")
  @UseGuards(AuthGuard)
  async hot(@Req() req: AuthedRequest) {
    await this.assertVodEnabled();
    return listHotVodCards(100, await siteBaseForRequest(req));
  }

  /** 播放地址下发（需登录 + 会员，管理员巡查豁免）：url 只在此按需返回；成功下发计数 +1 */
  @Get(":id/play")
  @UseGuards(AuthGuard)
  async play(@Req() req: AuthedRequest, @Param("id") id: string) {
    // 管理员可以先用后台上传的视频自测：开了会员或是管理员时不拦，只拦普通用户（功能关着时管理员仍能预览）
    const { resolveAdmin } = await import("../common/admin");
    const a = await resolveAdmin(req.user!.sub);
    const isAdmin = a.isSuperAdmin || a.permissions.includes("*");
    if (!isAdmin) {
      await this.assertVodEnabled();
      // 会员才能看（与 vip.service 观看心跳的豁免口径一致）
      const active = await this.vip.isVipActive(req.user!.sub);
      if (!active) {
        throw new BizException(ErrorCode.FORBIDDEN, "开通会员后可观看", 403);
      }
    }
    const row = await getVodSource(id);
    if (!row) throw new BizException(ErrorCode.NOT_FOUND, "影片不存在");
    // 后台上传的视频：文件在本站，地址按需签发（带 12 小时有效的令牌）；还在处理中 / 失败的在这里提示。
    // 按这次请求访问的主机拼地址：用户走备用域名进来的，拿到的地址在他那里才打得开
    const playUrl = row.url.startsWith(LOCAL_URL_PREFIX)
      ? await this.uploads.signPlayUrl(id, String(req.user!.sub), await siteBaseForRequest(req))
      : row.url;
    await incrVodPlayCount(id);
    return { playUrl };
  };
}

/** 直链的编辑 / 删除只管直链：后台上传的视频在「视频库」里管理（直接在这里改会把它的播放地址覆盖掉） */
async function assertLinkSource(id: string): Promise<void> {
  const row = await getVodSource(id);
  if (row?.url.startsWith(LOCAL_URL_PREFIX)) {
    throw new BizException(ErrorCode.INVALID_AMOUNT, "本地上传的视频请在「内容源管理 → 视频库」里编辑或删除");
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
    tagIds: Array.isArray(input?.tagIds) ? input.tagIds : undefined,
  };
}
