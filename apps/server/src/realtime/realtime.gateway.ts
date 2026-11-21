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
import { EVT, eventBus, publishEvent } from "../common/event-bus";
import { verifyJwt } from "../common/jwt";
import { buildEntryEffect } from "../common/level-store";
import { getRoom } from "../common/room-store";
import { getUserById } from "../common/user-store";
import { WS_EVENTS, type JoinRoomPayload, type RoomEntryMessage } from "@starlive/shared";

function roomKey(roomId: string): string {
  return `room:${roomId}`;
}

function hashPassword(pwd: string): string {
  return createHash("sha256").update(pwd).digest("hex");
}

/** 从 Socket.IO 握手解析登录用户 ID（未登录返回 undefined）
 *  优先 handshake.auth.token（App/RN 推荐），其次 Authorization 头，最后 Cookie（Web） */
async function resolveUserId(client: Socket): Promise<string | undefined> {
  const authToken = (client.handshake.auth as { token?: string } | undefined)?.token;
  if (authToken) {
    const payload = await verifyJwt(authToken);
    return payload?.sub;
  }

  const authHeader = client.handshake.headers.authorization;
  if (authHeader) {
    const m = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
    if (m) {
      const payload = await verifyJwt(m[1].trim());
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
    const payload = await verifyJwt(token);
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
      if (eventName === EVT.SYSTEM_RELOAD) continue;
      eventBus.on(eventName, (payload: { roomId?: string }) => {
        if (payload?.roomId) {
          this.emitToRoom(payload.roomId, eventName, payload);
        }
      });
    }
    // 全站广播：强制所有在线页面刷新（维护模式切换 / 管理员手动触发）
    eventBus.on(EVT.SYSTEM_RELOAD, (payload) => {
      this.server.emit(EVT.SYSTEM_RELOAD, payload);
    });
  }

  handleConnection(client: Socket): void {
    void client;
  }

  handleDisconnect(client: Socket): void {
    void client;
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
    // 维护门禁（H4）：维护开启时普通用户禁止进房，超管放行巡查
    const { assertNotMaintenanceForUser } = await import("../common/maintenance");
    try {
      await assertNotMaintenanceForUser(userId);
    } catch {
      client.emit("join_denied", { roomId: payload.roomId, reason: "maintenance" });
      return;
    }
    // admin 可进入任意直播间巡查（含被封禁房间）
    const { resolveAdmin } = await import("../common/admin");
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
}
