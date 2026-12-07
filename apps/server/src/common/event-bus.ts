import { EventEmitter } from "events";
import type {
  DanmakuMessage,
  GiftMessage,
  LotteryDrawnMessage,
  MicSeatMessage,
  LotteryMessage,
  PresenceMessage,
  RedpacketClaimedMessage,
  RedpacketMessage,
  RoomEntryMessage,
  RoomKickMessage,
  RoomMuteMessage,
  RoomStatusMessage,
} from "@starlive/shared";
import { WS_EVENTS } from "@starlive/shared";

export const EVT = {
  DANMAKU: WS_EVENTS.DANMAKU,
  GIFT: WS_EVENTS.GIFT,
  ROOM_ENTRY: WS_EVENTS.ROOM_ENTRY,
  PRESENCE: WS_EVENTS.PRESENCE,
  ROOM_STATUS: WS_EVENTS.ROOM_STATUS,
  REDPACKET_CREATED: WS_EVENTS.REDPACKET_CREATED,
  REDPACKET_CLAIMED: WS_EVENTS.REDPACKET_CLAIMED,
  LOTTERY_STARTED: WS_EVENTS.LOTTERY_STARTED,
  LOTTERY_JOINED: WS_EVENTS.LOTTERY_JOINED,
  LOTTERY_DRAWN: WS_EVENTS.LOTTERY_DRAWN,
  MUTE: WS_EVENTS.MUTE,
  ROOM_KICK: WS_EVENTS.ROOM_KICK,
  MIC_UPDATED: WS_EVENTS.MIC_UPDATED,
  PV_UPDATED: WS_EVENTS.PV_UPDATED,
  PV_BUSY: WS_EVENTS.PV_BUSY,
  SYSTEM_RELOAD: WS_EVENTS.SYSTEM_RELOAD,
} as const;

export interface EventPayloads {
  [EVT.DANMAKU]: DanmakuMessage;
  [EVT.GIFT]: GiftMessage;
  [EVT.ROOM_ENTRY]: RoomEntryMessage;
  [EVT.PRESENCE]: PresenceMessage;
  [EVT.ROOM_STATUS]: RoomStatusMessage;
  [EVT.REDPACKET_CREATED]: RedpacketMessage;
  [EVT.REDPACKET_CLAIMED]: RedpacketClaimedMessage;
  [EVT.LOTTERY_STARTED]: LotteryMessage;
  [EVT.LOTTERY_JOINED]: LotteryMessage;
  [EVT.LOTTERY_DRAWN]: LotteryDrawnMessage;
  [EVT.MUTE]: RoomMuteMessage;
  [EVT.ROOM_KICK]: RoomKickMessage;
  [EVT.MIC_UPDATED]: MicSeatMessage;
  [EVT.PV_UPDATED]: import("@starlive/shared").PrivateCallMessage;
  [EVT.PV_BUSY]: import("@starlive/shared").PrivateCallBusyMessage;
  [EVT.SYSTEM_RELOAD]: { reason: string; ts: number };
}

/**
 * 进程内事件总线：业务模块 publish，RealtimeGateway 订阅后广播到 Socket.IO 房间。
 */
export const eventBus = new EventEmitter();

/**
 * 仅服务端内部使用的事件（不下发给客户端，RealtimeGateway 不会转发）。
 * SESSIONS_REVOKED：某用户的登录态被整体吊销（封禁/禁用/重置密码/改密），
 * 网关收到后断开该用户的全部 WebSocket 连接。
 */
export const INTERNAL_EVENTS = {
  SESSIONS_REVOKED: "internal:sessions.revoked",
} as const;

export function publishEvent<K extends keyof EventPayloads>(
  event: K,
  payload: EventPayloads[K],
): void {
  eventBus.emit(event, payload);
}
