import { Body, Controller, Post, Req, UploadedFiles, UseGuards, UseInterceptors } from "@nestjs/common";
import { FileFieldsInterceptor } from "@nestjs/platform-express";
import { writeAdminAuditLog } from "../common/audit";
import { RequireAdminGuard, type AuthedRequest, AdminPerm, AdminPermGuard } from "../common/guards";
import {
  CONTENT_IMPORT_LIMITS,
  ContentImportService,
  type ContentKindInput,
} from "./content-import.service";

/**
 * 统一内容导入（用户拍板：只留一个上传接口，直播源/点播源做好归类，走同一上传入口）。
 *
 * POST /api/content/import（RequireAdminGuard，multipart ≤20MB/文件，最多 4 个）
 * 字段：
 * - files[]（必填，1-4 个，支持 .txt/.json）
 * - name（选填，订阅名；缺省取首文件名去扩展名）
 * - kind（选填，'live'|'vod'|'auto'，缺省 'auto'）
 * - tagIds（选填，可重复字段或逗号分隔）
 *
 * 自动识别：.json → json-import 解析（存活过滤）；.txt → txt 解析（TVBox/m3u/纯URL）+ 内置探活。
 * kind 归类：auto 时按扩展名猜；url 级别判断直播流/点播。
 * 产物：①自动建订阅记录（name + local://首文件名，channelCount=导入数）
 *      ②全部频道走 ingestChannels 管道建房（房间归「精彩直播」；vod 类建点播内容不建房）
 *      ③绑 tagIds。
 */
@Controller("content")
export class ContentImportController {
  constructor(private readonly contentImport: ContentImportService) {}

  @Post("import")
  @AdminPerm("content.import")
  @UseGuards(RequireAdminGuard, AdminPermGuard)
  @UseInterceptors(
    FileFieldsInterceptor([{ name: "file", maxCount: 4 }], { limits: CONTENT_IMPORT_LIMITS }),
  )
  async import(
    @Req() req: AuthedRequest,
    @Body() body: { name?: string; kind?: string; tagIds?: string[] | string },
    @UploadedFiles() files?: { file?: Express.Multer.File[] },
  ) {
    // tagIds 兼容 multipart 重复字段（["a","b"]）与逗号分隔单字段（"a,b"）两种提交形态
    let tagIds: string[] | undefined;
    if (Array.isArray(body?.tagIds)) {
      tagIds = body.tagIds.map((t) => String(t ?? "").trim()).filter(Boolean);
    } else if (typeof body?.tagIds === "string" && body.tagIds.trim()) {
      tagIds = body.tagIds.split(",").map((t) => t.trim()).filter(Boolean);
    }

    const kindRaw = (body?.kind ?? "auto").trim();
    const kind: ContentKindInput =
      kindRaw === "live" || kindRaw === "vod" ? kindRaw : "auto";

    const result = await this.contentImport.importContent(req.user!.sub, {
      files: files?.file ?? [],
      name: typeof body?.name === "string" ? body.name : undefined,
      kind,
      tagIds,
    });

    await writeAdminAuditLog("content.import", req.user!.sub, {
      name: result.name,
      kind: result.kind,
      parsed: result.parsed,
      alive: result.alive,
      dead: result.dead,
      channels: result.channelCount,
      imported: result.imported,
      vodImported: result.vodImported,
      skipped: result.skipped,
      duplicated: result.duplicated,
    });

    return result;
  }
}
