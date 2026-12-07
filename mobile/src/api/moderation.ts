import { api } from "./client";

/* ---------------- 房管操作（对齐 Web Room.tsx 的「管理」面板：/room-user-*） ---------------- */

/**
 * 要管的人：注册用户带 userId，游客带 guestId（二选一）。
 * client.ts 的 DanmakuItem 没声明 guestId——游客只在网页端发言，但 App 里的房管也要能管他们，
 * 这里按服务端 DanmakuMessage 补上，弹幕列表按这个类型读。
 */
export interface ModerationTarget {
  userId?: string;
  guestId?: string;
}

/** /room/get 里和房管有关的字段（client.ts 的 RoomDetail 没声明 canModerate，这里本地补上） */
export interface RoomModerationInfo {
  /** 服务端判定：我在这个房间里能不能管观众（房主 / 房管 / 有内容治理权限的管理员 / 持有「房管」权限点的账号） */
  canModerate?: boolean;
}

/** 禁言时长（秒）：大于 0 定时；0 永久；-1 本场（下播自动解除）。与服务端 MUTE_CHOICES_SEC 一致 */
export const MUTE_CHOICES: ReadonlyArray<{ label: string; sec: number }> = [
  { label: "10 分钟", sec: 600 },
  { label: "1 小时", sec: 3600 },
  { label: "本场", sec: -1 },
  { label: "永久", sec: 0 },
];

/** 被踢出后多久不能再进（秒）：与服务端 KICK_DURATION_SEC 一致，只用来写提示 */
export const KICK_DURATION_SEC = 600;

export const moderationApi = {
  /** 这个房间的房管名单（公开接口）：用来拦「对别的房管操作」 */
  listModerators: (roomId: string) =>
    api.get<{ id: string; name: string; avatarUrl?: string }[]>(
      `/room-moderators-list?roomId=${encodeURIComponent(roomId)}`,
    ),
  /** 禁言（只影响在这个房间里发弹幕）；durationSec 见 MUTE_CHOICES */
  mute: (roomId: string, target: ModerationTarget, durationSec: number) =>
    api.post<{ ok: true; identity: string }>("/room-user-mute", { roomId, ...target, durationSec }),
  /** 踢出：立刻断流，KICK_DURATION_SEC 内不能再进 */
  kick: (roomId: string, target: ModerationTarget) =>
    api.post<{ ok: true; identity: string; until: number }>("/room-user-kick", { roomId, ...target }),
  /** 拉黑：永远不能进这个直播间（同时永久禁言） */
  blacklist: (roomId: string, target: ModerationTarget) =>
    api.post<{ ok: true; identity: string }>("/room-user-blacklist", { roomId, ...target }),
};
