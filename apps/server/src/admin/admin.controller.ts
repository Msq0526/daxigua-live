import {
  Body,
  Controller,
  Get,
  Param,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from "@nestjs/common";
import type { Response } from "express";
import {
  AdminPerm,
  AdminPermAny,
  AdminPermGuard,
  RequireAdminGuard,
  SuperAdminGuard,
  type AuthedRequest,
} from "../common/guards";
import { adminHasAnyPerm } from "../common/admin";
import { BizException } from "../common/errors";
import { buildJumpSsoUrl, createJumpSsoToken } from "../common/jump-sso";
import { siteBaseForRequest } from "../common/site-base";
import { config } from "../config/config";
import { ErrorCode } from "@starlive/shared";
import { AdminService } from "./admin.service";

/** 封禁要 users.ban；禁言要 users.mute 或 users.ban（已有封禁权限的角色默认同时能禁言） */
async function assertUserFlagPerm(adminId: string, field: "banned" | "muted"): Promise<void> {
  const ok =
    field === "banned"
      ? await adminHasAnyPerm(adminId, ["users.ban"])
      : await adminHasAnyPerm(adminId, ["users.mute", "users.ban"]);
  if (!ok) throw new BizException(ErrorCode.FORBIDDEN, "no_permission", 403);
}

/**
 * 管理接口的权限分两道：
 *   - RequireAdminGuard：必须是管理员（超管，或至少持有一个权限键）；
 *   - AdminPermGuard：按路由标注的权限键判定（@AdminPerm），超管恒放行；
 *     没有标注权限键的路由默认只有超管能调。
 * 权限键的中文对照见 apps/web/src/pages/admin/permission-labels.ts。
 */
@Controller("admin")
@UseGuards(RequireAdminGuard, AdminPermGuard)
export class AdminController {
  constructor(private readonly admin: AdminService) {}

  @Get("stats")
  @AdminPerm("stats.read")
  stats() {
    return this.admin.stats();
  }

  /** 主播收礼 Top 榜（gift_receive 按主播聚合），概览页专用 */
  @Get("gift-stats")
  @AdminPerm("stats.read")
  giftStats(@Query("limit") limit?: string) {
    return this.admin.giftStats(Math.min(Math.max(Number(limit ?? 10), 3), 50));
  }

  /** 用户总览（含余额/会员/房间数/状态），概览页专用 */
  @Get("overview-users")
  @AdminPerm("stats.read")
  overviewUsers() {
    return this.admin.overviewUsers();
  }

  @Get("trends")
  @AdminPerm("stats.read")
  trends(@Query("days") days?: string) {
    return this.admin.trends(Math.min(Math.max(Number(days ?? 14), 7), 30));
  }

  @Get("users")
  @AdminPerm("users.read")
  users() {
    return this.admin.listUsers();
  }

  /**
   * 按用户 ID 批量取昵称 / 用户名：开播申请的处理人、操作日志的管理员等字段只存了 user_id，
   * 后台展示前用这个接口一次性换成可读名字（最多 200 个，逗号分隔）。
   */
  @Get("user-names")
  @AdminPermAny("users.read", "users.perms")
  userNames(@Query("ids") ids?: string) {
    return this.admin.userNames(String(ids ?? "").split(","));
  }

  /**
   * 封禁 / 全站禁言。两个权限点分开：封禁要 users.ban，禁言要 users.mute 或 users.ban
   * （已经有「封禁」权限的角色默认同时能禁言）。
   */
  @Post("user-flag")
  @AdminPermAny("users.ban", "users.mute")
  async setUserFlag(
    @Req() req: AuthedRequest,
    @Body() body: { userId: string; field: "banned" | "muted"; value: boolean },
  ) {
    await assertUserFlagPerm(req.user!.sub, body.field);
    return this.admin.setUserFlag(body.userId, body.field, body.value, req.user!.sub);
  }

  /** 管理员账号启用/禁用（超管专用开关） */
  @Post("user-enable")
  @UseGuards(SuperAdminGuard)
  setUserEnabled(
    @Req() req: AuthedRequest,
    @Body() body: { userId: string; enabled: boolean },
  ) {
    return this.admin.setUserEnabled(body.userId, body.enabled, req.user!.sub);
  }

  /** 读取账号级后台权限（RBAC 页勾选展示） */
  @Get("user-perms")
  @UseGuards(SuperAdminGuard)
  getUserPerms(@Query("userId") userId: string) {
    return this.admin.getUserPerms(userId);
  }

  /** 覆盖保存账号级后台权限（RBAC 页勾选保存） */
  @Post("user-perms-set")
  @UseGuards(SuperAdminGuard)
  setUserPerms(
    @Req() req: AuthedRequest,
    @Body() body: { userId: string; perms: string[] },
  ) {
    return this.admin.setUserPerms(body.userId, body.perms, req.user!.sub);
  }

  /** 清空账号级后台权限（回落角色/无权限） */
  @Post("user-perms-clear")
  @UseGuards(SuperAdminGuard)
  clearUserPerms(@Req() req: AuthedRequest, @Body() body: { userId: string }) {
    return this.admin.clearUserPerms(body.userId, req.user!.sub);
  }

  /** 批量封禁 / 全站禁言（权限同 user-flag） */
  @Post("users-batch-flag")
  @AdminPermAny("users.ban", "users.mute")
  async usersBatchFlag(
    @Req() req: AuthedRequest,
    @Body() body: { userIds: string[]; field: "banned" | "muted"; value: boolean },
  ) {
    await assertUserFlagPerm(req.user!.sub, body.field);
    return this.admin.batchUserFlag(body.userIds, body.field, body.value, req.user!.sub);
  }

  /** 批量房间操作（封禁/解封/删除） */
  @Post("rooms-batch")
  @AdminPerm("rooms.write")
  roomsBatch(
    @Req() req: AuthedRequest,
    @Body() body: { roomIds: string[]; action: "ban" | "unban" | "delete" },
  ) {
    return this.admin.batchRoom(body.roomIds, body.action, req.user!.sub);
  }

  /** 批量删除录播 */
  @Post("recordings-batch-delete")
  @AdminPerm("recordings.write")
  recordingsBatchDelete(@Req() req: AuthedRequest, @Body() body: { recordingIds: string[] }) {
    return this.admin.batchRecordingDelete(body.recordingIds, req.user!.sub);
  }

  /** 批量处理提现 */
  @Post("withdrawals-batch")
  @AdminPerm("withdrawals.process")
  withdrawalsBatch(
    @Req() req: AuthedRequest,
    @Body() body: { ids: string[]; action: "approve" | "reject" },
  ) {
    return this.admin.batchWithdrawal(body.ids, body.action, req.user!.sub);
  }

  @Post("user-update")
  @AdminPerm("users.update")
  userUpdate(
    @Req() req: AuthedRequest,
    @Body() body: { userId: string; name?: string; email?: string; avatarUrl?: string },
  ) {
    return this.admin.adminUserUpdate(body.userId, body, req.user!.sub);
  }

  @Post("user-password")
  @AdminPerm("users.password")
  userPassword(@Req() req: AuthedRequest, @Body() body: { userId: string; password: string }) {
    return this.admin.adminUserPassword(body.userId, body.password, req.user!.sub);
  }

  @Get("user-transactions")
  @AdminPerm("users.transactions")
  userTransactions(@Query("userId") userId: string, @Query("limit") limit?: string) {
    return this.admin.userTransactions(userId, Number(limit ?? 20));
  }

  @Post("balance-adjust")
  @AdminPerm("users.balance")
  balanceAdjust(
    @Req() req: AuthedRequest,
    @Body() body: { userId: string; delta: number; reason?: string },
  ) {
    return this.admin.adminBalanceAdjust(body.userId, Number(body.delta), body.reason ?? "", req.user!.sub);
  }

  /** 邀请码列表 + 每个码的汇总（后台「邀请统计」上半张表）；只有 users.invite 的账号只看自己创建的码 */
  @Get("invites/codes")
  @AdminPermAny("users.read", "users.invite")
  async inviteCodes(@Req() req: AuthedRequest) {
    const canReadAll = await adminHasAnyPerm(req.user!.sub, ["users.read"]);
    return this.admin.listInviteCodes(canReadAll ? undefined : { createdBy: req.user!.sub });
  }

  /** 账号明细（下半张表）：某个邀请码注册的账号，不传 code = 全部账号 */
  @Get("invites/users")
  @AdminPermAny("users.read", "users.invite")
  async inviteUsers(@Req() req: AuthedRequest, @Query("code") code?: string) {
    const canReadAll = await adminHasAnyPerm(req.user!.sub, ["users.read"]);
    return this.admin.listInviteUsers(code, canReadAll ? undefined : { createdBy: req.user!.sub });
  }

  @Post("invite-create")
  @AdminPerm("users.invite")
  inviteCreate(
    @Req() req: AuthedRequest,
    @Body() body: { code?: string; remark?: string },
  ) {
    return this.admin.createInviteCode(body ?? {}, req.user!.sub);
  }

  @Post("invite-update")
  @AdminPerm("users.invite")
  inviteUpdate(
    @Req() req: AuthedRequest,
    @Body() body: { code?: string; remark?: string; disabled?: boolean },
  ) {
    return this.admin.updateInviteCode(body?.code ?? "", body ?? {}, req.user!.sub);
  }

  /** 邀请码推广链接（优先跳跳猫短链，失败自动回落长链） */
  @Post("invite-link")
  @AdminPermAny("users.read", "users.invite")
  async inviteLink(
    @Req() req: AuthedRequest,
    @Body() body: { code?: string; refresh?: boolean },
  ) {
    const canReadAll = await adminHasAnyPerm(req.user!.sub, ["users.read"]);
    const base = await siteBaseForRequest(req);
    return this.admin.invitePromoLink(body?.code ?? "", base, {
      adminId: req.user!.sub,
      canReadAll,
      refresh: body?.refresh === true,
    });
  }

  @Get("rooms")
  @AdminPerm("rooms.read")
  rooms() {
    return this.admin.listRooms();
  }

  /** 大盘 V2：rooms_total/rooms_live/vod_count/录播状态/gift_total_sum/users_total */
  @Get("overview-v2")
  @AdminPerm("stats.read")
  overviewV2() {
    return this.admin.overviewV2();
  }

  @Post("room-update")
  @AdminPerm("rooms.write")
  roomUpdate(
    @Req() req: AuthedRequest,
    @Body()
    body: { roomId: string; title?: string; isPublic?: boolean; category?: string; announcement?: string },
  ) {
    return this.admin.adminRoomUpdate(body.roomId, body, req.user!.sub);
  }

  @Post("room-delete")
  @AdminPerm("rooms.write")
  roomDelete(@Req() req: AuthedRequest, @Body() body: { roomId: string }) {
    return this.admin.adminRoomDelete(body.roomId, req.user!.sub);
  }

  @Post("room-ban")
  @AdminPerm("rooms.write")
  roomBan(@Req() req: AuthedRequest, @Body() body: { roomId: string; banned: boolean }) {
    return this.admin.adminRoomBan(body.roomId, body.banned, req.user!.sub);
  }

  /** 房间级录播开关（Worker 未启动时保存状态并提示） */
  @Post("rooms/:id/record")
  @AdminPerm("rooms.write")
  roomRecord(
    @Req() req: AuthedRequest,
    @Param("id") roomId: string,
    @Body() body: { enable: boolean },
  ) {
    return this.admin.adminRoomRecord(roomId, body.enable === true, req.user!.sub);
  }

  /** 强推下播：踢流 + 复位 idle + 广播断流提示（未开播的房间返回冲突） */
  @Post("rooms/:id/force-stop")
  @AdminPerm("rooms.write")
  roomForceStop(@Req() req: AuthedRequest, @Param("id") roomId: string) {
    return this.admin.adminRoomForceStop(roomId, req.user!.sub);
  }

  /** 房间在播列表：含 viewerCount / streamKey / recordEnabled（录播与强推治理） */
  @Get("rooms-active")
  @AdminPerm("rooms.read")
  roomsActive() {
    return this.admin.listActiveRooms();
  }

  @Get("recordings")
  @AdminPerm("recordings.read")
  recordings() {
    return this.admin.listRecordings();
  }

  @Post("recording-delete")
  @AdminPerm("recordings.write")
  recordingDelete(@Req() req: AuthedRequest, @Body() body: { recordingId: string }) {
    return this.admin.deleteRecording(body.recordingId, req.user!.sub);
  }

  @Get("withdrawals")
  @AdminPerm("withdrawals.read")
  withdrawals(@Query("status") status: string) {
    return this.admin.listWithdrawals(status ?? "pending");
  }

  @Post("withdrawal-process")
  @AdminPerm("withdrawals.process")
  withdrawalProcess(
    @Req() req: AuthedRequest,
    @Body() body: { id: string; action: "approve" | "reject" },
  ) {
    return this.admin.processWithdrawal(body.id, body.action, req.user!.sub);
  }

  @Get("orders")
  @AdminPerm("orders.read")
  orders(@Query("status") status?: string, @Query("provider") provider?: string) {
    return this.admin.listOrders(status, provider);
  }

  /** 付款截图（用户上传的转账凭证）：带订单查看权限才给看 */
  @Get("claim-shot/:file")
  @AdminPerm("orders.read")
  claimShot(@Param("file") file: string, @Res() res: Response) {
    return this.admin.sendClaimShot(file, res);
  }

  @Post("order-complete")
  @AdminPerm("orders.review")
  orderComplete(@Req() req: AuthedRequest, @Body() body: { orderId: string }) {
    return this.admin.completeOrder(body.orderId, req.user!.sub);
  }

  /** 收款码核账：驳回 */
  @Post("order-reject")
  @AdminPerm("orders.review")
  orderReject(@Req() req: AuthedRequest, @Body() body: { orderId: string }) {
    return this.admin.rejectOrder(body.orderId, req.user!.sub);
  }

  /** 跳跳猫后台一次性 SSO 登录链接（仅超管）：60 秒内有效、只能用一次，免去跳跳猫独立登录 */
  @Get("jump-sso")
  @UseGuards(SuperAdminGuard)
  async jumpSso(@Req() req: AuthedRequest) {
    if (!config.jumpAdminUrl || !config.jumpSsoKey) {
      throw new BizException(ErrorCode.CONFLICT, "短链跳转后台未配置", 409);
    }
    const token = await createJumpSsoToken(String(req.user!.sub));
    return { url: buildJumpSsoUrl(token) };
  }

  @Get("roles")
  @UseGuards(SuperAdminGuard)
  roles() {
    return this.admin.listRoles();
  }

  @Post("role-update")
  @UseGuards(SuperAdminGuard)
  roleUpdate(@Body() body: { roleId: string; permissions: string[] }) {
    return this.admin.updateRole(body.roleId, body.permissions);
  }

  @Post("role-delete")
  @UseGuards(SuperAdminGuard)
  roleDelete(@Body() body: { roleId: string }) {
    return this.admin.deleteRole(body.roleId);
  }

  @Get("user-roles")
  @UseGuards(SuperAdminGuard)
  userRoles() {
    return this.admin.listUserRoles();
  }

  /** RBAC 页「已有分配」用：user_id -> 展示名（昵称/用户名） */
  @Get("user-roles-detail")
  @UseGuards(SuperAdminGuard)
  userRolesDetail() {
    return this.admin.listUserRoleUsers();
  }

  @Post("user-role-set")
  @UseGuards(SuperAdminGuard)
  userRoleSet(@Body() body: { userId: string; roleId: string | null }) {
    return this.admin.setUserRole(body.userId, body.roleId);
  }

  @Get("audit")
  @UseGuards(SuperAdminGuard)
  audit(@Query("limit") limit?: string) {
    return this.admin.listAudit(Number(limit ?? 100));
  }

  @Get("sensitive-words")
  @AdminPerm("moderation.sensitive")
  sensitiveWords() {
    return this.admin.listSensitiveWords();
  }

  @Post("sensitive-word-add")
  @AdminPerm("moderation.sensitive")
  sensitiveWordAdd(@Req() req: AuthedRequest, @Body() body: { word: string }) {
    return this.admin.addSensitiveWord(body.word, req.user!.sub);
  }

  @Post("sensitive-word-remove")
  @AdminPerm("moderation.sensitive")
  sensitiveWordRemove(@Req() req: AuthedRequest, @Body() body: { word: string }) {
    return this.admin.removeSensitiveWord(body.word, req.user!.sub);
  }

  @Get("reports")
  @AdminPerm("moderation.report")
  reports(@Query("status") status?: string) {
    return this.admin.listReports(status);
  }

  @Post("report-process")
  @AdminPerm("moderation.report")
  reportProcess(
    @Req() req: AuthedRequest,
    @Body() body: { reportId: string; action: "resolve" | "dismiss" },
  ) {
    return this.admin.processReport(body.reportId, body.action, req.user!.sub);
  }

  @Get("features")
  @AdminPerm("system.features")
  features() {
    return this.admin.getFeatures();
  }

  @Post("features-update")
  @AdminPerm("system.features")
  featuresUpdate(@Req() req: AuthedRequest, @Body() body: Record<string, boolean | string>) {
    return this.admin.updateFeatures(body, req.user!.sub);
  }

  /** 强制刷新全部在线页面 */
  @Post("broadcast-reload")
  @AdminPerm("system.reload")
  broadcastReload(@Req() req: AuthedRequest) {
    return this.admin.broadcastReload(req.user!.sub);
  }

  @Get("payment-gateways")
  @UseGuards(SuperAdminGuard)
  paymentGateways() {
    return this.admin.paymentGateways();
  }

  @Get("payment-config")
  @UseGuards(SuperAdminGuard)
  paymentConfig(@Query("provider") provider: string) {
    return this.admin.getPaymentConfig(provider);
  }

  @Post("payment-config-update")
  @UseGuards(SuperAdminGuard)
  paymentConfigUpdate(
    @Req() req: AuthedRequest,
    @Body() body: { provider: string; config: Record<string, string> },
  ) {
    return this.admin.updatePaymentConfig(body.provider, body.config ?? {}, req.user!.sub);
  }

  /** 系统配置：能改配置（system.config）的管理员也需要能读回来，否则无法编辑 */
  @Get("config")
  @AdminPerm("system.config")
  config() {
    return this.admin.getConfig();
  }

  @Post("config-update")
  @AdminPerm("system.config")
  configUpdate(@Req() req: AuthedRequest, @Body() body: Record<string, string>) {
    return this.admin.updateConfig(body, req.user!.sub);
  }

  @Post("announcement")
  @AdminPerm("system.announce")
  announcement(@Req() req: AuthedRequest, @Body() body: { title: string; content: string }) {
    return this.admin.setAnnouncement(body, req.user!.sub);
  }

  @Get("danmaku")
  @AdminPerm("moderation.danmaku")
  danmaku(@Query("roomId") roomId: string) {
    return this.admin.danmakuList(roomId);
  }
}
