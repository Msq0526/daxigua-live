import { Body, Controller, Post, Query } from "@nestjs/common";
import { mapStreamKeyToRoomId, setRoomStatus } from "../common/room-store";
import { redis } from "../common/redis";
import { Keys } from "@starlive/shared";
import { StreamService } from "./stream.service";

@Controller("stream")
export class StreamController {
  constructor(private readonly stream: StreamService) {}

  /**
   * MediaMTX / SRS 推流鉴权钩子。
   * MediaMTX 配置 authMethod: http 时，会在推流/拉流前请求本接口，
   * 携带 ?action=publish|read&path={streamKey} 等参数。
   * 返回 200 即允许，403 拒绝。
   */
  @Post("hook")
  async hook(
    @Query() query: Record<string, string>,
    @Body() body: Record<string, unknown>,
  ) {
    const params = { ...query, ...(body as Record<string, string>) };
    const action = params.action;
    const path = params.path ?? params.streamKey ?? "";

    if (path && (action === "publish" || action === "unpublish")) {
      const roomId = await mapStreamKeyToRoomId(path);
      if (roomId) {
        // 开播权限收口：房间路径推流前校验房主 broadcast 权限，无权限拒绝推流
        if (action === "publish") {
          const room = await this.roomOwner(roomId);
          if (room) {
            const { hasPerm } = await import("../common/user-perms");
            if (!(await hasPerm(room.ownerId, "broadcast"))) {
              return { allowed: false };
            }
            // 开播：全局录播开关 + 房间级 record_enabled 都开启才入队录制
            await this.enqueueRecordingIfEnabled(roomId, path);
            // 开播：建直播场次（收益按场次聚合）
            const { startLiveSession } = await import("../common/live-session-store");
            await startLiveSession(roomId, room.ownerId, room.title ?? undefined).catch(() => undefined);
          }
        } else {
          // 关播：封盘当前场次（结束时间 + 累计收益定格）
          const { endLiveSession } = await import("../common/live-session-store");
          await endLiveSession(roomId).catch(() => undefined);
        }
        await setRoomStatus(roomId, action === "publish" ? "active" : "idle");
      }
    }

    void this.stream;
    return { allowed: true };
  }

  /** 开播时判断录播开关：全局 recordingEnabled（Redis system:features）与房间 record_enabled 同时为真才入队 */
  private async enqueueRecordingIfEnabled(roomId: string, streamKey: string): Promise<void> {
    try {
      const { getRoom } = await import("../common/room-store");
      const room = await getRoom(roomId);
      if (!room?.recordEnabled) return;
      const raw = await redis().hgetall(Keys.systemFeatures);
      const globalOn = (raw.recordingEnabled ?? "false") === "true";
      if (!globalOn) return;
      await redis().lpush(Keys.queueRecording, JSON.stringify({ type: "recording", roomId, streamKey }));
    } catch {
      /* 入队失败不阻断推流（录播是增强项） */
    }
  }

  /** 房间 → 房主（mic_* / ext_* 非房间路径查不到房间，直接放行） */
  private async roomOwner(roomId: string): Promise<{ ownerId: string; title?: string } | null> {
    const { getRoom } = await import("../common/room-store");
    const room = await getRoom(roomId);
    return room ? { ownerId: room.ownerId, title: room.title } : null;
  }
}
