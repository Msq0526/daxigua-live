import { api } from "./client";

/**
 * 付费直播间的设置（开播页工具栏「付费」→ 弹层里开关 + 每分钟价格）。
 * 走 client.ts 的 api.post：带登录令牌、超时，失败时抛出的 ApiError 带服务端给的提示语。
 */

/** /room/:roomId/paid-toggle 的返回：更新后的字段（关闭付费时价格被清零） */
export interface PaidToggleResult {
  roomId: string;
  isPaid: boolean;
  pricePerMinCoins: number;
}

/**
 * 服务端（vip.controller.ts 的 PaidRoomController → vip.service.ts 的 paidToggle）的约定：
 * - 请求体 { enabled, pricePerMinCoins }：enabled 只认 true；价格会被 Number() 再向下取整；
 * - 全局开关 paidRoomEnabled 关着 → 403「付费直播间功能未开启」；引流观看房（redirect）不支持；
 *   仅房主或有「编辑直播间」权限的管理员可设置；
 * - 开启时价格必须是 1..1000（否则「每分钟价格需在 1..1000 币之间」）；关闭时价格清零。
 */
export const paidRoomApi = {
  /** 开关付费直播并设置每分钟价格（开启时 pricePerMinCoins 传 1..1000 的整数；关闭时传 0） */
  toggle: (roomId: string, enabled: boolean, pricePerMinCoins: number) =>
    api.post<PaidToggleResult>(`/room/${encodeURIComponent(roomId)}/paid-toggle`, {
      enabled,
      pricePerMinCoins,
    }),
};
