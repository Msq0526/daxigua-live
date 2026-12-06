import { Body, Controller, Delete, Get, Post, Query, Req, Res, UploadedFile, UploadedFiles, UseGuards, UseInterceptors } from "@nestjs/common";
import { FileFieldsInterceptor } from "@nestjs/platform-express";
import type { Request, Response } from "express";
import { ErrorCode } from "@starlive/shared";
import { writeAdminAuditLog } from "../common/audit";
import { AuthGuard, RequireAdminGuard, type AuthedRequest, AdminPerm, AdminPermGuard } from "../common/guards";
import { BizException } from "../common/errors";
import { config } from "../config/config";
import {
  buildM3u,
  buildTxt,
  TVBOX_EPG,
  TVBOX_GROUP,
  TvboxService,
} from "./tvbox.service";
import { JsonImportService } from "./json-import.service";
import { TxtImportService } from "./txt-import.service";
import { SourceSyncService } from "./source-sync.service";

/** 本地 JSON 导入上传限制：内存存储 20MB（测活 results.json 实测 <2MB，留余量） */
const JSON_IMPORT_LIMITS = { fileSize: 20 * 1024 * 1024, files: 2 };

/** 本地 txt 导入上传限制：内存存储 20MB，file 字段最多 4 个文件（可一次拖多个清单） */
const TXT_IMPORT_LIMITS = { fileSize: 20 * 1024 * 1024, files: 4 };

/** 三个直播源接口共用的响应头：纯文本 + 允许任意壳跨域拉取 */
function tvboxHeaders(res: Response): void {
  res.setHeader("Content-Type", "text/plain; charset=utf-8");
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Cache-Control", "no-store");
}

/**
 * TVBox 直播源接口（方向A）：
 *   GET /api/tvbox/live.txt     —— TVBox TXT 格式（大多数壳）
 *   GET /api/tvbox/m3u          —— #EXTM3U 格式（OK影视/影视仓部分壳）
 *   GET /api/tvbox/config.json  —— TVBox 配置壳（填一个地址全配好）
 *   GET /api/tvbox/my-url       —— 「我的」页取个人专属订阅地址（需登录）
 *
 * 会员门禁：前三个接口必须带 ?token=<TVBox token>（登录后由 my-url 下发，30 天有效），
 * 无 token / token 无效 / 会员过期 → 403 纯文本「会员无效」（壳上表现为订阅失败）。
 * 安全说明见 docs/TVBox接入.md。
 */
@Controller("tvbox")
export class TvboxController {
  constructor(
    private readonly tvbox: TvboxService,
    private readonly jsonImport: JsonImportService,
    private readonly txtImport: TxtImportService,
    private readonly sourceSync: SourceSyncService,
  ) {}

  private async render(
    req: Request,
    res: Response,
    format: "txt" | "m3u" | "config",
  ): Promise<void> {
    const raw = req.query.token;
    const token = typeof raw === "string" ? raw : undefined;
    const { ok } = await this.tvbox.authorize(token);
    if (!ok) {
      // 403 纯文本：TVBox 壳只显示「订阅失败」，不向未授权方泄露任何细节
      res.status(403);
      tvboxHeaders(res);
      res.send("会员无效");
      return;
    }
    tvboxHeaders(res);
    // 流地址带播放凭据：订阅 token 本身就是凭据（会员有效期内可看）
    const channels = await this.tvbox.listChannels(token ? `sub:${token}` : undefined);

    if (format === "config") {
      // TVBox 拉取 config 后并不会透传 ?token 到子地址，因此直播源地址也带上 token
      //（TVBox 用本次请求的 URL 拼接相对地址时会保留查询串，多数壳兼容；
      //  为兼容不透传参数的壳，live 里同时内嵌 type:0 的 txt 直链）
      const base = (config.appBaseUrl ?? "").replace(/\/+$/, "");
      const origin = `${req.protocol}://${req.get("host")}`;
      const selfUrl = `${origin}/api/tvbox/live.txt?token=${encodeURIComponent(token ?? "")}`;
      res.send(
        JSON.stringify(
          {
            live: [
              {
                name: TVBOX_GROUP,
                type: 0,
                url: selfUrl,
                epg: TVBOX_EPG,
                logo: "",
              },
            ],
            vod: [],
            _notice: "大西瓜直播（毕业设计）仅提供直播源，点播暂未开放",
          },
          null,
          2,
        ) + "\n",
      );
      return;
    }

    res.send(format === "txt" ? buildTxt(channels) : buildM3u(channels));
  }

  @Get("live.txt")
  liveTxt(@Req() req: Request, @Res() res: Response): Promise<void> {
    return this.render(req, res, "txt");
  }

  @Get("m3u")
  m3u(@Req() req: Request, @Res() res: Response): Promise<void> {
    return this.render(req, res, "m3u");
  }

  @Get("config.json")
  configJson(@Req() req: Request, @Res() res: Response): Promise<void> {
    return this.render(req, res, "config");
  }

  /** 「我的」页：登录后下发个人专属订阅地址（token 30 天有效）；member=false 时前端展示开通引导 */
  @Get("my-url")
  @UseGuards(AuthGuard)
  async myUrl(@Req() req: AuthedRequest) {
    const urls = await this.tvbox.issueMyUrls(req.user!.sub);
    const member = await this.tvbox.isMember(req.user!.sub);
    return { ...urls, member };
  }

  /* ---------------- TVBox 订阅源管理（admin 内容源第三 tab） ---------------- */

  /** 摄入订阅源：服务端拉取解析 → 每条频道预检（不可达跳过）→ 建房+绑标签 */
  @Post("subs")
  @AdminPerm("content.import")
  @UseGuards(RequireAdminGuard, AdminPermGuard)
  async ingestSub(
    @Req() req: AuthedRequest,
    @Body() body: { name: string; subUrl: string; tagIds?: string[] },
  ) {
    const result = await this.tvbox.ingestSub(req.user!.sub, {
      name: body.name,
      subUrl: body.subUrl,
      tagIds: Array.isArray(body?.tagIds) ? body.tagIds : undefined,
    });
    await writeAdminAuditLog("tvbox.sub_ingest", req.user!.sub, {
      id: result.id,
      name: result.name,
      channels: result.channelCount,
      imported: result.imported,
      skipped: result.skipped,
      duplicated: result.duplicated,
    });
    return result;
  }

  /** 订阅列表（来自源目录的订阅带定时同步的状态） */
  @Get("subs")
  @AdminPerm("content.read")
  @UseGuards(RequireAdminGuard, AdminPermGuard)
  listSubs() {
    return this.tvbox.listSubs();
  }

  /** 源目录自动同步的状态：目录路径、文件数、同步间隔、读取错误 */
  @Get("subs/auto-sync")
  @AdminPerm("content.read")
  @UseGuards(RequireAdminGuard, AdminPermGuard)
  autoSyncStatus() {
    return this.sourceSync.getStatus();
  }

  /** 立即同步一个来自源目录的订阅（平时按间隔自动同步）。force=true：管理员确认源确实缩水，不再拦骤减保护 */
  @Post("subs/sync")
  @AdminPerm("content.import")
  @UseGuards(RequireAdminGuard, AdminPermGuard)
  async syncSubNow(@Req() req: AuthedRequest, @Body() body: { id: string; force?: boolean }) {
    const id = (body?.id ?? "").trim();
    if (!id) throw new BizException(ErrorCode.INVALID_AMOUNT, "缺少 id");
    // 审计日志在 SourceSyncService.syncSub 里写（带这次同步的计数）
    return this.sourceSync.syncNow(id, req.user!.sub, body?.force === true);
  }

  /**
   * 从本地 JSON 文件导入（直播源测活脚本输出）：
   * multipart/form-data ——
   *   file（必填）：results.json 或 streams.json；
   *   results（选填）：streams.json 成对的测活 results.json；
   *   name（选填）：订阅名，缺省取文件名去 .json；
   *   tagIds（选填）：可重复的 tagIds 字符串字段。
   * 自动探测格式 A（IPTV results.json）/ B（streams+results 成对或仅 results），
   * 解析存活源后走与 POST /subs 相同的导入管道（预检 5s/并发 8 → 去重 → 建房+绑标签）。
   */
  @Post("import-json")
  @AdminPerm("content.import")
  @UseGuards(RequireAdminGuard, AdminPermGuard)
  @UseInterceptors(FileFieldsInterceptor([{ name: "file", maxCount: 4 }, { name: "results", maxCount: 1 }], { limits: JSON_IMPORT_LIMITS }))
  async importJson(
    @Req() req: AuthedRequest,
    @Body() body: { name?: string; tagIds?: string[] | string },
    @UploadedFiles() files?: { file?: Express.Multer.File[]; results?: Express.Multer.File[] },
  ) {
    const [file, ...extraFiles] = files?.file ?? [];
    const resultsFile = files?.results?.[0];
    // tagIds 兼容 multipart 重复字段（["a","b"]）与逗号分隔单字段（"a,b"）两种提交形态
    let tagIds: string[] | undefined;
    if (Array.isArray(body?.tagIds)) {
      tagIds = body.tagIds.map((t) => String(t ?? "").trim()).filter(Boolean);
    } else if (typeof body?.tagIds === "string" && body.tagIds.trim()) {
      tagIds = body.tagIds.split(",").map((t) => t.trim()).filter(Boolean);
    }
    const result = await this.jsonImport.importJson(req.user!.sub, {
      file,
      extraFiles,
      resultsFile,
      name: typeof body?.name === "string" ? body.name : undefined,
      tagIds,
    });
    await writeAdminAuditLog("tvbox.sub_import_json", req.user!.sub, {
      name: result.name,
      format: result.format,
      channels: result.channelCount,
      imported: result.imported,
      skipped: result.skipped,
      duplicated: result.duplicated,
    });
    return result;
  }

  /**
   * 从本地 txt 文件导入（TVBox txt / m3u / 纯 URL 行直播源清单）：
   * multipart/form-data ——
   *   file（必填，可多个 maxCount 4）：直播源清单 txt；
   *   name（选填）：订阅名，缺省取文件名去 .txt；
   *   tagIds（选填）：可重复的 tagIds 字符串字段。
   * 服务端内置探活（probePlayable 深探测 5s 超时并发 8），只导存活源；
   * 管道复用与 POST /subs 相同（skipProbe 跳过重复预检 → 去重 → 建房+绑标签）。
   */
  @Post("import-txt")
  @AdminPerm("content.import")
  @UseGuards(RequireAdminGuard, AdminPermGuard)
  @UseInterceptors(FileFieldsInterceptor([{ name: "file", maxCount: 4 }], { limits: TXT_IMPORT_LIMITS }))
  async importTxt(
    @Req() req: AuthedRequest,
    @Body() body: { name?: string; tagIds?: string[] | string },
    @UploadedFiles() files?: { file?: Express.Multer.File[] },
  ) {
    // tagIds 兼容 multipart 重复字段（["a","b"]）与逗号分隔单字段（"a,b"）两种提交形态
    let tagIds: string[] | undefined;
    if (Array.isArray(body?.tagIds)) {
      tagIds = body.tagIds.map((t) => String(t ?? "").trim()).filter(Boolean);
    } else if (typeof body?.tagIds === "string" && body.tagIds.trim()) {
      tagIds = body.tagIds.split(",").map((t) => t.trim()).filter(Boolean);
    }
    const result = await this.txtImport.importTxt(req.user!.sub, {
      files: files?.file ?? [],
      name: typeof body?.name === "string" ? body.name : undefined,
      tagIds,
    });
    await writeAdminAuditLog("tvbox.sub_import_txt", req.user!.sub, {
      name: result.name,
      parsed: result.parsed,
      alive: result.alive,
      dead: result.dead,
      channels: result.channelCount,
      imported: result.imported,
      skipped: result.skipped,
      duplicated: result.duplicated,
    });
    return result;
  }

  /** 删除订阅：连同其生成的 redirect 房间一起删。来自源目录的：源文件还留在目录里的话，下一次扫描会重新登记 */
  @Delete("subs")
  @AdminPerm("content.import")
  @UseGuards(RequireAdminGuard, AdminPermGuard)
  async deleteSub(@Req() req: AuthedRequest, @Body() body: { id: string }) {
    const id = (body?.id ?? "").trim();
    if (!id) throw new BizException(ErrorCode.INVALID_AMOUNT, "缺少 id");
    const r = await this.tvbox.deleteSub(id);
    if (r.sourceFile) this.sourceSync.forgetSource(r.sourceFile);
    await writeAdminAuditLog("tvbox.sub_delete", req.user!.sub, {
      id,
      removedRooms: r.removedRooms,
    });
    return r;
  }

  /** 批量删除订阅（勾选多条一次删）：body {ids:[]}，级联删各自生成的频道房，审计一条 */
  @Delete("subs/batch")
  @AdminPerm("content.import")
  @UseGuards(RequireAdminGuard, AdminPermGuard)
  async deleteSubsBatch(@Req() req: AuthedRequest, @Body() body: { ids: string[] }) {
    const ids = Array.isArray(body?.ids) ? body.ids : [];
    const r = await this.tvbox.deleteSubsBatch(ids);
    for (const file of r.sourceFiles) this.sourceSync.forgetSource(file);
    await writeAdminAuditLog("tvbox.sub_delete_batch", req.user!.sub, {
      ids: (ids as string[]).map((s) => String(s ?? "").trim()).filter(Boolean),
      removed: r.removed,
      removedRooms: r.removedRooms,
    });
    return r;
  }
}
