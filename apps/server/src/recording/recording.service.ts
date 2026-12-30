import { Injectable } from "@nestjs/common";
import { randomBytes } from "crypto";
import { existsSync } from "fs";
import * as path from "path";
import { ErrorCode, Keys, type RecordingAsset } from "@starlive/shared";
import { genId } from "../common/audit";
import { BizException } from "../common/errors";
import { redis, redisPipeline } from "../common/redis";
import { getRoom } from "../common/room-store";
import { StreamService } from "../stream/stream.service";
import { config } from "../config/config";

const DEFAULT_SHARE_TTL = 7 * 24 * 60 * 60 * 1000;

@Injectable()
export class RecordingService {
  constructor(private readonly stream: StreamService) {}

  /**
   * 谁能看某个房间的录播：房主，或持有 recordings.* 权限的管理员（超管恒可）。
   * 对外分享只能走「分享链接」那条路（share-create 生成随机 token），不能凭 roomId 直接列目录 / 取下载地址。
   */
  private async assertCanView(roomId: string, userId: string | undefined): Promise<void> {
    if (!userId) throw new BizException(ErrorCode.UNAUTHORIZED, "请先登录", 401);
    const room = await getRoom(roomId);
    if (!room) throw new BizException(ErrorCode.NOT_FOUND, "房间不存在");
    if (room.ownerId === userId) return;
    const { resolveAdmin } = await import("../common/admin");
    const { matchPermission } = await import("../common/permissions");
    const a = await resolveAdmin(userId).catch(() => null);
    if (a?.isSuperAdmin || (a && matchPermission("recordings.read", a.permissions))) return;
    throw new BizException(ErrorCode.FORBIDDEN, "无权限查看该房间的录播", 403);
  }

  /** 房间的录播列表（仅房主 / 有录播权限的管理员；此前完全公开，凭 roomId 即可列出并拿到下载地址） */
  async list(roomId: string, userId?: string): Promise<RecordingAsset[]> {
    await this.assertCanView(roomId, userId);
    const room = await getRoom(roomId);
    if (!room) throw new BizException(ErrorCode.NOT_FOUND, "房间不存在");

    // 本地录制（worker 产出，最新 200 条） + 流服务录制资产
    const ids = await redis().zrevrange(`room:recordings:${roomId}`, 0, 199);
    const local = ids.length
      ? (await redisPipeline<Record<string, string>>((p) => {
          for (const id of ids) p.hgetall(Keys.recording(id));
        })).filter((r) => r && r.id)
      : [];

    let remote: RecordingAsset[] = [];
    if (room.streamId) {
      try {
        remote = await this.stream.listRecordings(room.streamId, room.provider);
      } catch {
        remote = [];
      }
    }

    // 本地 + 流服务合并后统一按时间倒序（最新在前），顺序确定
    return [
      ...local.map((r) => ({
        id: r.id,
        streamId: r.roomId ?? "",
        duration: Number(r.duration ?? 0),
        createdAt: Number(r.createdAt ?? 0),
        downloadUrl: r.downloadUrl,
      })),
      ...remote,
    ].sort((a, b) => b.createdAt - a.createdAt);
  }

  /**
   * 录播下载地址（仅房主 / 有录播权限的管理员；其他人只能通过分享链接取）。
   * 没权限时同样返回「录播不存在」——不对外泄露某个录播 id 是否真实存在。
   */
  async download(recordingId: string, userId?: string): Promise<{ url: string }> {
    if (!userId) throw new BizException(ErrorCode.UNAUTHORIZED, "请先登录", 401);
    const raw = await redis().hgetall(Keys.recording(recordingId));
    const missing = new BizException(ErrorCode.NOT_FOUND, "录播不存在");
    if (!raw || !raw.id) throw missing;
    try {
      await this.assertCanView(raw.roomId, userId);
    } catch {
      throw missing;
    }
    return { url: raw.downloadUrl ?? "" };
  }

  /**
   * 取本地录像文件（供浏览器播放 / 下载）。
   * - 普通录播：房主或有 recordings.* 权限的管理员（与 list/download 同一套权限）；
   * - 私密通话录像：仅通话双方 + 有 moderation.private_call 权限的管理员（或超管）；
   *   其他管理员 / 用户一律按「不存在」处理。
   */
  async resolveFile(
    recordingId: string,
    userId?: string,
  ): Promise<{ filePath: string; mime: string; name: string }> {
    if (!userId) throw new BizException(ErrorCode.UNAUTHORIZED, "请先登录", 401);
    const raw = await redis().hgetall(Keys.recording(recordingId));
    const missing = new BizException(ErrorCode.NOT_FOUND, "录播不存在");
    if (!raw || !raw.id) throw missing;

    if (raw.kind === "pv_call") {
      const participant = raw.userId === userId || raw.ownerId === userId;
      if (!participant) {
        const { resolveAdmin } = await import("../common/admin");
        const { matchPermission } = await import("../common/permissions");
        const a = await resolveAdmin(userId).catch(() => null);
        // 私密通话录像属于高敏感内容：只认专属权限 moderation.private_call / 超管；
        // 只有 recordings.read 的普通录播管理员不自动获得这里的访问权。
        const adminOk =
          !!a && (a.isSuperAdmin || matchPermission("moderation.private_call", a.permissions));
        if (!adminOk) throw missing;
      }
    } else {
      try {
        await this.assertCanView(raw.roomId, userId);
      } catch {
        throw missing;
      }
    }

    const fileName = raw.fileName ?? "";
    if (!fileName) throw missing;
    const root = path.resolve(config.recordingDir);
    const abs = path.resolve(root, fileName);
    if (abs !== root && !abs.startsWith(root + path.sep)) throw missing;
    if (!existsSync(abs)) throw new BizException(ErrorCode.NOT_FOUND, "录播文件不存在");
    const mime = abs.endsWith(".mp4")
      ? "video/mp4"
      : abs.endsWith(".ts")
        ? "video/mp2t"
        : "application/octet-stream";
    return { filePath: abs, mime, name: path.basename(abs) };
  }

  async createShare(recordingId: string, userId: string, permanent: boolean) {
    const raw = await redis().hgetall(Keys.recording(recordingId));
    if (!raw || !raw.id) throw new BizException(ErrorCode.NOT_FOUND, "录播不存在");
    const room = await getRoom(raw.roomId);
    if (!room) throw new BizException(ErrorCode.NOT_FOUND, "房间不存在");
    if (room.ownerId !== userId) {
      const { resolveAdmin } = await import("../common/admin");
      const { matchPermission } = await import("../common/permissions");
      const a = await resolveAdmin(userId);
      if (!a.isSuperAdmin && !matchPermission("recordings.write", a.permissions)) {
        throw new BizException(ErrorCode.FORBIDDEN, "无权限", 403);
      }
    }
    const token = randomBytes(24).toString("hex");
    const now = Date.now();
    await redisPipeline((p) => {
      p.hset(Keys.recordingShare(token), {
        token,
        recordingId,
        roomId: raw.roomId,
        createdAt: String(now),
        expiresAt: permanent ? "0" : String(now + DEFAULT_SHARE_TTL),
        permanent: permanent ? "true" : "false",
      });
      p.sadd(Keys.recordingShareList(raw.roomId), token);
    });
    return { token };
  }

  async shareInfo(token: string) {
    const raw = await redis().hgetall(Keys.recordingShare(token));
    if (!raw || !raw.token) throw new BizException(ErrorCode.NOT_FOUND, "分享链接无效");
    const expiresAt = Number(raw.expiresAt);
    if (expiresAt !== 0 && expiresAt < Date.now()) {
      throw new BizException(ErrorCode.NOT_FOUND, "分享链接已过期");
    }
    const rec = await redis().hgetall(Keys.recording(raw.recordingId));
    return {
      token,
      recordingId: raw.recordingId,
      roomId: raw.roomId,
      createdAt: Number(raw.createdAt),
      expiresAt,
      permanent: raw.permanent === "true",
      downloadUrl: rec?.downloadUrl ?? "",
    };
  }

  async listShares(roomId: string, userId: string) {
    const room = await getRoom(roomId);
    if (!room) throw new BizException(ErrorCode.NOT_FOUND, "房间不存在");
    if (room.ownerId !== userId) {
      throw new BizException(ErrorCode.FORBIDDEN, "无权限", 403);
    }
    const tokens = await redis().smembers(Keys.recordingShareList(roomId));
    if (tokens.length === 0) return [];
    const rows = await redisPipeline<Record<string, string>>((p) => {
      for (const t of tokens) p.hgetall(Keys.recordingShare(t));
    });
    return rows.filter((r) => r && r.token).map((r) => ({
      token: r.token,
      recordingId: r.recordingId,
      createdAt: Number(r.createdAt),
      expiresAt: Number(r.expiresAt),
      permanent: r.permanent === "true",
    }));
  }

  async revokeShare(token: string, userId: string) {
    const raw = await redis().hgetall(Keys.recordingShare(token));
    if (!raw || !raw.token) throw new BizException(ErrorCode.NOT_FOUND, "分享不存在");
    const room = await getRoom(raw.roomId);
    if (room && room.ownerId !== userId) {
      const { resolveAdmin } = await import("../common/admin");
      const a = await resolveAdmin(userId);
      if (!a.isSuperAdmin) throw new BizException(ErrorCode.FORBIDDEN, "无权限", 403);
    }
    await redisPipeline((p) => {
      p.del(Keys.recordingShare(token));
      p.srem(Keys.recordingShareList(raw.roomId), token);
    });
    return { ok: true };
  }

  async saveRecordingMeta(input: {
    roomId: string;
    title: string;
    downloadUrl: string;
    duration?: number;
  }): Promise<string> {
    const id = genId("rec_");
    await redisPipeline((p) => {
      p.hset(Keys.recording(id), {
        id,
        roomId: input.roomId,
        title: input.title,
        downloadUrl: input.downloadUrl,
        duration: String(input.duration ?? 0),
        createdAt: String(Date.now()),
      });
      p.zadd(`room:recordings:${input.roomId}`, Date.now(), id);
    });
    return id;
  }
}
