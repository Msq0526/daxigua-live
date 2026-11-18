import { ErrorCode, type Room } from "@starlive/shared";
import { BizException } from "./errors";
import { getRoom } from "./room-store";

/**
 * 引流观看房（room_type=redirect）全局封锁（服务端强制）：
 * 弹幕/礼物/连麦一律拒绝，仅可观看。文案统一「引流直播间仅可观看」，前端零露出由前端保证。
 */
export const REDIRECT_ROOM_DENY_MESSAGE = "该直播间仅可观看";

/** 房间是 redirect 类型时抛 403 业务异常；normal 房直接放行 */
export async function assertNotRedirectRoom(roomId: string, action: string): Promise<Room> {
  const room = await getRoom(roomId);
  if (!room) throw new BizException(ErrorCode.NOT_FOUND, "房间不存在");
  if (room.roomType === "redirect") {
    throw new BizException(ErrorCode.FORBIDDEN, REDIRECT_ROOM_DENY_MESSAGE, 403);
  }
  return room;
}

/** 已持有 room 对象时的同步判定（避免重复查库） */
export function isRedirectRoom(room: Room | null | undefined): boolean {
  return room?.roomType === "redirect";
}
