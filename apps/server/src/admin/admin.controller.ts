import {
  Body,
  Controller,
  Get,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
} from "@nestjs/common";
import { RequireAdminGuard, SuperAdminGuard, type AuthedRequest } from "../common/guards";
import { AdminService } from "./admin.service";

@Controller("admin")
@UseGuards(RequireAdminGuard)
export class AdminController {
  constructor(private readonly admin: AdminService) {}

  @Get("stats")
  stats() {
    return this.admin.stats();
  }

  /** 主播收礼 Top 榜（gift_receive 按主播聚合），概览页专用 */
  @Get("gift-stats")
  giftStats(@Query("limit") limit?: string) {
    return this.admin.giftStats(Math.min(Math.max(Number(limit ?? 10), 3), 50));
  }

  /** 用户总览（含余额/会员/房间数/状态），概览页专用 */
  @Get("overview-users")
  overviewUsers() {
    return this.admin.overviewUsers();
  }

  @Get("trends")
  trends(@Query("days") days?: string) {
    return this.admin.trends(Math.min(Math.max(Number(days ?? 14), 7), 30));
  }

  @Get("users")
  users() {
    return this.admin.listUsers();
  }

  @Post("user-flag")
  setUserFlag(
    @Req() req: AuthedRequest,
    @Body() body: { userId: string; field: "banned" | "muted"; value: boolean },
  ) {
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

  /** 批量封禁/禁言 */
  @Post("users-batch-flag")
  usersBatchFlag(
    @Req() req: AuthedRequest,
    @Body() body: { userIds: string[]; field: "banned" | "muted"; value: boolean },
  ) {
    return this.admin.batchUserFlag(body.userIds, body.field, body.value, req.user!.sub);
  }

  /** 批量房间操作（封禁/解封/删除） */
  @Post("rooms-batch")
  roomsBatch(
    @Req() req: AuthedRequest,
    @Body() body: { roomIds: string[]; action: "ban" | "unban" | "delete" },
  ) {
    return this.admin.batchRoom(body.roomIds, body.action, req.user!.sub);
  }

  /** 批量删除录播 */
  @Post("recordings-batch-delete")
  recordingsBatchDelete(@Req() req: AuthedRequest, @Body() body: { recordingIds: string[] }) {
    return this.admin.batchRecordingDelete(body.recordingIds, req.user!.sub);
  }

  /** 批量处理提现 */
  @Post("withdrawals-batch")
  withdrawalsBatch(
    @Req() req: AuthedRequest,
    @Body() body: { ids: string[]; action: "approve" | "reject" },
  ) {
    return this.admin.batchWithdrawal(body.ids, body.action, req.user!.sub);
  }

  @Post("user-update")
  userUpdate(
    @Req() req: AuthedRequest,
    @Body() body: { userId: string; name?: string; email?: string; avatarUrl?: string },
  ) {
    return this.admin.adminUserUpdate(body.userId, body, req.user!.sub);
  }

  @Post("user-password")
  userPassword(@Req() req: AuthedRequest, @Body() body: { userId: string; password: string }) {
    return this.admin.adminUserPassword(body.userId, body.password, req.user!.sub);
  }

  @Get("user-transactions")
  userTransactions(@Query("userId") userId: string, @Query("limit") limit?: string) {
    return this.admin.userTransactions(userId, Number(limit ?? 20));
  }

  @Post("balance-adjust")
  balanceAdjust(
    @Req() req: AuthedRequest,
    @Body() body: { userId: string; delta: number; reason?: string },
  ) {
    return this.admin.adminBalanceAdjust(body.userId, Number(body.delta), body.reason ?? "", req.user!.sub);
  }

  @Get("rooms")
  rooms() {
    return this.admin.listRooms();
  }

  /** 大盘 V2：rooms_total/rooms_live/vod_count/录播状态/gift_total_sum/users_total */
  @Get("overview-v2")
  overviewV2() {
    return this.admin.overviewV2();
  }

  @Post("room-update")
  roomUpdate(
    @Req() req: AuthedRequest,
    @Body()
    body: { roomId: string; title?: string; isPublic?: boolean; category?: string; announcement?: string },
  ) {
    return this.admin.adminRoomUpdate(body.roomId, body, req.user!.sub);
  }

  @Post("room-delete")
  roomDelete(@Req() req: AuthedRequest, @Body() body: { roomId: string }) {
    return this.admin.adminRoomDelete(body.roomId, req.user!.sub);
  }

  @Post("room-ban")
  roomBan(@Req() req: AuthedRequest, @Body() body: { roomId: string; banned: boolean }) {
    return this.admin.adminRoomBan(body.roomId, body.banned, req.user!.sub);
  }

  /** 房间级录播开关（Worker 未启动时保存状态并提示） */
  @Post("rooms/:id/record")
  roomRecord(
    @Req() req: AuthedRequest,
    @Param("id") roomId: string,
    @Body() body: { enable: boolean },
  ) {
    return this.admin.adminRoomRecord(roomId, body.enable === true, req.user!.sub);
  }

  /** 强推下播：踢流 + 复位 idle + 广播断流提示（未开播的房间返回冲突） */
  @Post("rooms/:id/force-stop")
  roomForceStop(@Req() req: AuthedRequest, @Param("id") roomId: string) {
    return this.admin.adminRoomForceStop(roomId, req.user!.sub);
  }

  /** 房间在播列表：含 viewerCount / streamKey / recordEnabled（录播与强推治理） */
  @Get("rooms-active")
  roomsActive() {
    return this.admin.listActiveRooms();
  }

  @Get("recordings")
  recordings() {
    return this.admin.listRecordings();
  }

  @Post("recording-delete")
  recordingDelete(@Req() req: AuthedRequest, @Body() body: { recordingId: string }) {
    return this.admin.deleteRecording(body.recordingId, req.user!.sub);
  }

  @Get("withdrawals")
  withdrawals(@Query("status") status: string) {
    return this.admin.listWithdrawals(status ?? "pending");
  }

  @Post("withdrawal-process")
  withdrawalProcess(
    @Req() req: AuthedRequest,
    @Body() body: { id: string; action: "approve" | "reject" },
  ) {
    return this.admin.processWithdrawal(body.id, body.action, req.user!.sub);
  }

  @Get("orders")
  orders(@Query("status") status?: string) {
    return this.admin.listOrders(status);
  }

  @Post("order-complete")
  orderComplete(@Req() req: AuthedRequest, @Body() body: { orderId: string }) {
    return this.admin.completeOrder(body.orderId, req.user!.sub);
  }

  /** 收款码核账：驳回 */
  @Post("order-reject")
  orderReject(@Req() req: AuthedRequest, @Body() body: { orderId: string }) {
    return this.admin.rejectOrder(body.orderId, req.user!.sub);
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
  audit(@Query("limit") limit?: string) {
    return this.admin.listAudit(Number(limit ?? 100));
  }

  @Get("sensitive-words")
  sensitiveWords() {
    return this.admin.listSensitiveWords();
  }

  @Post("sensitive-word-add")
  sensitiveWordAdd(@Req() req: AuthedRequest, @Body() body: { word: string }) {
    return this.admin.addSensitiveWord(body.word, req.user!.sub);
  }

  @Post("sensitive-word-remove")
  sensitiveWordRemove(@Req() req: AuthedRequest, @Body() body: { word: string }) {
    return this.admin.removeSensitiveWord(body.word, req.user!.sub);
  }

  @Get("reports")
  reports(@Query("status") status?: string) {
    return this.admin.listReports(status);
  }

  @Post("report-process")
  reportProcess(
    @Req() req: AuthedRequest,
    @Body() body: { reportId: string; action: "resolve" | "dismiss" },
  ) {
    return this.admin.processReport(body.reportId, body.action, req.user!.sub);
  }

  @Get("features")
  features() {
    return this.admin.getFeatures();
  }

  @Post("features-update")
  featuresUpdate(@Req() req: AuthedRequest, @Body() body: Record<string, boolean | string>) {
    return this.admin.updateFeatures(body, req.user!.sub);
  }

  /** 强制刷新全部在线页面 */
  @Post("broadcast-reload")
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

  @Get("config")
  config() {
    return this.admin.getConfig();
  }

  @Post("config-update")
  configUpdate(@Req() req: AuthedRequest, @Body() body: Record<string, string>) {
    return this.admin.updateConfig(body, req.user!.sub);
  }

  @Post("announcement")
  announcement(@Req() req: AuthedRequest, @Body() body: { title: string; content: string }) {
    return this.admin.setAnnouncement(body, req.user!.sub);
  }

  @Get("danmaku")
  danmaku(@Query("roomId") roomId: string) {
    return this.admin.danmakuList(roomId);
  }
}
