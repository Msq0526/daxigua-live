import { Body, Controller, Post, Query } from "@nestjs/common";
import { createHmac, timingSafeEqual } from "crypto";
import { getRoom, mapStreamKeyToRoomId, setRoomStatus } from "../common/room-store";
import { redis } from "../common/redis";
import { Keys } from "@starlive/shared";
import { getMicApplication } from "../common/mic-store";
import { getExternalSource } from "../external/external-store";
import { getPrivateCall } from "../private-call/pv-store";
import { StreamService } from "./stream.service";

/** MediaMTX hook 请求鉴权（审计 C2 修复）：共享密钥 HMAC 校验，防外部伪造 publish/unpublish */
function verifyHookSignature(query: Record<string, string>, body: Record<string, unknown>): boolean {
  // 直读 env（config.ts 由并行修复任务占用）；未配置密钥时保持旧行为（本地开发零配置可用），生产建议必配
  const secret = process.env.STREAM_HOOK_SECRET;
  if (!secret) return true;
  const provided = String(query.sig ?? body.sig ?? "");
  if (!provided) return false;
  const path = String(query.path ?? body.path ?? query.streamKey ?? body.streamKey ?? "");
  const action = String(query.action ?? body.action ?? "");
  const expected = createHmac("sha256", secret).update(`${action}:${path}`).digest("hex");
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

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

    // C2 修复：先验签（配置了 STREAM_HOOK_SECRET 时无效签名直接拒绝）
    if (!verifyHookSignature(query, body)) {
      return { allowed: false };
    }

    if (path && (action === "publish" || action === "unpublish")) {
      // C2 修复：路径分类鉴权 —— mic_/ext_/mix_ 是服务端自管路径，校验对应记录存在；
      // 其余路径必须能映射到房间，未知路径一律拒绝（原来恒 allowed:true 等于任何流都能推）
      if (/^mic_/.test(path)) {
        const appId = path.slice(4);
        const app = await getMicApplication(appId).catch(() => undefined);
        if (!app) return { allowed: false };
        return { allowed: true };
      }
      if (/^ext_/.test(path)) {
        const src = await getExternalSource(path.slice(4)).catch(() => null);
        if (!src) return { allowed: false };
        return { allowed: true };
      }
      if (/^mix_/.test(path)) {
        // 混流路径由 MixService 服务端自行推流，hook 不做房间级处理
        return { allowed: true };
      }

      if (/^pv_/.test(path)) {
        // 1v1 私密通话路径（pv_<callId>）：PrivateCallService 服务端接流。
        // publish = 发起者 WHIP 推流（须 active）；read = 主播/后台监看（call 存在即可，
        // URL 隐私由鉴权接口下发控制）
        const call = await getPrivateCall(path.slice(3)).catch(() => null);
        if (!call) return { allowed: false };
        if (action === 'publish' && call.status !== 'active') return { allowed: false };
        return { allowed: true };
      }

      if (/^od_/.test(path)) {
        // 按需转推路径（od_<roomId>）：OnDemandPullService 服务端自行推流，
        // 仅校验 roomId 对应 redirect 频道房存在（不参与主播开播权限/录播/场次统计）
        const roomId = path.slice(3);
        const room = await getRoom(roomId).catch(() => null);
        if (!room || room.roomType !== "redirect") return { allowed: false };
        return { allowed: true };
      }

      const roomId = await mapStreamKeyToRoomId(path);
      if (!roomId) {
        // 未知路径（不在房间/mic/ext/mix 体系内）拒绝推流
        return { allowed: false };
      }
      {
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
