import { Body, Controller, Delete, Get, Post, Query, Req, Res, UseGuards } from "@nestjs/common";
import type { Request, Response } from "express";
import { ErrorCode } from "@starlive/shared";
import { writeAdminAuditLog } from "../common/audit";
import { AuthGuard, RequireAdminGuard, type AuthedRequest } from "../common/guards";
import { BizException } from "../common/errors";
import { config } from "../config/config";
import {
  buildM3u,
  buildTxt,
  TVBOX_EPG,
  TVBOX_GROUP,
  TvboxService,
} from "./tvbox.service";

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
  constructor(private readonly tvbox: TvboxService) {}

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
    const channels = await this.tvbox.listChannels();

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
  @UseGuards(RequireAdminGuard)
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

  /** 订阅列表 */
  @Get("subs")
  @UseGuards(RequireAdminGuard)
  listSubs() {
    return this.tvbox.listSubs();
  }

  /** 删除订阅：连同其生成的 redirect 房间一起删 */
  @Delete("subs")
  @UseGuards(RequireAdminGuard)
  async deleteSub(@Req() req: AuthedRequest, @Body() body: { id: string }) {
    const id = (body?.id ?? "").trim();
    if (!id) throw new BizException(ErrorCode.INVALID_AMOUNT, "缺少 id");
    const r = await this.tvbox.deleteSub(id);
    await writeAdminAuditLog("tvbox.sub_delete", req.user!.sub, {
      id,
      removedRooms: r.removedRooms,
    });
    return r;
  }

  /** 批量删除订阅（勾选多条一次删）：body {ids:[]}，级联删各自生成的频道房，审计一条 */
  @Delete("subs/batch")
  @UseGuards(RequireAdminGuard)
  async deleteSubsBatch(@Req() req: AuthedRequest, @Body() body: { ids: string[] }) {
    const ids = Array.isArray(body?.ids) ? body.ids : [];
    const r = await this.tvbox.deleteSubsBatch(ids);
    await writeAdminAuditLog("tvbox.sub_delete_batch", req.user!.sub, {
      ids: (ids as string[]).map((s) => String(s ?? "").trim()).filter(Boolean),
      removed: r.removed,
      removedRooms: r.removedRooms,
    });
    return r;
  }
}
