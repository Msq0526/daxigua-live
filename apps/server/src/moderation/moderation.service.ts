import { Injectable, type OnModuleInit } from "@nestjs/common";
import { ErrorCode, Keys } from "@starlive/shared";
import { genId } from "../common/audit";
import { BizException } from "../common/errors";
import { EVT, eventBus, publishEvent } from "../common/event-bus";
import { revokeRoomPlaySession } from "../common/play-session";
import { roomAuthority, type RoomAuthority } from "../common/room-authority";
import { clearRoomMute, clearSessionMutes, muteIdentity, pushModerationLog, setRoomMute } from "../common/room-mute";
import { redis } from "../common/redis";
import { getRoom, removeViewer } from "../common/room-store";

/** 被踢出后多久不能再进这个房间（秒） */
export const KICK_DURATION_SEC = 600;
/** 可选的禁言时长（秒）：10 分钟 / 1 小时 / 本场（下播自动解除，用 -1 表示）/ 永久（0） */
export const MUTE_CHOICES_SEC = [600, 3600, -1, 0] as const;
/** 定时禁言的上限（30 天），防止手滑传个天文数字变成事实上的永久 */
const MAX_MUTE_SEC = 30 * 24 * 3600;

/**
 * 直播间内容治理：谁能管（房主 / 房管 / 有内容治理权限的管理员 / 持有「房管」权限点的账号），
 * 能做什么（禁言、踢出、拉黑），以及房间治理日志、举报。
 *
 * 权力边界（用户拍板）：
 * - 只对所在的这个直播间有效；导入的直播间仅可观看、不能发弹幕，也就没有要管的东西；
 * - 房管（房主任命的，或者持有「房管」权限点的）只能管普通观众：不能对房主、别的房管、管理员操作；
 * - 只有房主（和有内容治理权限的管理员）能任命 / 撤销房管。
 * 「谁有房管权力」的判定在 common/room-authority.ts，房间模块（进房时告诉前端能不能管）用的是同一份。
 */
@Injectable()
export class ModerationService implements OnModuleInit {
  onModuleInit(): void {
    // 下播：「本场」禁言到此为止
    eventBus.on(EVT.ROOM_STATUS, (msg: { roomId?: string; status?: string }) => {
      if (msg?.roomId && msg.status === "idle") {
        void clearSessionMutes(msg.roomId).catch(() => undefined);
      }
    });
  }

  /** 要有房管权力才能继续；返回是哪一种 */
  async requirePrivilege(roomId: string, actorId: string | undefined): Promise<RoomAuthority> {
    const room = await getRoom(roomId);
    if (!room) throw new BizException(ErrorCode.NOT_FOUND, "房间不存在", 404);
    if (room.roomType === "redirect") {
      throw new BizException(ErrorCode.FORBIDDEN, "该直播间仅可观看，没有需要管理的内容", 403);
    }
    const authority = await roomAuthority(room.id, room.ownerId, actorId, room.roomType);
    if (!authority) throw new BizException(ErrorCode.FORBIDDEN, "你在这个直播间没有管理权限", 403);
    return authority;
  }

  /** 只有房主 / 有内容治理权限的管理员能任命和撤销房管 */
  private async requireOwnerOrAdmin(roomId: string, actorId: string): Promise<void> {
    const authority = await this.requirePrivilege(roomId, actorId);
    if (authority !== "owner" && authority !== "admin") {
      throw new BizException(ErrorCode.FORBIDDEN, "只有房主可以任命或撤销房管", 403);
    }
  }

  async addModerator(roomId: string, actorId: string, targetUserId: string) {
    await this.requireOwnerOrAdmin(roomId, actorId);
    if (!targetUserId) throw new BizException(ErrorCode.INVALID_AMOUNT, "请选择要任命的人");
    const room = await getRoom(roomId);
    if (room?.ownerId === targetUserId) {
      throw new BizException(ErrorCode.INVALID_AMOUNT, "房主不需要任命");
    }
    await redis().sadd(Keys.roomModerators(roomId), targetUserId);
    await this.log(roomId, actorId, "add_moderator", { identity: targetUserId, name: await this.nameOf(targetUserId) });
    return { ok: true };
  }

  async removeModerator(roomId: string, actorId: string, targetUserId: string) {
    await this.requireOwnerOrAdmin(roomId, actorId);
    await redis().srem(Keys.roomModerators(roomId), targetUserId);
    await this.log(roomId, actorId, "remove_moderator", { identity: targetUserId, name: await this.nameOf(targetUserId) });
    return { ok: true };
  }

  async listModerators(roomId: string) {
    const ids = await redis().smembers(Keys.roomModerators(roomId));
    if (ids.length === 0) return [];
    const { getUsersByIds } = await import("../common/user-store");
    const map = await getUsersByIds(ids);
    return ids.map((id) => {
      const u = map.get(id);
      return { id, name: u ? (u.name ?? u.username) : id, avatarUrl: u?.avatarUrl };
    });
  }

  /**
   * 禁言（只影响在这个房间里发弹幕）。
   * durationSec：大于 0 = 定时；0 = 永久；-1 = 本场（下播自动解除）。
   */
  async mute(
    roomId: string,
    actorId: string,
    target: { userId?: string; guestId?: string },
    durationSec: number = 0,
  ) {
    const authority = await this.requirePrivilege(roomId, actorId);
    const identity = await this.assertTarget(roomId, authority, target);
    const dur = Math.trunc(Number(durationSec) || 0);
    if (dur < -1 || dur > MAX_MUTE_SEC) {
      throw new BizException(ErrorCode.INVALID_AMOUNT, "禁言时长不对");
    }
    await setRoomMute(roomId, identity, dur);
    const name = await this.targetName(target);
    await this.log(roomId, actorId, "mute", { identity, name, durationSec: dur });
    publishEvent(EVT.MUTE, { roomId, userId: target.userId, guestId: target.guestId, durationSec: dur > 0 ? dur : 0 });
    return { ok: true, identity };
  }

  async unmute(roomId: string, actorId: string, identity: string) {
    await this.requirePrivilege(roomId, actorId);
    if (!identity) throw new BizException(ErrorCode.INVALID_AMOUNT, "目标无效");
    await clearRoomMute(roomId, identity);
    await this.log(roomId, actorId, "unmute", { identity, name: await this.nameOf(identity) });
    return { ok: true };
  }

  /**
   * 踢出直播间：立刻断掉他手上的播放凭据、从在线名单摘掉、通知他的客户端退出，
   * 并在一段时间内不许再进（进房 / 心跳 / WebSocket 进房三处都会拒）。
   */
  async kick(roomId: string, actorId: string, target: { userId?: string; guestId?: string }) {
    const authority = await this.requirePrivilege(roomId, actorId);
    const identity = await this.assertTarget(roomId, authority, target);
    const until = Date.now() + KICK_DURATION_SEC * 1000;
    await redis().set(Keys.roomKicked(roomId, identity), "1", "EX", KICK_DURATION_SEC);
    await this.eject(roomId, target);
    await this.log(roomId, actorId, "kick", { identity, name: await this.targetName(target), durationSec: KICK_DURATION_SEC });
    publishEvent(EVT.ROOM_KICK, { roomId, userId: target.userId, guestId: target.guestId, until, permanent: false });
    return { ok: true, identity, until };
  }

  /** 拉黑：永远不能进这个直播间（同时永久禁言，双保险） */
  async blacklist(roomId: string, actorId: string, target: { userId?: string; guestId?: string }) {
    const authority = await this.requirePrivilege(roomId, actorId);
    const identity = await this.assertTarget(roomId, authority, target);
    await redis().sadd(Keys.roomBlacklist(roomId), identity);
    await setRoomMute(roomId, identity, 0);
    await this.eject(roomId, target);
    await this.log(roomId, actorId, "blacklist", { identity, name: await this.targetName(target) });
    publishEvent(EVT.ROOM_KICK, { roomId, userId: target.userId, guestId: target.guestId, permanent: true });
    return { ok: true, identity };
  }

  async unblacklist(roomId: string, actorId: string, identity: string) {
    await this.requirePrivilege(roomId, actorId);
    if (!identity) throw new BizException(ErrorCode.INVALID_AMOUNT, "目标无效");
    await redis().srem(Keys.roomBlacklist(roomId), identity);
    await this.log(roomId, actorId, "unblacklist", { identity, name: await this.nameOf(identity) });
    return { ok: true };
  }

  /** 房间黑名单：只给有房管权力的人看 */
  async blacklistUsers(roomId: string, actorId?: string) {
    await this.requirePrivilege(roomId, actorId);
    const ids = await redis().smembers(Keys.roomBlacklist(roomId));
    return Promise.all(ids.map(async (identity) => ({ identity, name: await this.nameOf(identity) })));
  }

  /**
   * 房管只能管普通观众：不能对房主、别的房管、管理员操作。
   * 返回目标的身份（用户 ID / 游客 ID）。
   */
  private async assertTarget(
    roomId: string,
    authority: RoomAuthority,
    target: { userId?: string; guestId?: string },
  ): Promise<string> {
    const identity = muteIdentity(target);
    if (!identity) throw new BizException(ErrorCode.INVALID_AMOUNT, "目标无效");
    if (authority === "moderator" || authority === "roommod") {
      const room = await getRoom(roomId);
      if (!room) throw new BizException(ErrorCode.NOT_FOUND, "房间不存在", 404);
      if (target.userId && (await roomAuthority(roomId, room.ownerId, target.userId, room.roomType)) !== null) {
        throw new BizException(ErrorCode.FORBIDDEN, "不能对房主或其他房管操作", 403);
      }
    }
    return identity;
  }

  /** 断流 + 从在线名单摘掉：被踢出 / 拉黑的人马上看不到画面 */
  private async eject(roomId: string, target: { userId?: string; guestId?: string }): Promise<void> {
    await Promise.all([
      removeViewer(roomId, target).catch(() => undefined),
      target.userId ? revokeRoomPlaySession(`u:${target.userId}`, roomId).catch(() => undefined) : Promise.resolve(),
      target.guestId ? revokeRoomPlaySession(`g:${target.guestId}`, roomId).catch(() => undefined) : Promise.resolve(),
    ]);
  }

  private async targetName(target: { userId?: string; guestId?: string }): Promise<string> {
    return this.nameOf(muteIdentity(target) ?? "");
  }

  /** 身份 → 给管理员看的名字：注册用户取昵称，游客只显示「游客_xxxx」 */
  private async nameOf(identity: string): Promise<string> {
    if (!identity) return "";
    if (!identity.startsWith("u_")) return `游客_${identity.slice(-4)}`;
    const { getUserById } = await import("../common/user-store");
    const u = await getUserById(identity).catch(() => null);
    return u ? (u.name ?? u.username ?? identity) : identity;
  }

  /** 房间禁言名单：仅房主 / 房管 / 有内容治理权限的管理员 */
  async mutedUsers(roomId: string, actorId?: string) {
    await this.requirePrivilege(roomId, actorId);
    const raw = await redis().hgetall(`${Keys.room(roomId)}:muted:list`);
    const now = Date.now();
    // 先按是否仍生效过滤，再一次取回注册用户的昵称
    const active = Object.entries(raw).filter(
      ([, expiresAt]) => expiresAt === "0" || expiresAt === "-1" || Number(expiresAt) > now,
    );
    const { getUsersByIds } = await import("../common/user-store");
    const userIds = active.map(([identity]) => identity).filter((id) => id.startsWith("u_"));
    const map = await getUsersByIds(userIds);
    return active.map(([identity, expiresAt]) => {
      const u = identity.startsWith("u_") ? map.get(identity) : null;
      return {
        identity,
        name: u ? (u.name ?? u.username) : `游客_${identity.slice(-4)}`,
        // -1 = 本场（下播自动解除）；0 = 永久；其它 = 到期时间戳
        expiresAt: expiresAt === "0" ? 0 : expiresAt === "-1" ? -1 : Number(expiresAt),
      };
    });
  }

  /** 房间治理日志（谁禁言了谁等）：仅房主 / 房管 / 有内容治理权限的管理员 */
  async moderationLog(roomId: string, actorId?: string, limit = 50) {
    await this.requirePrivilege(roomId, actorId);
    const entries = await redis().lrange(Keys.roomModerationLog(roomId), 0, limit - 1);
    return entries
      .map((e) => {
        try {
          return JSON.parse(e);
        } catch {
          return null;
        }
      })
      .filter(Boolean);
  }

  async createReport(input: {
    reporterId: string;
    roomId: string;
    danmakuId?: string;
    targetUserId?: string;
    reason: string;
  }) {
    const id = genId("rpt_");
    const { redisPipeline } = await import("../common/redis");
    await redisPipeline((p) => {
      p.hset(`report:${id}`, {
        id,
        reporterId: input.reporterId,
        roomId: input.roomId,
        danmakuId: input.danmakuId ?? "",
        targetUserId: input.targetUserId ?? "",
        reason: input.reason ?? "",
        status: "pending",
        createdAt: String(Date.now()),
      });
      p.zadd("reports:all", Date.now(), id);
    });
    return { id };
  }

  async listReports(status?: string) {
    const { redisPipeline } = await import("../common/redis");
    const ids = await redis().zrevrange("reports:all", 0, 99);
    if (ids.length === 0) return [];
    const rows = await redisPipeline<Record<string, string>>((p) => {
      for (const id of ids) p.hgetall(`report:${id}`);
    });
    return rows.filter((r) => r && r.id).filter((r) => !status || r.status === status);
  }

  async processReport(reportId: string, action: "resolve" | "dismiss", adminId: string) {
    const key = `report:${reportId}`;
    const exists = await redis().exists(key);
    if (!exists) throw new BizException(ErrorCode.NOT_FOUND, "举报不存在");
    await redis().hset(key, {
      status: action === "resolve" ? "resolved" : "dismissed",
      processedBy: adminId,
      processedAt: String(Date.now()),
    });
    return { ok: true };
  }

  private async log(roomId: string, actorId: string, action: string, detail?: unknown) {
    await pushModerationLog(roomId, actorId, action, detail);
  }
}
