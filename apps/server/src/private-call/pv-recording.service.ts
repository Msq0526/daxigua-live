import { Injectable } from "@nestjs/common";
import { ErrorCode, Keys } from "@starlive/shared";
import * as fs from "fs";
import * as path from "path";
import { BizException } from "../common/errors";
import { redis, redisPipeline } from "../common/redis";
import { getUsersByIds } from "../common/user-store";
import { config } from "../config/config";

export interface PvRecordingSide {
  id: string;
  side: string;
  url: string;
  duration: number;
  createdAt: number;
  size: number;
}

export interface PvRecordingGroup {
  callId: string;
  roomId: string;
  roomTitle: string;
  userId: string;
  userName: string;
  ownerId: string;
  ownerName: string;
  createdAt: number;
  sides: PvRecordingSide[];
}

/** 私密通话录像（worker 落盘后写入 recording:<id> + pv:recordings 索引） */
@Injectable()
export class PvRecordingService {
  /** 管理后台：最近的通话录像，按通话分组 */
  async list(limit = 200): Promise<PvRecordingGroup[]> {
    const ids = await redis().zrevrange(Keys.pvRecordings, 0, Math.max(0, limit - 1));
    if (ids.length === 0) return [];
    const rows = await redisPipeline<Record<string, string>>((p) => {
      for (const id of ids) p.hgetall(Keys.recording(id));
    });

    const groups = new Map<string, PvRecordingGroup>();
    for (const r of rows) {
      if (!r || !r.id) continue;
      const callId = r.callId || r.id;
      let g = groups.get(callId);
      if (!g) {
        g = {
          callId,
          roomId: r.roomId || "",
          roomTitle: r.roomTitle || r.title || r.roomId || "",
          userId: r.userId || "",
          userName: r.userName || "",
          ownerId: r.ownerId || "",
          ownerName: r.ownerName || "",
          createdAt: Number(r.createdAt ?? 0),
          sides: [],
        };
        groups.set(callId, g);
      }
      g.sides.push({
        id: r.id,
        side: r.side || "caller",
        url: r.downloadUrl || `/api/recording/file/${r.id}`,
        duration: Number(r.duration ?? 0),
        createdAt: Number(r.createdAt ?? 0),
        size: Number(r.size ?? 0),
      });
      g.createdAt = Math.max(g.createdAt, Number(r.createdAt ?? 0));
    }

    const out = [...groups.values()];
    const userIds = [...new Set(out.flatMap((g) => [g.userId, g.ownerId]).filter(Boolean))];
    if (userIds.length > 0) {
      const users = await getUsersByIds(userIds).catch(() => new Map<string, { name?: string }>());
      for (const g of out) {
        const u = users.get(g.userId);
        if (u) g.userName = g.userName || u.name || "";
        const o = users.get(g.ownerId);
        if (o) g.ownerName = g.ownerName || o.name || "";
      }
    }
    return out.sort((a, b) => b.createdAt - a.createdAt);
  }

  /**
   * 删除一条私密通话录像（含文件）。
   * 注意：只允许管理后台调用，权限由控制器守卫。
   */
  async remove(recordingId: string): Promise<{ ok: true }> {
    const raw = await redis().hgetall(Keys.recording(recordingId));
    if (!raw?.id) throw new BizException(ErrorCode.NOT_FOUND, "录像不存在", 404);
    if (raw.kind === "pv_call") {
      const fileName = raw.fileName ?? "";
      if (fileName) {
        const root = path.resolve(config.recordingDir);
        const abs = path.resolve(root, fileName);
        if (abs.startsWith(root + path.sep)) fs.rmSync(abs, { force: true });
      }
    }
    await redisPipeline((p) => {
      p.del(Keys.recording(recordingId));
      if (raw.kind === "pv_call") p.zrem(Keys.pvRecordings, recordingId);
      else if (raw.roomId) p.zrem(`room:recordings:${raw.roomId}`, recordingId);
    });
    return { ok: true };
  }
}
