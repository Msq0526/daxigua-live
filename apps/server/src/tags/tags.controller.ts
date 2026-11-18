import { Body, Controller, Delete, Get, Post, Put, Req, UseGuards } from "@nestjs/common";
import { ErrorCode } from "@starlive/shared";
import { writeAdminAuditLog } from "../common/audit";
import { BizException } from "../common/errors";
import { AuthGuard, RequireAdminGuard, type AuthedRequest } from "../common/guards";
import {
  BUILTIN_TAG_NAMES,
  createTag,
  deleteTag,
  getTagByName,
  getTagById,
  listTags,
  renameTag,
} from "./tag-store";

/** 校验并清洗标签名：1~64 字、去首尾空白 */
function validTagName(raw: unknown): string {
  const name = String(raw ?? "").trim();
  if (!name || name.length > 64) {
    throw new BizException(ErrorCode.INVALID_AMOUNT, "标签名必填且 ≤64 字");
  }
  return name;
}

/** 标签后台管理（admin 内容源页「🏷 标签管理」区块）：CRUD 全部管理员鉴权 */
@Controller("admin/tags")
@UseGuards(RequireAdminGuard)
export class AdminTagsController {
  /** 标签列表（附内置标记，前端据此禁用内置标签的删除/改名按钮） */
  @Get("list")
  async list() {
    const rows = await listTags();
    return rows.map((t) => ({ ...t, builtin: BUILTIN_TAG_NAMES.includes(t.name) }));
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

  @Put("rename")
  async rename(@Req() req: AuthedRequest, @Body() body: { id?: string; name?: string }) {
    const id = String(body?.id ?? "").trim();
    if (!id) throw new BizException(ErrorCode.INVALID_AMOUNT, "缺少 id");
    const cur = await getTagById(id);
    if (!cur) throw new BizException(ErrorCode.NOT_FOUND, "标签不存在", 404);
    if (BUILTIN_TAG_NAMES.includes(cur.name)) {
      throw new BizException(ErrorCode.FORBIDDEN, "内置标签不可改名", 403);
    }
    const name = validTagName(body?.name);
    if (name !== cur.name && (await getTagByName(name))) {
      throw new BizException(ErrorCode.CONFLICT, "标签名已存在", 409);
    }
    const row = await renameTag(id, name);
    await writeAdminAuditLog("tags.rename", req.user!.sub, { id, name: row!.name });
    return row;
  }

  /** 删除标签：级联删 content_tags 映射（映射随标签消失，内容本体不受影响） */
  @Delete("delete")
  async remove(@Req() req: AuthedRequest, @Body() body: { id?: string }) {
    const id = String(body?.id ?? "").trim();
    if (!id) throw new BizException(ErrorCode.INVALID_AMOUNT, "缺少 id");
    const cur = await getTagById(id);
    if (!cur) throw new BizException(ErrorCode.NOT_FOUND, "标签不存在", 404);
    if (BUILTIN_TAG_NAMES.includes(cur.name)) {
      throw new BizException(ErrorCode.FORBIDDEN, "内置标签不可删除", 403);
    }
    await deleteTag(id);
    await writeAdminAuditLog("tags.delete", req.user!.sub, { id, name: cur.name });
    return { ok: true };
  }
}

/** 前台标签列表（登录即可见，影视页/广场筛选 chips 数据源） */
@Controller("tags")
export class TagsController {
  @Get("list")
  @UseGuards(AuthGuard)
  list() {
    return listTags();
  }
}

