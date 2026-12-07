import { Body, Controller, Delete, Get, Post, Put, Req, UseGuards } from "@nestjs/common";
import { ErrorCode } from "@starlive/shared";
import { writeAdminAuditLog } from "../common/audit";
import { BizException } from "../common/errors";
import { AuthGuard, RequireAdminGuard, type AuthedRequest, AdminPerm, AdminPermGuard } from "../common/guards";
import { TagCleanupService } from "./tag-cleanup.service";
import {
  createTag,
  deleteTag,
  getTagByName,
  getTagById,
  listTags,
  mergeTagInto,
  normalizeTagName,
  reclassifyImportedRooms,
  renameTag,
  tagUsageCounts,
} from "./tag-store";

/** 校验并清洗标签名：1~64 字、去首尾空白、中间空白压成一个 */
function validTagName(raw: unknown): string {
  const name = normalizeTagName(raw);
  if (!name || name.length > 64) {
    throw new BizException(ErrorCode.INVALID_AMOUNT, "标签名必填且 ≤64 字");
  }
  return name;
}

/** 标签后台管理（admin 内容源页「🏷 标签管理」区块）：CRUD 全部管理员鉴权 */
@Controller("admin/tags")
@UseGuards(RequireAdminGuard, AdminPermGuard)
@AdminPerm("rooms.tags")
export class AdminTagsController {
  constructor(private readonly cleanupSvc: TagCleanupService) {}

  /** 标签列表（附每个标签下的直播间数 / 视频数；builtin 恒 false） */
  @Get("list")
  async list() {
    const [rows, counts] = await Promise.all([listTags(), tagUsageCounts()]);
    return rows.map((t) => ({
      ...t,
      builtin: false,
      rooms: counts.get(t.id)?.rooms ?? 0,
      vod: counts.get(t.id)?.vod ?? 0,
    }));
  }

  @Post("create")
  async create(@Req() req: AuthedRequest, @Body() body: { name?: string }) {
    const name = validTagName(body?.name);
    if (await getTagByName(name)) {
      throw new BizException(ErrorCode.CONFLICT, "标签名已存在", 409);
    }
    const row = await createTag(name);
    await writeAdminAuditLog("tags.create", req.user!.sub, { id: row.id, name: row.name });
    return row;
  }

  /**
   * 改名。改成一个已经存在的名字 = 合并：这个标签下的内容全部挂到那个标签上，然后删掉这个标签
   * （内容不会丢，两个标签合成一个）。返回里 merged=true 表示发生了合并。
   */
  @Put("rename")
  async rename(@Req() req: AuthedRequest, @Body() body: { id?: string; name?: string }) {
    const id = String(body?.id ?? "").trim();
    if (!id) throw new BizException(ErrorCode.INVALID_AMOUNT, "缺少 id");
    const cur = await getTagById(id);
    if (!cur) throw new BizException(ErrorCode.NOT_FOUND, "标签不存在", 404);
    const name = validTagName(body?.name);
    const existing = name === cur.name ? null : await getTagByName(name);
    if (!existing) {
      const row = await renameTag(id, name);
      await writeAdminAuditLog("tags.rename", req.user!.sub, { id, name: row!.name });
      return { ...row!, merged: false };
    }
    const merged = await mergeTagInto(id, existing.id);
    if (!merged) throw new BizException(ErrorCode.INVALID_AMOUNT, "不能合并到自身");
    await writeAdminAuditLog("tags.merge", req.user!.sub, {
      from: { id, name: cur.name },
      into: { id: existing.id, name: existing.name },
    });
    return { ...merged.to, merged: true };
  }

  /** 删除标签：级联删 content_tags 映射（映射随标签消失，内容本体不受影响） */
  @Delete("delete")
  async remove(@Req() req: AuthedRequest, @Body() body: { id?: string }) {
    const id = String(body?.id ?? "").trim();
    if (!id) throw new BizException(ErrorCode.INVALID_AMOUNT, "缺少 id");
    const cur = await getTagById(id);
    if (!cur) throw new BizException(ErrorCode.NOT_FOUND, "标签不存在", 404);
    await deleteTag(id);
    await writeAdminAuditLog("tags.delete", req.user!.sub, { id, name: cur.name });
    return { ok: true };
  }

  /** 立即清理空标签（没有直播间也没有视频的；创建不满一小时的不动） */
  @Post("cleanup")
  async cleanup(@Req() req: AuthedRequest) {
    const deleted = await this.cleanupSvc.cleanupNow();
    await writeAdminAuditLog("tags.cleanup", req.user!.sub, { deleted });
    return { deleted };
  }

  /** 导入的直播间按当前的自动归类规则重新打标签 */
  @Post("reclassify")
  async reclassify(@Req() req: AuthedRequest) {
    const r = await reclassifyImportedRooms();
    await writeAdminAuditLog("tags.reclassify", req.user!.sub, r);
    return r;
  }
}

/** 前台标签列表（登录即可见，影视页筛选 chips 的数据源；直播广场的标签行随 /room/plaza 一起返回） */
@Controller("tags")
export class TagsController {
  @Get("list")
  @UseGuards(AuthGuard)
  list() {
    return listTags();
  }
}
