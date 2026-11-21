/**
 * 全站观看门禁共用判定（mobile 版；apps/web/src/lib/watch-access.ts 保持同一逻辑）。
 *
 * canWatchFull(user, room, vipState)：该用户对该房间是否可完整观看——
 *   会员 || 房主本人 || admin(isSuperAdmin) || 房间非收费。
 *   注意：全站试看门禁上线后，「房间非收费」不再等于「非会员可直接完整观看」——
 *   非会员进任何直播房（含 redirect 源房）都要先过 180 秒试看（needsSiteTrial）。
 *   本函数保留该公式用于付费房语义：付费房对非会员不可完整观看（走服务端按分钟
 *   计费 + 余额不足 402 链路拦停，VIP 不豁免付费房），房主/admin 豁免。
 *
 * needsSiteTrial(user, room, vipState)：是否进入「全站直播 180 秒试看」计时——
 *   非房主 / 非 admin / 非会员，且房间不是付费房（付费房由服务端计费链路拦停，
 *   不叠加本地试看）。redirect 源房与普通 active 房同样参与（它们也是「直播」）。
 *   游客（user 为空）同样参与试看。
 */
export interface WatchUserRef {
  id?: string;
  isSuperAdmin?: boolean;
}

export interface WatchRoomRef {
  ownerId: string;
  /** 付费房：服务端按分钟计费，不走全站试看 */
  isPaid?: boolean;
  roomType?: "normal" | "redirect";
}

export interface WatchVipRef {
  /** /vip/status 的 active（expiresAt 判定由服务端完成，前端只信 active） */
  active?: boolean;
}

/** 全站免费试看时长（秒）：产品拍板固定 180，每房间一次，刷新页面重新计 */
export const SITE_TRIAL_SECONDS = 180;

/** 无门槛身份：会员生效中 / 房主本人 / admin(isSuperAdmin)，对任何直播房不受限 */
export function hasFullPass(
  user: WatchUserRef | null | undefined,
  room: WatchRoomRef,
  vipState: WatchVipRef | null | undefined,
): boolean {
  // 房主本人
  if (user?.id && user.id === room.ownerId) return true;
  // admin（isSuperAdmin 全放行）
  if (user?.isSuperAdmin) return true;
  // 会员生效中：全站直播畅看
  return vipState?.active === true;
}

/** 该用户对该房间是否可完整观看（会员 || 房主 || admin || 房间非收费） */
export function canWatchFull(
  user: WatchUserRef | null | undefined,
  room: WatchRoomRef,
  vipState: WatchVipRef | null | undefined,
): boolean {
  if (hasFullPass(user, room, vipState)) return true;
  // 房间非收费 → 直接触达；付费房 → 不可完整观看（计费链路负责）
  return room.isPaid !== true;
}

/**
 * 是否进入全站试看计时：非房主/非 admin/非会员，且房间不是付费房。
 * 游客（user 为空）同样参与试看。
 */
export function needsSiteTrial(
  user: WatchUserRef | null | undefined,
  room: WatchRoomRef,
  vipState: WatchVipRef | null | undefined,
): boolean {
  if (room.isPaid === true) return false;
  return !hasFullPass(user, room, vipState);
}
