/**
 * 私密通话的前端类型（对齐服务端 private-call.service.ts 的 roomView / busyView）。
 * 流地址由服务端只下发给通话双方，且已带凭据：看对方用 ?tok=<通话级播放凭据>，自己推流用 ?tok=<推流令牌>。
 */
import { serverNow } from "./api";

export type PvCallStatus = "pending" | "active" | "ended" | "rejected";

export interface PvPackage {
  minutes: number;
  coins: number;
}

/** 直播间公开的「主播忙碌」状态：只有剩余时间，没有通话 ID / 发起人 */
export interface PvBusy {
  inCall: boolean;
  expiresAt?: number;
  minutes?: number;
  startedAt?: number;
}

export interface PvMyCall {
  callId: string;
  status: PvCallStatus;
  minutes: number;
  priceCoins?: number;
  expiresAt?: number;
  /** 自己这路的推流地址 */
  whipUrl?: string;
  playbackUrl?: string;
  sid?: string;
  /** 看主播那路流（接通后才有） */
  peerWhepUrl?: string;
  peerPlaybackUrl?: string;
}

export interface PvOwnerActiveCall {
  id: string;
  userName: string;
  status: PvCallStatus;
  minutes: number;
  expiresAt?: number;
  sid: string;
  /** 看发起者那路流 */
  whepUrl?: string;
  playbackUrl?: string;
  /** 主播自己这路的推流地址 */
  ownerWhipUrl?: string;
  ownerPlaybackUrl?: string;
}

export interface PvView {
  pvEnabled: boolean;
  /** 功能开启且房主有直播权限 */
  pvAvailable?: boolean;
  packages: PvPackage[];
  isOwner: boolean;
  myCall: PvMyCall | null;
  ownerView: { pending: { id: string; userName: string; minutes?: number }[]; active: PvOwnerActiveCall | null } | null;
  pendingCount: number;
  busy: PvBusy | null;
}

/** 距离某个时间点还剩多少秒（不小于 0） */
export function secondsUntil(expiresAt?: number, now = serverNow()): number {
  if (!expiresAt) return 0;
  return Math.max(0, Math.ceil((expiresAt - now) / 1000));
}

export function mmss(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}
