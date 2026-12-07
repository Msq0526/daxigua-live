import { ErrorCode, Keys } from "@starlive/shared";
import { ROOM_MOD_PERMISSION, resolveAdmin } from "./admin";
import { BizException } from "./errors";
import { redis } from "./redis";

/**
 * 直播间里的「谁说了算」和「谁能进」。房间模块和内容治理模块共用这一份判定，
 * 避免两处各写一套、口径对不上。
 */

export type RoomAuthority = "owner" | "moderator" | "admin" | "roommod";

/**
 * 这个人在这个直播间里有没有房管权力，是哪一种：
 *   owner      房主
 *   moderator  房主任命的房管（只对这个房间有效）
 *   admin      超管 / 有内容治理权限的管理员
 *   roommod    持有「房管」权限点的账号（管理员在后台授的；在他所在的任何直播间都有效，但进不了后台）
 * 没有返回 null。导入的直播间仅可观看，谁都没有房管权力。
 */
export async function roomAuthority(
  roomId: string,
  ownerId: string,
  actorId: string | undefined,
  roomType?: string,
): Promise<RoomAuthority | null> {
  if (!actorId) return null;
  // 导入的直播间不能发弹幕，也就没有要管的东西
  if (roomType === "redirect") return null;
  if (ownerId === actorId) return "owner";
  if (await redis().sismember(Keys.roomModerators(roomId), actorId)) return "moderator";
  const a = await resolveAdmin(actorId).catch(() => null);
  if (!a) return null;
  if (a.isSuperAdmin || a.permissions.includes("*") || a.permissions.includes("moderation.*")) {
    return "admin";
  }
  return a.permissions.includes(ROOM_MOD_PERMISSION) ? "roommod" : null;
}

/** 要有房管权力才能继续，没有就拒绝 */
export async function requireRoomAuthority(
  roomId: string,
  actorId: string | undefined,
): Promise<{ authority: RoomAuthority; room: { id: string; ownerId: string; roomType?: string } }> {
  const { getRoom } = await import("./room-store");
  const room = await getRoom(roomId);
  if (!room) throw new BizException(ErrorCode.NOT_FOUND, "房间不存在", 404);
  if (room.roomType === "redirect") {
    throw new BizException(ErrorCode.FORBIDDEN, "该直播间仅可观看，没有需要管理的内容", 403);
  }
  const authority = await roomAuthority(room.id, room.ownerId, actorId, room.roomType);
  if (!authority) throw new BizException(ErrorCode.FORBIDDEN, "你在这个直播间没有管理权限", 403);
  return { authority, room };
}

/**
 * 进房准入：被踢出的在时限内不能再进，被拉黑的永远不能进。
 * /room/get、观看心跳、WebSocket 进房都要过这一道（三处都查，绕开哪一处都进不来）。
 */
export async function assertRoomEntry(
  roomId: string,
  identity: { userId?: string; guestId?: string },
): Promise<void> {
  const id = identity.userId ?? identity.guestId;
  if (!id) return;
  const r = redis();
  const [blacklisted, kickedLeft] = await Promise.all([
    r.sismember(Keys.roomBlacklist(roomId), id),
    r.ttl(Keys.roomKicked(roomId, id)),
  ]);
  if (blacklisted) {
    throw new BizException(ErrorCode.ROOM_BLACKLISTED, "你已被房主拉黑，无法进入这个直播间", 403);
  }
  if (kickedLeft > 0) {
    const min = Math.max(1, Math.ceil(kickedLeft / 60));
    throw new BizException(ErrorCode.ROOM_KICKED, `你已被踢出直播间，${min} 分钟后才能再进`, 403);
  }
}

/** 这个人现在能不能进这个房间（只判断，不抛错；进房接口用它给前端明确的原因） */
export async function roomEntryDenial(
  roomId: string,
  identity: { userId?: string; guestId?: string },
): Promise<"blacklisted" | "kicked" | null> {
  try {
    await assertRoomEntry(roomId, identity);
    return null;
  } catch (e) {
    const code = (e as { code?: number }).code;
    if (code === ErrorCode.ROOM_BLACKLISTED) return "blacklisted";
    if (code === ErrorCode.ROOM_KICKED) return "kicked";
    throw e;
  }
}
