import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Post,
  Query,
  Req,
  Res,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from "@nestjs/common";
import { FileInterceptor } from "@nestjs/platform-express";
import type { Request, Response } from "express";
import { config } from "../config/config";
import { RequireAdminGuard, type AuthedRequest } from "../common/guards";
import { QrService, type QrChannel } from "./qr.service";

function isChannel(v: unknown): v is QrChannel {
  return v === "alipay" || v === "wechat";
}

/** 文件上传内存存储 + 2MB 硬限制（MIME/魔数等业务校验在 service） */
const MULTER_LIMITS = { fileSize: 2 * 1024 * 1024 };

@Controller()
export class QrController {
  constructor(private readonly qr: QrService) {}

  /** 公开：充值页取当前收款码（302 -> 静态图；无图时回 1x1 占位 PNG） */
  @Get("qr/current")
  async current(@Query("channel") channel: string, @Res() res: Response): Promise<void> {
    if (!isChannel(channel)) {
      res.status(400).json({ code: 400, message: "channel 必须是 alipay 或 wechat" });
      return;
    }
    await this.qr.sendCurrent(channel, res);
  }

  /** 管理端：上传新收款码（multipart field=file，body.channel=alipay|wechat），自动设为 active */
  @Post("admin/qr/upload")
  @UseGuards(RequireAdminGuard)
  @UseInterceptors(FileInterceptor("file", { limits: MULTER_LIMITS }))
  upload(
    @Body("channel") channel: string,
    @UploadedFile() file: { mimetype: string; size: number; buffer: Buffer } | undefined,
    @Req() req: AuthedRequest,
  ): Promise<unknown> {
    if (!isChannel(channel)) throw new BadRequestException("channel 必须是 alipay 或 wechat");
    return this.qr.upload(channel, file, req.user!.sub);
  }

  /** 管理端：历史图列表（新 -> 旧，含 active 标记与 URL） */
  @Get("admin/qr/list")
  @UseGuards(RequireAdminGuard)
  list(@Query("channel") channel?: string): Promise<unknown> {
    return this.qr.list(isChannel(channel) ? channel : undefined);
  }

  /** 管理端：切换当前使用的收款码 */
  @Post("admin/qr/activate")
  @UseGuards(RequireAdminGuard)
  activate(@Body("id") id: string, @Req() req: AuthedRequest): Promise<void> {
    return this.qr.activate(id, req.user!.sub, "manual");
  }

  /** 管理端：删除历史图（active 的拒绝） */
  @Delete("admin/qr/:id")
  @UseGuards(RequireAdminGuard)
  remove(@Param("id") id: string, @Req() req: AuthedRequest): Promise<void> {
    return this.qr.remove(id, req.user!.sub);
  }

  /** 管理端：手动健康检查（前端「检测当前收款码」按钮） */
  @Post("admin/qr/health-check")
  @UseGuards(RequireAdminGuard)
  async healthCheck(@Body("channel") channel: string): Promise<unknown> {
    if (!isChannel(channel)) throw new BadRequestException("channel 必须是 alipay 或 wechat");
    return this.qr.healthCheck(channel, `http://127.0.0.1:${config.port}`);
  }
}
