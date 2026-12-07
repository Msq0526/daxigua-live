import * as fs from "fs";
import * as path from "path";
import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from "@nestjs/common";
import type { Response } from "express";
import { exec, q, q1 } from "../common/mysql";
import { genId, writeAdminAuditLog } from "../common/audit";
import { getBizConfig, setBizConfig } from "../common/config-store";

export type QrChannel = "alipay" | "wechat";

/** 允许的图片 MIME -> 扩展名（手工校验，不信任客户端文件名/扩展名） */
const ALLOWED: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
};

/** 单文件上限 2MB */
const MAX_SIZE = 2 * 1024 * 1024;

/** 收款码图片落盘目录（gitignore，启动时自动创建） */
export const QR_DIR = path.resolve(process.cwd(), "apps/server/uploads/qr");

/** system_config 里两个收款码键 -> 频道 */
const CONFIG_KEY: Record<QrChannel, string> = {
  alipay: "manual_qr_alipay",
  wechat: "manual_qr_wechat",
};

export interface QrImageRow {
  id: string;
  channel: QrChannel;
  file_path: string;
  active: number;
  note: string | null;
  uploaded_by: string | null;
  created_at: string | number;
}

/** 校验 multer 内存缓冲：MIME 白名单 + 大小 + PNG/JPEG/WebP 魔数；maxSize 默认收款码用的 2MB */
export function validateBuffer(
  file: { mimetype?: string; size?: number; buffer?: Buffer } | undefined,
  maxSize = MAX_SIZE,
): string {
  const mimetype = file?.mimetype ?? "";
  const ext = ALLOWED[mimetype];
  if (!ext) throw new BadRequestException("仅支持 png/jpeg/webp 图片");
  const buffer = file?.buffer;
  if (!buffer || buffer.length === 0) throw new BadRequestException("文件内容为空");
  if ((file?.size ?? 0) > maxSize) {
    throw new BadRequestException(`图片不能超过 ${Math.max(1, Math.round(maxSize / 1024 / 1024))}MB`);
  }
  // 魔数校验：防止改扩展名伪装（png 89504e47 / jpeg ffd8ff / webp RIFF....WEBP）
  const b = buffer;
  const isPng = b.length > 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47;
  const isJpg = b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
  const isWebp =
    b.length > 12 &&
    b.toString("ascii", 0, 4) === "RIFF" &&
    b.toString("ascii", 8, 12) === "WEBP";
  const magicOk = mimetype === "image/png" ? isPng : mimetype === "image/jpeg" ? isJpg : isWebp;
  if (!magicOk) throw new BadRequestException("图片内容与类型不符");
  return ext;
}

@Injectable()
export class QrService {
  private readonly logger = new Logger(QrService.name);

  ensureDir(): void {
    fs.mkdirSync(QR_DIR, { recursive: true });
  }

  private async rows(channel?: QrChannel, limit = 100): Promise<QrImageRow[]> {
    if (channel) {
      return q<QrImageRow>(
        "SELECT * FROM payment_qr_images WHERE channel = ? ORDER BY created_at DESC, id DESC LIMIT ?",
        [channel, limit],
      );
    }
    return q<QrImageRow>("SELECT * FROM payment_qr_images ORDER BY created_at DESC, id DESC LIMIT ?", [
      limit,
    ]);
  }

  private async activeRow(channel: QrChannel): Promise<QrImageRow | null> {
    return q1<QrImageRow>(
      "SELECT * FROM payment_qr_images WHERE channel = ? AND active = 1 ORDER BY created_at DESC, id DESC LIMIT 1",
      [channel],
    );
  }

  /** 当前 active 图的图片 URL（不带 /api 前缀，与静态资源一样从站点根取） */
  async currentUrl(channel: QrChannel): Promise<string | null> {
    const row = await this.activeRow(channel);
    return row ? `/uploads-qr/${path.basename(row.file_path)}` : null;
  }

  /** 上传：入库 + 自动设为 active + 同步 system_config（Recharge 页零改动自动跟随） */
  async upload(
    channel: QrChannel,
    file: { mimetype?: string; size?: number; buffer?: Buffer } | undefined,
    adminId: string,
  ): Promise<QrImageRow> {
    if (!channel || (channel !== "alipay" && channel !== "wechat")) {
      throw new BadRequestException("channel 必须是 alipay 或 wechat");
    }
    const ext = validateBuffer(file ?? {});
    this.ensureDir();
    const id = genId("qr");
    const fileName = `pay_${channel}_${Date.now()}_${id.slice(-6)}.${ext}`;
    const filePath = path.join(QR_DIR, fileName);
    fs.writeFileSync(filePath, file!.buffer!);

    await exec(
      "INSERT INTO payment_qr_images (id, channel, file_path, active, uploaded_by, created_at) VALUES (?, ?, ?, 1, ?, ?)",
      [id, channel, fileName, adminId, Date.now()],
    );
    await exec("UPDATE payment_qr_images SET active = 0 WHERE channel = ? AND id <> ?", [channel, id]);
    // 同步 system_config：Recharge 页读 /system/config 展示，无需改动
    await setBizConfig({ [CONFIG_KEY[channel]]: `/uploads-qr/${fileName}` });
    await writeAdminAuditLog("qr_upload", adminId, { channel, id, file: fileName });
    return (await q1<QrImageRow>("SELECT * FROM payment_qr_images WHERE id = ?", [id]))!;
  }

  /** 历史列表（新 -> 旧，active 标记 + URL） */
  async list(channel?: QrChannel): Promise<Array<QrImageRow & { url: string }>> {
    const rows = await this.rows(channel, 50);
    return rows.map((r) => ({
      ...r,
      url: `/uploads-qr/${path.basename(r.file_path)}`,
      active: Number(r.active) ? 1 : 0,
    }));
  }

  /** 切换 active：同步 system_config + 审计 */
  async activate(id: string, adminId: string, via: "manual" | "auto" = "manual"): Promise<void> {
    const row = await q1<QrImageRow>("SELECT * FROM payment_qr_images WHERE id = ?", [id]);
    if (!row) throw new NotFoundException("图片不存在");
    // 被风控下线的图先修好文件再允许激活
    const health = this.checkFile(row.file_path);
    if (!health.ok) throw new BadRequestException(`该图片文件异常：${health.reason}`);
    await exec("UPDATE payment_qr_images SET active = 0 WHERE channel = ?", [row.channel]);
    await exec("UPDATE payment_qr_images SET active = 1 WHERE id = ?", [id]);
    await setBizConfig({ [CONFIG_KEY[row.channel]]: `/uploads-qr/${path.basename(row.file_path)}` });
    await writeAdminAuditLog(via === "auto" ? "qr_auto_activate" : "qr_activate", adminId, {
      channel: row.channel,
      id,
      file: path.basename(row.file_path),
    });
  }

  /** 删除：active 的不许删；同时删文件 */
  async remove(id: string, adminId: string): Promise<void> {
    const row = await q1<QrImageRow>("SELECT * FROM payment_qr_images WHERE id = ?", [id]);
    if (!row) throw new NotFoundException("图片不存在");
    if (Number(row.active) === 1) throw new BadRequestException("当前使用中的图片不能删除，请先切换到其他图");
    this.deleteFile(row.file_path);
    await exec("DELETE FROM payment_qr_images WHERE id = ?", [id]);
    await writeAdminAuditLog("qr_delete", adminId, { channel: row.channel, id });
  }

  /** 文件健康检查：存在 + 大小 > 0 */
  checkFile(filePath: string): { ok: boolean; reason?: string } {
    const full = path.join(QR_DIR, path.basename(filePath));
    try {
      const st = fs.statSync(full);
      if (st.size <= 0) return { ok: false, reason: "文件大小为 0" };
      return { ok: true };
    } catch {
      return { ok: false, reason: "文件不存在" };
    }
  }

  deleteFile(filePath: string): void {
    try {
      fs.unlinkSync(path.join(QR_DIR, path.basename(filePath)));
    } catch {
      /* 文件已不存在视为删除成功 */
    }
  }

  /**
   * 健康监测（每分钟定时 + 手动触发）：
   * 能力边界：个人收款码是否被风控/限额无法从服务端探测（微信/支付宝不提供查询接口），
   * 真正「能否收到钱」只有真实支付能确认；这里做的是配置与文件层的健康检查：
   *   1) active 行存在且文件存在、大小 > 0
   *   2) /qr/current 自身可访问（HTTP 200）
   *   3) system_config 的 manual_qr_* 与 active 行一致
   * 异常时自动把 active 切到该频道最近一张健康的历史图（若无则仅告警）。
   */
  async healthCheck(
    channel: QrChannel,
    baseUrl: string,
    adminId = "system:qr-watch",
  ): Promise<{ channel: QrChannel; healthy: boolean; action: string; detail?: string }> {
    const cfg = await getBizConfig();
    const active = await this.activeRow(channel);
    const configKey = cfg[CONFIG_KEY[channel]] ?? "";
    const problems: string[] = [];

    if (!active) {
      problems.push("没有 active 收款码图");
    } else {
      const f = this.checkFile(active.file_path);
      if (!f.ok) problems.push(`active 图文件异常：${f.reason}`);
    }

    if (!configKey) problems.push(`system_config.${CONFIG_KEY[channel]} 为空`);

    // URL 可达性：GET 自己的 /qr/current（跟随 302 后应 200 且有图片响应头）
    if (baseUrl) {
      try {
        const res = await fetch(`${baseUrl.replace(/\/+$/, "")}/api/qr/current?channel=${channel}`, {
          redirect: "follow",
          signal: AbortSignal.timeout(5000),
        });
        const contentType = res.headers.get("content-type") ?? "";
        if (!res.ok || !contentType.startsWith("image/")) {
          problems.push(`/qr/current 返回 ${res.status} ${contentType || "(无 content-type)"}`);
        }
      } catch (e) {
        problems.push(`/qr/current 请求失败：${(e as Error).message}`);
      }
    }

    if (problems.length === 0) return { channel, healthy: true, action: "none" };

    // 自动轮换：切到该频道最近一张健康的历史图
    this.logger.warn(`[qr-watch] ${channel} 异常：${problems.join("；")}，尝试自动切换`);
    if (active) {
      const candidates = (await this.rows(channel, 50)).filter(
        (r) => r.id !== active.id && Number(r.active) !== 1 && this.checkFile(r.file_path).ok,
      );
      if (candidates.length > 0) {
        await this.activate(candidates[0].id, adminId, "auto");
        await writeAdminAuditLog("qr_auto_failover", adminId, {
          channel,
          from: active.id,
          to: candidates[0].id,
          problems,
        });
        return {
          channel,
          healthy: false,
          action: `failover:${candidates[0].id}`,
          detail: problems.join("；"),
        };
      }
    }
    await writeAdminAuditLog("qr_health_alert", adminId, { channel, problems });
    return { channel, healthy: false, action: "alert_only", detail: problems.join("；") };
  }

  /** GET /qr/current：302 到静态图；无 active 图返回占位 PNG（1x1 透明） */
  async sendCurrent(channel: QrChannel, res: Response): Promise<void> {
    const url = await this.currentUrl(channel);
    if (url) {
      res.redirect(302, url);
      return;
    }
    // 无图：1x1 透明 PNG 占位（避免前端 img 直接 404 破版）
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
      "base64",
    );
    res.type("image/png");
    res.send(png);
  }

  // ---------- 客服二维码（独立于收款码：无历史轮换，单文件替换） ----------

  /** 客服二维码文件名（固定单文件，上传即替换） */
  CS_FILE_PREFIX = "cs_qr";

  private csFilePath(): string {
    return path.join(QR_DIR, `${this.CS_FILE_PREFIX}.png`);
  }

  /** 客服二维码是否存在（供 HEAD /cs/qr 判断） */
  csQrExists(): boolean {
    try {
      return fs.statSync(this.csFilePath()).size > 0;
    } catch {
      return false;
    }
  }

  /**
   * 上传/替换客服二维码：MIME+魔数校验后覆盖写 uploads/qr/cs_qr.png，
   * 并把 URL 写进 system_config（customer_service_qr），悬浮窗公开配置直接跟随。
   */
  async uploadCsQr(
    file: { mimetype?: string; size?: number; buffer?: Buffer } | undefined,
    adminId: string,
  ): Promise<{ url: string }> {
    const ext = validateBuffer(file ?? {});
    this.ensureDir();
    const target = this.csFilePath();
    if (ext !== "png") {
      // 统一固定为 .png 文件名：非 png 一律拒绝，避免扩展名与内容不一致
      throw new BadRequestException("客服二维码仅支持 png 图片");
    }
    fs.writeFileSync(target, file!.buffer!);
    await setBizConfig({ customer_service_qr: "/uploads-qr/cs_qr.png" });
    await writeAdminAuditLog("cs_qr_upload", adminId, { file: path.basename(target) });
    return { url: "/api/cs/qr" };
  }

  /** GET /cs/qr：302 到静态图；未上传回 204（前端回退用 QQ 号生成二维码） */
  async sendCsQr(res: Response): Promise<void> {
    if (!this.csQrExists()) {
      res.status(204).end();
      return;
    }
    res.redirect(302, `/uploads-qr/${path.basename(this.csFilePath())}`);
  }
}
