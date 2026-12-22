import {
  ConnectedSocket,
  MessageBody,
  OnGatewayConnection,
  OnGatewayDisconnect,
  SubscribeMessage,
  WebSocketGateway,
  WebSocketServer,
} from "@nestjs/websockets";
import { createHash } from "crypto";
import { Server, Socket } from "socket.io";
import { config } from "../config/config";
import { EVT, eventBus, INTERNAL_EVENTS, publishEvent } from "../common/event-bus";
import { verifySessionToken } from "../common/guards";
import { guestIdOfHandshake } from "../common/guest-identity";
import { buildEntryEffect } from "../common/level-store";
import { getRoom } from "../common/room-store";
import { hasAdminAccess, resolveAdmin } from "../common/admin";
import { isUserSocialEnabled, maskNickname } from "../common/social";
import { getUserById } from "../common/user-store";
import {
  WS_EVENTS,
  type DanmakuMessage,
  type JoinRoomPayload,
  type PrivateCallMessage,
  type RoomEntryMessage,
  type RoomKickMessage,
} from "@starlive/shared";

function roomKey(roomId: string): string {
  return `room:${roomId}`;
}

/** 个人定向房间（房主看完整弹幕/进场信息）与后台管理员房间（只要持任意后台权限就加入） */
function userKey(userId: string): string {
  return `user:${userId}`;
}
const ADMIN_FULL_ROOM = "audience:admins";

function hashPassword(pwd: string): string {
  return createHash("sha256").update(pwd).digest("hex");
}

/** 从 Socket.IO 握手解析登录用户 ID（未登录返回 undefined）
 *  优先 handshake.auth.token（App/RN 推荐），其次 Authorization 头，最后 Cookie（Web） */
async function resolveUserId(client: Socket): Promise<string | undefined> {
  const authToken = (client.handshake.auth as { token?: string } | undefined)?.token;
  if (authToken) {
    const payload = await verifySessionToken(authToken);
    return payload?.sub;
  }

  const authHeader = client.handshake.headers.authorization;
  if (authHeader) {
    const m = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
    if (m) {
      const payload = await verifySessionToken(m[1].trim());
      return payload?.sub;
    }
  }

  const header = client.handshake.headers.cookie;
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const name = part.slice(0, idx).trim();
    if (name !== config.sessionCookie) continue;
    const token = decodeURIComponent(part.slice(idx + 1).trim());
    const payload = await verifySessionToken(token);
    return payload?.sub;
  }
  return undefined;
}

@WebSocketGateway({ cors: { origin: "*", credentials: true } })
export class RealtimeGateway implements OnGatewayConnection, OnGatewayDisconnect {
  @WebSocketServer()
  server!: Server;

  onModuleInit(): void {
    // 订阅业务事件总线 → 广播到对应房间（事件名与 EVT 一致）
    for (const eventName of Object.values(EVT)) {
      // PV_UPDATED 绝不走房间广播（见下方定向投递）；SYSTEM_RELOAD 是全站广播；ROOM_KICK 另有处理；
      // DANMAKU / ROOM_ENTRY 要按接收者区分昵称是否打码，走下方定向投递
      if (
        eventName === EVT.SYSTEM_RELOAD ||
        eventName === EVT.PV_UPDATED ||
        eventName === EVT.ROOM_KICK ||
        eventName === EVT.DANMAKU ||
        eventName === EVT.ROOM_ENTRY
      ) {
        continue;
      }
      eventBus.on(eventName, (payload: { roomId?: string }) => {
        if (payload?.roomId) {
          this.emitToRoom(payload.roomId, eventName, payload);
        }
      });
    }
    // 弹幕 / 进场提示：社交关闭时普通观众与游客看到打码昵称，房主和后台管理员看到完整昵称
    eventBus.on(EVT.DANMAKU, (payload: DanmakuMessage) => {
      void this.emitWithNicknamePrivacy(EVT.DANMAKU, payload);
    });
    eventBus.on(EVT.ROOM_ENTRY, (payload: RoomEntryMessage) => {
      void this.emitWithNicknamePrivacy(EVT.ROOM_ENTRY, payload);
    });
    // 踢出 / 拉黑：先把事件告诉房间里的人（本人的客户端收到后自己退出），
    // 再把这个人的连接从房间里摘掉——他不退的话，之后也就收不到这个房间的弹幕了
    eventBus.on(EVT.ROOM_KICK, (payload: RoomKickMessage) => {
      if (!payload?.roomId) return;
      this.emitToRoom(payload.roomId, EVT.ROOM_KICK, payload);
      if (payload.userId || payload.guestId) void this.removeUserFromRoom(payload.roomId, payload);
    });
    // 1v1 私密通话事件：只投递给通话双方（发起者 + 房主）的 socket。
    // 载荷含 callId，而 callId 可直接拼出通话流地址（/hls/pv_<callId>/… 且流地址不鉴权）——
    // 广播给全房间等于把「私密」通话变成全房可见，违背功能的核心约定。
    eventBus.on(EVT.PV_UPDATED, (payload: PrivateCallMessage) => {
      void this.emitToCallParticipants(payload);
    });
    // 全站广播：强制所有在线页面刷新（维护模式切换 / 管理员手动触发）
    eventBus.on(EVT.SYSTEM_RELOAD, (payload) => {
      this.server.emit(EVT.SYSTEM_RELOAD, payload);
    });
    // 登录态吊销（封禁 / 禁用 / 重置密码 / 改密）：立即断开该用户的全部长连接，
    // 否则被封禁的账号在断线重连前仍能靠已有连接收弹幕、继续挂在房间里。
    eventBus.on(INTERNAL_EVENTS.SESSIONS_REVOKED, (payload: { userId?: string }) => {
      if (payload?.userId) void this.disconnectUser(payload.userId);
    });
  }

  handleConnection(client: Socket): void {
    // 握手时就记录归属用户：未进房间的连接在登录态被吊销时也要能被找到并断开
    void resolveUserId(client)
      .then(async (userId) => {
        client.data.userId = userId;
        await this.joinAudienceRooms(client, userId);
      })
      .catch(() => undefined);
  }

  /** 加入个人房间（房主）和管理员房间（管理员），用于接收未打码的弹幕/进场信息 */
  private async joinAudienceRooms(client: Socket, userId: string | undefined): Promise<void> {
    if (!userId) return;
    await client.join(userKey(userId));
    try {
      if (hasAdminAccess(await resolveAdmin(userId))) {
        await client.join(ADMIN_FULL_ROOM);
      }
    } catch {
      /* 查权限失败按普通用户处理（只看打码版） */
    }
  }

  handleDisconnect(client: Socket): void {
    void client;
  }

  /** 断开某用户的全部 WebSocket 连接（仅在登录态吊销这类低频事件上触发） */
  private async disconnectUser(userId: string): Promise<void> {
    try {
      const sockets = await this.server.fetchSockets();
      for (const s of sockets) {
        if ((s.data as { userId?: string } | undefined)?.userId === userId) s.disconnect(true);
      }
    } catch {
      /* 取不到 socket 列表时静默：HTTP 侧已拒绝，长连接会在下次重连握手时被拒 */
    }
  }

  /**
   * 把某个人的连接从某个房间里摘掉（被踢出 / 拉黑后不再收到这个房间的任何事件）。
   * 登录用户按账号认；游客按握手 Cookie 里服务端签发的游客身份认（进房时记在 client.data.guestId）。
   */
  private async removeUserFromRoom(
    roomId: string,
    target: { userId?: string; guestId?: string },
  ): Promise<void> {
    try {
      const sockets = await this.server.to(roomKey(roomId)).fetchSockets();
      for (const s of sockets) {
        const d = s.data as { userId?: string; guestId?: string } | undefined;
        // 登录用户按账号认；游客按游客身份认（已登录的连接即使带着同一个游客 Cookie 也不算）
        const hit = target.userId
          ? d?.userId === target.userId
          : !!target.guestId && !d?.userId && d?.guestId === target.guestId;
        if (hit) s.leave(roomKey(roomId));
      }
    } catch {
      /* 取不到就算了：他的 HTTP 进房 / 心跳都会被拒，再进房时 join 还会再查一遍 */
    }
  }

  @SubscribeMessage(WS_EVENTS.JOIN_ROOM)
  async handleJoinRoom(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: JoinRoomPayload,
  ): Promise<void> {
    const room = await getRoom(payload.roomId);
    if (!room) {
      client.emit("join_denied", { roomId: payload.roomId, reason: "unavailable" });
      return;
    }
    const userId = await resolveUserId(client);
    // 游客按握手 Cookie 里服务端签发的身份认（清本地存储换不了）
    const guestId = userId ? undefined : guestIdOfHandshake(client.handshake.headers.cookie);
    // 被房主 / 房管踢出（时限内）、拉黑的人不能再加入这个房间
    if (userId || guestId) {
      const { roomEntryDenial } = await import("../common/room-authority");
      const denied = await roomEntryDenial(payload.roomId, { userId, guestId }).catch(() => null);
      if (denied) {
        client.emit("join_denied", { roomId: payload.roomId, reason: denied });
        return;
      }
    }
    // 维护门禁（H4）：维护开启时普通用户禁止进房，超管放行巡查
    const { assertNotMaintenanceForUser } = await import("../common/maintenance");
    try {
      await assertNotMaintenanceForUser(userId);
    } catch {
      client.emit("join_denied", { roomId: payload.roomId, reason: "maintenance" });
      return;
    }
    // admin 可进入任意直播间巡查（含被封禁房间）
    const admin = userId ? await resolveAdmin(userId) : null;
    const isAdmin = !!admin && admin.isSuperAdmin;
    if (room.banned && !isAdmin) {
      client.emit("join_denied", { roomId: payload.roomId, reason: "unavailable" });
      return;
    }
    // 私密房间：校验密码（房主/admin 豁免）
    if (room.passwordHash) {
      const isOwner = userId !== undefined && userId === room.ownerId;
      const passwordOk =
        typeof payload.password === "string" &&
        hashPassword(payload.password) === room.passwordHash;
      if (!isOwner && !isAdmin && !passwordOk) {
        client.emit("join_denied", { roomId: payload.roomId, reason: "password" });
        return;
      }
    }
    // 单 socket 只属于一个直播间：加入新房前退出旧房，杜绝弹幕串台
    const prevRoomId = client.data.roomId as string | undefined;
    if (prevRoomId && prevRoomId !== payload.roomId) {
      client.leave(roomKey(prevRoomId));
    }
    client.join(roomKey(payload.roomId));
    client.data.roomId = payload.roomId;
    // 记录 socket 归属用户：私密通话等「仅当事人可见」的事件按此定向投递；
    // 游客身份记下来，是为了被踢出 / 拉黑时能把他的连接也从房间里摘掉
    client.data.userId = userId;
    client.data.guestId = guestId;
    await this.joinAudienceRooms(client, userId);

    // 进场提示广播：登录用户携带等级/进场特效档位（admin 恒 VIP10 最高档）
    if (userId) {
      const user = await getUserById(userId);
      const effect = await buildEntryEffect(userId);
      const msg: RoomEntryMessage = {
        roomId: payload.roomId,
        userId,
        name: user?.name ?? user?.username ?? userId,
        avatar: user?.avatarUrl,
        ...effect,
        ts: Date.now(),
      };
      publishEvent(EVT.ROOM_ENTRY, msg);
    }
  }

  @SubscribeMessage(WS_EVENTS.LEAVE_ROOM)
  handleLeaveRoom(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: JoinRoomPayload,
  ): void {
    client.leave(roomKey(payload.roomId));
    client.data.roomId = undefined;
  }

  @SubscribeMessage(WS_EVENTS.HEARTBEAT)
  handleHeartbeat(@ConnectedSocket() client: Socket): void {
    client.emit("pong", { ts: Date.now() });
  }

  emitToRoom(roomId: string, event: string, data: unknown): void {
    this.server.to(roomKey(roomId)).emit(event, data);
  }

  /**
   * 带昵称隐私的广播：社交关闭时房间内普通观众收到打码版（首字 + ***），
   * 房主（按 ownerId 对应的个人房间）和所有后台管理员收到完整版。
   * 通过 except 排除特权接收者，避免同一条消息在「房间 + 个人/管理员房间」里重复下发。
   */
  private async emitWithNicknamePrivacy(
    event: string,
    payload: { roomId?: string; name: string; userId?: string },
  ): Promise<void> {
    if (!payload?.roomId) return;
    if (await isUserSocialEnabled()) {
      this.emitToRoom(payload.roomId, event, payload);
      return;
    }
    const masked = { ...payload, name: maskNickname(payload.name) };
    try {
      const room = await getRoom(payload.roomId);
      const fullTargets: string[] = [ADMIN_FULL_ROOM];
      if (room?.ownerId) {
        let ownerIsAdmin = false;
        try {
          ownerIsAdmin = hasAdminAccess(await resolveAdmin(room.ownerId));
        } catch {
          /* 忽略 */
        }
        if (!ownerIsAdmin) fullTargets.push(userKey(room.ownerId));
      }
      let maskedBcast = this.server.to(roomKey(payload.roomId));
      for (const target of fullTargets) maskedBcast = maskedBcast.except(target);
      maskedBcast.emit(event, masked);
      for (const target of fullTargets) this.server.to(target).emit(event, payload);
    } catch {
      // 查房间/权限出错时宁可全部打码，也不泄露完整昵称
      this.emitToRoom(payload.roomId, event, masked);
    }
  }

  /**
   * 定向投递：房间内只发给「发起者 + 房主」名下的 socket，其他观众收不到。
   * 双端对通话状态另有 5s 轮询兜底，这里失败不影响最终一致。
   */
  private async emitToCallParticipants(payload: PrivateCallMessage): Promise<void> {
    if (!payload?.roomId) return;
    const room = await getRoom(payload.roomId).catch(() => null);
    const audience = new Set<string>([payload.userId, room?.ownerId].filter((x): x is string => !!x));
    try {
      const sockets = await this.server.to(roomKey(payload.roomId)).fetchSockets();
      for (const s of sockets) {
        const uid = (s.data as { userId?: string } | undefined)?.userId;
        if (uid && audience.has(uid)) s.emit(EVT.PV_UPDATED, payload);
      }
    } catch {
      /* 取不到 socket 列表时静默：客户端轮询会补上 */
    }
  }
}
