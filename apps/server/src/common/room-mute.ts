import { Keys } from "@starlive/shared";
import { redis, redisPipeline } from "./redis";

/**
 * 直播间禁言（只影响在这个房间里发弹幕）+ 房间治理日志。
 * 房管手动禁言和「刷屏自动禁言」都写这里，读的地方只有一处：发弹幕时的检查。
 *
 * 禁言名单（hash）：身份 → 到期时间。数字 = 到期时间戳（ms）；"0" = 永久；"-1" = 本场（下播自动解除）。
 */

/** 禁言时长：大于 0 = 定时（秒）；0 = 永久；-1 = 本场 */
export type MuteDuration = number;

/** 「本场」的安全上限：下播事件没收到时，最多也就禁这么久 */
const SESSION_MUTE_CAP_SEC = 24 * 3600;

const listKey = (roomId: string) => `${Keys.room(roomId)}:muted:list`;

/** 身份 = 用户 ID 或游客 ID（和发弹幕时的 identity 同一个口径） */
export function muteIdentity(target: { userId?: string; guestId?: string }): string | null {
  return target.userId ?? target.guestId ?? null;
}

/** 禁言某人。identity 为空时什么都不做（没有身份就没法禁） */
export async function setRoomMute(roomId: string, identity: string, durationSec: MuteDuration): Promise<void> {
  const key = Keys.roomMuted(roomId, identity);
  if (durationSec > 0) {
    const until = Date.now() + durationSec * 1000;
    await redis().set(key, "1", "EX", durationSec);
    await redis().hset(listKey(roomId), identity, String(until));
    return;
  }
  if (durationSec === 0) {
    await redis().set(key, "1");
    await redis().hset(listKey(roomId), identity, "0");
    return;
  }
  await redis().set(key, "1", "EX", SESSION_MUTE_CAP_SEC);
  await redis().hset(listKey(roomId), identity, "-1");
}

export async function clearRoomMute(roomId: string, identity: string): Promise<void> {
  await redisPipeline((p) => {
    p.del(Keys.roomMuted(roomId, identity));
    p.hdel(listKey(roomId), identity);
  });
}

/** 下播：解除所有「本场」禁言 */
export async function clearSessionMutes(roomId: string): Promise<void> {
  const raw = await redis().hgetall(listKey(roomId));
  const session = Object.entries(raw)
    .filter(([, v]) => v === "-1")
    .map(([identity]) => identity);
  if (session.length === 0) return;
  await redisPipeline((p) => {
    for (const identity of session) {
      p.del(Keys.roomMuted(roomId, identity));
      p.hdel(listKey(roomId), identity);
    }
  });
}

/** 房间治理日志（谁禁言了谁、谁被自动禁言……），最多留 200 条 */
export async function pushModerationLog(
  roomId: string,
  actorId: string,
  action: string,
  detail?: unknown,
): Promise<void> {
  await redisPipeline((p) => {
    p.lpush(Keys.roomModerationLog(roomId), JSON.stringify({ actorId, action, detail, ts: Date.now() }));
    p.ltrim(Keys.roomModerationLog(roomId), 0, 199);
  });
}
