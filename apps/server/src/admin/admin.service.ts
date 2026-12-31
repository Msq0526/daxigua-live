import { Injectable } from "@nestjs/common";
import * as bcrypt from "bcryptjs";
import fs from "node:fs";
import path from "node:path";
import type { Response } from "express";
import { ErrorCode, Keys, PASSWORD_POLICY_HINT, passwordMeetsPolicy } from "@starlive/shared";
import { adminHasAnyPerm, invalidateAdminContext, resolveAdmin } from "../common/admin";
import { matchPermission } from "../common/permissions";
import { genId, writeAdminAuditLog } from "../common/audit";
import { invalidateCache } from "../common/cache";
import { BizException } from "../common/errors";
import { exec, q, q1, tx } from "../common/mysql";
import {
  countUsersWithoutInviteCode,
  createInviteCode as insertInviteCode,
  getInviteCode,
  inviteCodeStats,
  INVITE_CODE_RE,
  listInviteCodes as listInviteCodeRows,
  listInviteUsers,
  normalizeInviteCode,
  updateInviteCode as updateInviteCodeRow,
  type InviteCodeRecord,
} from "../common/invite-store";
import { resolveInviteLink } from "../common/invite-short";
import { config } from "../config/config";
import { getPaymentOrder, getWithdrawal, orderDisplayNo } from "../common/payment-store";
import { redis, redisPipeline } from "../common/redis";
import { countViewersBatch, deleteRoom, getRoom, listRooms, setRoomField } from "../common/room-store";
import { getUserById, getUsersByIds, recordPasswordStrength, setUserField } from "../common/user-store";
import { invalidateUserPerms } from "../common/user-perms";
import {
  ADMIN_ROLE_ID,
  countActiveSuperAdmins,
  countRoleUsers,
  createRoleRow,
  deleteRoleRow,
  getRole,
  getStoredRolesForUsers,
  listEffectiveRolesForUsers,
  listRolesWithCounts,
  listUserRoleIds,
  listUserRoleIdsMap,
  roleNameExists,
  setUserRoles,
  updateRoleRow,
  SUPER_ADMIN_ROLE_ID,
  SYSTEM_ROLE_IDS,
} from "../common/role-store";
import { isPasswordPolicyEnabled } from "../common/password-policy";
import { recordingWorkerAlive } from "../common/recording-config";
import { ModerationService } from "../moderation/moderation.service";
import { PaymentService } from "../payment/payment.service";
import { SystemService } from "../system/system.service";
import { CLAIM_SHOT_DIR, WalletService } from "../wallet/wallet.service";

/** 敏感词条数上限：每条弹幕都要过一遍全部词条，太多了会拖慢发言 */
const MAX_SENSITIVE_WORDS = 2000;

/** 角色权限点：只保留非空字符串，去重并限制数量（前端权限页只提交已知 key） */
function sanitizePermissions(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return [
    ...new Set(
      raw
        .filter((x): x is string => typeof x === "string")
        .map((x) => x.trim())
        // "*" 是旧的全权通配符，不能当普通权限点在自定义角色里分配（超管专属能力只认超管标记）
        .filter((x) => x && x !== "*"),
    ),
  ].slice(0, 200);
}

@Injectable()
export class AdminService {
  constructor(
    private readonly wallet: WalletService,
    private readonly moderation: ModerationService,
    private readonly system: SystemService,
    private readonly payment: PaymentService,
  ) {}

  async stats() {
    const now = Date.now();
    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);
    const [userRow, roomRow, publicRow, pendingWithdrawals, revRows, liveRow, vipRow, paidRow, srcRows, todayUserRow, todayRevRow, vodRow, restreamRow] =
      await Promise.all([
        q1<{ n: string | number }>("SELECT COUNT(*) AS n FROM users"),
        q1<{ n: string | number }>("SELECT COUNT(*) AS n FROM rooms"),
        q1<{ n: string | number }>(
          "SELECT COUNT(*) AS n FROM rooms WHERE is_public = 1 OR status = 'active'",
        ),
        redis().zcard(Keys.withdrawalsByStatus("pending")) as Promise<number>,
        q<{ type: string; s: string | number }>(
          `SELECT type, SUM(ABS(amount)) AS s FROM wallet_transactions
           WHERE type IN ('recharge', 'gift_send', 'vip_pay', 'room_fee') GROUP BY type`,
        ),
        q1<{ n: string | number }>("SELECT COUNT(*) AS n FROM rooms WHERE status = 'active'"),
        q1<{ n: string | number }>(
          `SELECT COUNT(*) AS n FROM users u
            WHERE EXISTS (SELECT 1 FROM memberships m WHERE m.user_id = u.id AND m.expires_at > ?)
               OR EXISTS (SELECT 1 FROM user_roles ur JOIN roles r ON r.id = ur.role_id
                           WHERE ur.user_id = u.id AND r.grants_vip = 1)`,
          [now],
        ),
        q1<{ n: string | number }>("SELECT COUNT(*) AS n FROM rooms WHERE is_paid = 1"),
        q<{ status: string; n: string | number }>(
          "SELECT status, COUNT(*) AS n FROM external_sources GROUP BY status",
        ),
        q1<{ n: string | number }>("SELECT COUNT(*) AS n FROM users WHERE created_at >= ?", [
          todayStart.getTime(),
        ]),
        q1<{ s: string | number | null }>(
          "SELECT SUM(amount) AS s FROM wallet_transactions WHERE type = 'recharge' AND amount > 0 AND created_at >= ?",
          [todayStart.getTime()],
        ),
        q1<{ n: string | number }>("SELECT COUNT(*) AS n FROM vod_sources"),
        // 导入频道里服务器正在转推的（在播、没被判死链）：概览卡片「导入频道（转推中）」
        q1<{ n: string | number }>(
          `SELECT COUNT(*) AS n FROM rooms
            WHERE room_type = 'redirect' AND banned = 0 AND status = 'active'
              AND (last_check_failed = 0 OR last_check_failed IS NULL)`,
        ),
      ]);
    const rev = new Map(revRows.map((r) => [r.type, Number(r.s ?? 0)]));
    const src = new Map(srcRows.map((r) => [r.status, Number(r.n ?? 0)]));

    // 录播状态：全局功能开关 + 每个在播房间的录播存量（无每房开关，存量即事实开/关）
    // 导入的频道房不录播，不列进来（几十路「未产生录播」只会把主播的房间挤下去）
    const features = await this.system.getFeatures();
    const activeRooms = await q<{ id: string; title: string; record_enabled: number }>(
      "SELECT id, title, record_enabled FROM rooms WHERE status = 'active' AND COALESCE(room_type, 'normal') <> 'redirect' LIMIT 500",
    );
    const zcards =
      activeRooms.length > 0
        ? await redisPipeline<number>((p) => {
            for (const rm of activeRooms) p.zcard(`room:recordings:${rm.id}`);
          })
        : [];

    return {
      users: Number(userRow?.n ?? 0),
      rooms: Number(roomRow?.n ?? 0),
      publicRooms: Number(publicRow?.n ?? 0),
      pendingWithdrawals: Number(pendingWithdrawals ?? 0),
      revenue: {
        /** 充值总额（用户入金） */
        rechargeTotal: rev.get("recharge") ?? 0,
        /** 礼物消耗（送礼扣币，最终进主播钱包） */
        giftBurn: rev.get("gift_send") ?? 0,
        /** 会员收入（开通会员扣币） */
        vipTotal: rev.get("vip_pay") ?? 0,
        /** 付费房收入（按分钟扣币） */
        roomFeeTotal: rev.get("room_fee") ?? 0,
      },
      liveNow: Number(liveRow?.n ?? 0),
      vipCount: Number(vipRow?.n ?? 0),
      paidRooms: Number(paidRow?.n ?? 0),
      vodCount: Number(vodRow?.n ?? 0),
      recording: {
        enabled: features.recordingEnabled,
        /** 每个在播房间的录播存量（0 = 未产生录播） */
        rooms: activeRooms.map((rm, i) => ({
          roomId: rm.id,
          title: rm.title,
          recordEnabled: Number(rm.record_enabled) === 1,
          count: Number(zcards[i] ?? 0),
        })),
      },
      externalSources: {
        total: srcRows.reduce((s, r) => s + Number(r.n ?? 0), 0),
        pulling: src.get("pulling") ?? 0,
        error: src.get("error") ?? 0,
        /** 导入频道里服务器正在转推的路数 */
        restreaming: Number(restreamRow?.n ?? 0),
      },
      todayNewUsers: Number(todayUserRow?.n ?? 0),
      todayRevenue: Number(todayRevRow?.s ?? 0),
    };
  }

  /**
   * 主播收礼统计（GET /api/admin/gift-stats?limit=100）：按收款方（gift_receive 流水的
   * user_id 即主播）聚合礼物笔数与总币数，JOIN users 取用户名；默认 Top 100。
   */
  async giftStats(limit = 100) {
    const cap = Math.min(Math.max(Math.floor(Number(limit) || 100), 1), 100);
    const rows = await q<{ owner_id: string; name: string; username: string; gifts: string | number; coins: string | number }>(
      `SELECT t.user_id AS owner_id, u.name, u.username, COUNT(*) AS gifts, SUM(ABS(t.amount)) AS coins
       FROM wallet_transactions t
       LEFT JOIN users u ON u.id = t.user_id
       WHERE t.type = 'gift_receive'
       GROUP BY t.user_id, u.name, u.username
       ORDER BY coins DESC
       LIMIT ?`,
      [cap],
    );
    return rows.map((r, i) => ({
      rank: i + 1,
      userId: r.owner_id,
      // 展示名：昵称优先，其次用户名，最后回退用户 ID（空串也按「没填」处理）
      username: r.name || r.username || r.owner_id,
      giftCount: Number(r.gifts ?? 0),
      totalCoins: Number(r.coins ?? 0),
    }));
  }

  /**
   * 管理后台大盘 V2（GET /api/admin/overview-v2）：
   * 一次聚合 rooms_total / rooms_live / vod_count / 录播状态（总开关 + 逐房间开关）/
   * gift_total_sum（全站收礼总币数）/ users_total。
   */
  async overviewV2() {
    const features = await this.system.getFeatures();
    const [usersRow, roomsRow, liveRow, vodRow, giftRow] = await Promise.all([
      q1<{ n: string | number }>("SELECT COUNT(*) AS n FROM users"),
      q1<{ n: string | number }>("SELECT COUNT(*) AS n FROM rooms"),
      q1<{ n: string | number }>("SELECT COUNT(*) AS n FROM rooms WHERE status = 'active'"),
      q1<{ n: string | number }>("SELECT COUNT(*) AS n FROM vod_sources"),
      q1<{ s: string | number | null }>(
        "SELECT SUM(ABS(amount)) AS s FROM wallet_transactions WHERE type = 'gift_receive'",
      ),
    ]);
    const roomRows = await q<{
      id: string;
      title: string;
      status: string;
      record_enabled: number;
    }>("SELECT id, title, status, record_enabled FROM rooms ORDER BY updated_at DESC LIMIT 500");

    return {
      usersTotal: Number(usersRow?.n ?? 0),
      roomsTotal: Number(roomsRow?.n ?? 0),
      roomsLive: Number(liveRow?.n ?? 0),
      vodCount: Number(vodRow?.n ?? 0),
      giftTotalSum: Number(giftRow?.s ?? 0),
      recordEnabledState: {
        global: features.recordingEnabled,
        rooms: roomRows.map((rm) => ({
          roomId: rm.id,
          title: rm.title,
          status: rm.status,
          recordEnabled: Number(rm.record_enabled) === 1,
        })),
      },
    };
  }

  /**
   * 用户总览（管理后台概览页专用）：在基础用户列表上补余额 / 会员 / 房间数 / 账号状态，最多 500 条
   */
  async overviewUsers() {
    const rows = await q<{
      id: string;
      username: string;
      name: string;
      email: string | null;
      avatar_url: string | null;
      banned: number;
      muted: number;
      is_super_admin: number;
      created_at: string | number;
      coins: string | number | null;
      vip_expires_at: string | number | null;
      vip_by_role: number | string | null;
      room_count: string | number | null;
    }>(
      `SELECT u.id, u.username, u.name, u.email, u.avatar_url, u.banned, u.muted, u.is_super_admin, u.created_at,
              w.coins AS coins, vm.expires_at AS vip_expires_at,
              (vr.user_id IS NOT NULL) AS vip_by_role, rc.room_count AS room_count
       FROM users u
       LEFT JOIN wallets w ON w.user_id = u.id
       LEFT JOIN (
         SELECT user_id, MAX(expires_at) AS expires_at FROM memberships
         WHERE expires_at > ? GROUP BY user_id
       ) vm ON vm.user_id = u.id
       LEFT JOIN (
         SELECT DISTINCT ur.user_id
           FROM user_roles ur JOIN roles r ON r.id = ur.role_id
          WHERE r.grants_vip = 1
       ) vr ON vr.user_id = u.id
       LEFT JOIN (
         SELECT owner_id, COUNT(*) AS room_count FROM rooms GROUP BY owner_id
       ) rc ON rc.owner_id = u.id
       ORDER BY u.created_at DESC
       LIMIT 500`,
      [Date.now()],
    );
    return rows.map((r) => ({
      id: r.id,
      name: r.name || r.username,
      username: r.username,
      email: r.email ?? "",
      avatarUrl: r.avatar_url ?? "",
      coins: Number(r.coins ?? 0),
      vipActive: r.vip_expires_at != null || Number(r.vip_by_role) === 1,
      vipExpiresAt:
        r.vip_expires_at != null
          ? Number(r.vip_expires_at)
          : Number(r.vip_by_role) === 1
            ? 4102444800000
            : 0,
      roomCount: Number(r.room_count ?? 0),
      createdAt: Number(r.created_at ?? 0),
      banned: !!r.banned,
      muted: !!r.muted,
      isSuperAdmin: !!r.is_super_admin,
    }));
  }

  /** 近 N 天趋势：每日新增用户 / 新增房间 / 充值金额 */
  async trends(days = 14) {
    const [users, rooms, orders] = await Promise.all([
      this.listUsers(),
      this.listRooms(),
      this.listOrders(),
    ]);
    const buckets: { date: string; key: string; users: number; rooms: number; revenue: number }[] = [];
    const now = new Date();
    for (let i = days - 1; i >= 0; i--) {
      const d = new Date(now);
      d.setDate(d.getDate() - i);
      buckets.push({
        date: `${d.getMonth() + 1}/${d.getDate()}`,
        key: d.toDateString(),
        users: 0,
        rooms: 0,
        revenue: 0,
      });
    }
    const idx = new Map(buckets.map((b) => [b.key, b]));
    for (const u of users) {
      const b = idx.get(new Date(u.createdAt).toDateString());
      if (b) b.users++;
    }
    for (const r of rooms) {
      const b = idx.get(new Date(r.createdAt).toDateString());
      if (b) b.rooms++;
    }
    for (const o of orders) {
      if (o.status !== "paid") continue;
      const b = idx.get(new Date(o.createdAt).toDateString());
      if (b) b.revenue += o.amount;
    }
    return buckets.map(({ key: _key, ...rest }) => rest);
  }

  async listUsers() {
    // 用户列表查 MySQL；余额同样取 MySQL 钱包表（旧实现读 Redis 余额哈希——那份数据早已不写，余额恒显示 0）
    const rows = await q<{
      id: string;
      name: string | null;
      username: string;
      email: string | null;
      avatar_url: string | null;
      banned: number;
      muted: number;
      disabled: number;
      role_id: string | null;
      is_super_admin: number;
      created_at: string | number;
      coins: string | number | null;
      invite_code: string | null;
      has_password: number;
      password_strength: number | string | null;
      password_checked_at: number | string | null;
    }>(
      `SELECT u.id, u.name, u.username, u.email, u.avatar_url, u.banned, u.muted, u.disabled,
              u.role_id, u.is_super_admin, u.created_at, w.coins AS coins, u.invite_code,
              (u.password_hash IS NOT NULL AND u.password_hash <> '') AS has_password,
              u.password_strength, u.password_checked_at
       FROM users u
       LEFT JOIN wallets w ON w.user_id = u.id
       ORDER BY u.created_at DESC`,
    );
    const ids = rows.map((r) => r.id);
    const [effectiveRoles, manualRoles] = await Promise.all([
      listEffectiveRolesForUsers(ids),
      listUserRoleIdsMap(),
    ]);
    return rows.map((r) => {
      const manualRoleIds = manualRoles[r.id] ?? [];
      const roles = effectiveRoles.get(r.id) ?? [];
      return {
        id: r.id,
        name: r.name || r.username,
        username: r.username,
        email: r.email ?? "",
        avatarUrl: r.avatar_url ?? "",
        banned: !!r.banned,
        muted: !!r.muted,
        disabled: !!r.disabled,
        isSuperAdmin:
          Number(r.is_super_admin) === 1 ||
          r.role_id === SUPER_ADMIN_ROLE_ID ||
          manualRoleIds.includes(SUPER_ADMIN_ROLE_ID),
        coins: Number(r.coins ?? 0),
        createdAt: Number(r.created_at ?? 0),
        /** 有效角色（含 VIP 自动会员 / 普通用户默认身份），给用户列表展示 */
        roles,
        /** 手动分配的角色 id（角色分配弹窗回显；不含自动会员） */
        manualRoleIds,
        /** 注册时填的邀请码；没填是空串 */
        inviteCode: r.invite_code ?? "",
        /** 账号是否有本地密码（OAuth 独立账号没有；无密码账号不参与密码强度统计） */
        hasPassword: Number(r.has_password ?? 0) === 1,
        /** true 达标 / false 不达标 / null 待核验（旧账号还没在策略上线后登录过） */
        passwordStrength:
          r.password_strength === null || r.password_strength === undefined
            ? null
            : Number(r.password_strength) === 1,
        passwordCheckedAt: Number(r.password_checked_at ?? 0) || 0,
      };
    });
  }

  /**
   * 按 ID 批量取用户展示名（GET /api/admin/user-names?ids=u1,u2）：
   * 给「开播申请的处理人」「操作日志的管理员」这类只有 user_id 的字段补昵称。
   */
  async userNames(ids: string[]) {
    const unique = [...new Set(ids.map((id) => String(id ?? "").trim()).filter(Boolean))].slice(0, 200);
    if (unique.length === 0) return [];
    const users = await getUsersByIds(unique);
    return unique.map((id) => {
      const u = users.get(id);
      return { id, name: u?.name ?? "", username: u?.username ?? "" };
    });
  }

  /** 邀请码列表 + 注册 / 充值 / 消费汇总（GET /api/admin/invites/codes）；普通邀请码创建者只看自己创建的码 */
  async listInviteCodes(opts?: { createdBy?: string }) {
    const [allCodes, stats, uncoded] = await Promise.all([
      listInviteCodeRows(),
      inviteCodeStats(),
      countUsersWithoutInviteCode(),
    ]);
    const codes = opts?.createdBy
      ? allCodes.filter((c) => c.createdBy === opts.createdBy)
      : allCodes;
    const byCode = new Map(stats.map((s) => [s.code, s]));
    const creatorIds = [...new Set(codes.map((c) => c.createdBy).filter((x): x is string => !!x))];
    const creators = creatorIds.length > 0 ? await getUsersByIds(creatorIds) : new Map();
    const num = (v: unknown) => Number(v ?? 0) || 0;
    return {
      /** 没填邀请码的账号数 */
      uncoded,
      items: codes.map((c) => {
        const s = byCode.get(c.code);
        const u = c.createdBy ? creators.get(c.createdBy) : undefined;
        return {
          ...c,
          creatorName: u?.name ?? u?.username ?? "",
          creatorUsername: u?.username ?? "",
          users: num(s?.users),
          payers: num(s?.payers),
          paidFen: num(s?.paid_fen),
          paidCoins: num(s?.paid_coins),
          spend: num(s?.spend),
          refund: num(s?.refund),
          income: num(s?.income),
          balance: num(s?.balance),
        };
      }),
    };
  }

  /** 新建邀请码（POST /api/admin/invite-create）：统一存大写；重复的拒掉 */
  async createInviteCode(
    input: { code?: unknown; remark?: unknown },
    adminId: string,
  ): Promise<InviteCodeRecord> {
    const code = normalizeInviteCode(input.code);
    if (!INVITE_CODE_RE.test(code)) {
      throw new BizException(ErrorCode.INVALID_AMOUNT, "邀请码需 2–32 位，可用字母、数字、下划线和连字符");
    }
    const remark = typeof input.remark === "string" ? input.remark.trim().slice(0, 200) : "";
    if (await getInviteCode(code)) {
      throw new BizException(ErrorCode.CONFLICT, "邀请码已存在", 409);
    }
    // 管理员（超级管理员 / 管理员角色）不受数量限制；其他账号只能有一个邀请码（与创建者永久绑定）
    const actor = await resolveAdmin(adminId);
    const actorRoles = await listUserRoleIds(adminId);
    const unlimited =
      actor.isSuperAdmin || actorRoles.includes(ADMIN_ROLE_ID) || actorRoles.includes(SUPER_ADMIN_ROLE_ID);
    if (!unlimited && (await listInviteCodeRows()).some((c) => c.createdBy === adminId)) {
      throw new BizException(ErrorCode.CONFLICT, "每个账号只能创建一个邀请码", 409);
    }
    let created: InviteCodeRecord;
    try {
      created = await insertInviteCode({ code, remark, createdBy: adminId, unlimited });
    } catch (e) {
      // 并发建同一个码 / 同一账号并发建两个码：数据库约束兜底
      if ((e as { code?: string }).code === "ER_DUP_ENTRY") {
        throw new BizException(ErrorCode.CONFLICT, "邀请码已存在", 409);
      }
      if ((e as Error).message === "INVITE_CREATOR_HAS_CODE") {
        throw new BizException(ErrorCode.CONFLICT, "每个账号只能创建一个邀请码", 409);
      }
      throw e;
    }
    await writeAdminAuditLog("invite_create", adminId, { code, remark });
    return created;
  }

  /** 改备注 / 停用或启用（POST /api/admin/invite-update）。停用后不能再用来注册，已注册的照常统计 */
  async updateInviteCode(
    codeRaw: string,
    patch: { remark?: unknown; disabled?: unknown },
    adminId: string,
  ): Promise<InviteCodeRecord> {
    const code = normalizeInviteCode(codeRaw);
    const existing = await getInviteCode(code);
    if (!existing) {
      throw new BizException(ErrorCode.NOT_FOUND, "邀请码不存在");
    }
    // 只有能看全部邀请码的管理员（users.read 或超管）才能改别人的码；普通邀请码创建者只能管自己的
    if (!(await adminHasAnyPerm(adminId, ["users.read"])) && existing.createdBy !== adminId) {
      throw new BizException(ErrorCode.FORBIDDEN, "只能管理自己创建的邀请码", 403);
    }
    const next: { remark?: string; disabled?: boolean } = {};
    if (patch.remark !== undefined) {
      next.remark = typeof patch.remark === "string" ? patch.remark.trim().slice(0, 200) : "";
    }
    if (patch.disabled !== undefined) next.disabled = patch.disabled === true;
    if (Object.keys(next).length === 0) {
      throw new BizException(ErrorCode.INVALID_AMOUNT, "没有要修改的内容");
    }
    await updateInviteCodeRow(code, next);
    await writeAdminAuditLog("invite_update", adminId, { code, ...next });
    return { ...existing, ...next, updatedAt: Date.now() };
  }

  /** 账号明细（GET /api/admin/invites/users）：某个邀请码注册的账号，不传 = 全部账号 */
  async listInviteUsers(code?: string, opts?: { createdBy?: string }) {
    const normalized = normalizeInviteCode(code);
    if (opts?.createdBy) {
      const own = (await listInviteCodeRows()).filter((c) => c.createdBy === opts.createdBy);
      const ownCodes = new Set(own.map((c) => c.code));
      if (normalized) {
        return ownCodes.has(normalized) ? listInviteUsers(normalized) : [];
      }
      const all = await listInviteUsers();
      return all.filter((u) => !!u.inviteCode && ownCodes.has(u.inviteCode));
    }
    return listInviteUsers(normalized || undefined);
  }

  /** 邀请码推广链接：优先跳跳猫短链，失败回落长链 */
  async invitePromoLink(
    codeRaw: string,
    baseUrl: string,
    opts: { adminId: string; canReadAll: boolean; refresh?: boolean },
  ): Promise<{ code: string; url: string; kind: "short" | "long"; reason?: string; longUrl: string }> {
    const code = normalizeInviteCode(codeRaw);
    const existing = await getInviteCode(code);
    if (!existing) throw new BizException(ErrorCode.NOT_FOUND, "邀请码不存在", 404);
    if (!opts.canReadAll && existing.createdBy !== opts.adminId) {
      throw new BizException(ErrorCode.FORBIDDEN, "只能管理自己创建的邀请码", 403);
    }
    const longUrl = `${baseUrl.replace(/\/+$/, "")}/register?invite=${encodeURIComponent(code)}`;
    // 短链目标优先指向域名导航页（首用/备用/收藏域名），把注册路径放在 next 里：
    // 访客每次点推广短链都会先看到导航页，选一个可用域名后再带着 invite 进入注册页；
    // 没有配置导航域名时退化为直接打开注册页。
    const navRaw = String(config.navDomain ?? "")
      .split(/[,，\s]+/)
      .map((x) => x.trim())
      .find(Boolean);
    let targetUrl = longUrl;
    if (navRaw) {
      try {
        const base = new URL(baseUrl);
        const navHost = navRaw
          .replace(/^https?:\/\//i, "")
          .replace(/\/.*$/, "")
          .replace(/:\d+$/, "")
          .toLowerCase();
        if (navHost) {
          const u = new URL(`${base.protocol}//${navHost}${base.port ? `:${base.port}` : ""}/`);
          u.searchParams.set("next", `/register?invite=${encodeURIComponent(code)}`);
          targetUrl = u.toString();
        }
      } catch {
        /* 地址不合法时退回注册长链 */
      }
    }
    const r = await resolveInviteLink(code, longUrl, { refresh: opts.refresh, targetUrl });
    return { code, longUrl, ...r };
  }

  /**
   * 受限管理员改动了「不该由他管的账号」时拒绝：
   *   - 超管账号：只有超管能改（否则持 users.password 的管理员可以重置超管密码接管全站）；
   *   - 自己的账号：涉及资金的敏感操作不允许自己对自己做（allowSelf=false 时）。
   * 超管不受这两条限制。
   */
  private async assertMayManageUser(
    targetUserId: string,
    adminId: string,
    what: string,
    opts: { allowSelf: boolean },
  ): Promise<void> {
    const actor = await resolveAdmin(adminId);
    if (actor.isSuperAdmin) return;
    if (!opts.allowSelf && targetUserId === adminId) {
      throw new BizException(ErrorCode.FORBIDDEN, `不能对自己的账号执行「${what}」`, 403);
    }
    const target = await getUserById(targetUserId);
    if (target?.isSuperAdmin) {
      throw new BizException(ErrorCode.FORBIDDEN, `仅超级管理员可以对管理员账号执行「${what}」`, 403);
    }
  }

  async setUserFlag(userId: string, field: "banned" | "muted", value: boolean, adminId: string) {
    // 校验存在，避免对不存在的 id 盲写出脏 hash（批量操作尤其容易带入无效 id）
    const user = await getUserById(userId);
    if (!user) throw new BizException(ErrorCode.NOT_FOUND, "用户不存在", 404);
    // 超管（admin）账号不能被封禁/禁言：封禁超管会把管理员锁死在登录外
    if (user.isSuperAdmin && (field === "banned" || field === "muted") && value) {
      throw new BizException(ErrorCode.FORBIDDEN, "管理员账号不可封禁/禁言", 403);
    }
    await setUserField(userId, field, value ? "true" : "false");
    await writeAdminAuditLog(`user_${field}_${value}`, adminId, { userId });
    return { ok: true };
  }

  /** 管理员账号启用/禁用（超管专用开关，封禁/禁言之外的整体启停） */
  async setUserEnabled(userId: string, enabled: boolean, adminId: string) {
    const user = await getUserById(userId);
    if (!user) throw new BizException(ErrorCode.NOT_FOUND, "用户不存在", 404);
    // 仅超管账号可走启停开关（普通账号用封禁/禁言）
    if (!user.isSuperAdmin) {
      throw new BizException(ErrorCode.FORBIDDEN, "仅管理员账号可启用/禁用", 403);
    }
    // 权限锁：禁用超管时，须保留至少 1 个启用中的最高权限账号（即需 ≥2 超管才能关掉最后一个）
    if (!enabled) {
      const activeSupers = await q1<{ n: string | number }>(
        `SELECT COUNT(*) AS n FROM users u
          WHERE u.is_super_admin = 1 OR u.role_id = 'super_admin'
             OR EXISTS (SELECT 1 FROM user_roles ur WHERE ur.user_id = u.id AND ur.role_id = 'super_admin')`,
      );
      const total = Number(activeSupers?.n ?? 0);
      const otherActive = total - (user.disabled === "true" ? 0 : 1);
      if (otherActive < 1) {
        throw new BizException(
          ErrorCode.FORBIDDEN,
          "系统至少需保留 1 个启用中的最高权限账号，无法禁用最后一个超管",
          403,
        );
      }
    }
    await setUserField(userId, "disabled", enabled ? "false" : "true");
    await writeAdminAuditLog(`user_${enabled ? "enabled" : "disabled"}`, adminId, { userId });
    invalidateAdminContext(userId);
    return { ok: true };
  }

  /** 编辑用户资料（昵称 / 邮箱 / 头像） */
  async adminUserUpdate(
    userId: string,
    input: { name?: string; email?: string; avatarUrl?: string },
    adminId: string,
  ) {
    const user = await getUserById(userId);
    if (!user) throw new BizException(ErrorCode.NOT_FOUND, "用户不存在", 404);
    await this.assertMayManageUser(userId, adminId, "编辑资料", { allowSelf: true });
    const r = redis();
    if (input.name !== undefined && input.name.trim()) {
      await setUserField(userId, "name", input.name.trim());
    }
    if (input.email !== undefined) {
      const email = input.email.trim();
      if (email !== (user.email ?? "")) {
        if (email) {
          const existing = await r.get(Keys.userByEmail(email));
          if (existing && existing !== userId) {
            throw new BizException(ErrorCode.INVALID_AMOUNT, "邮箱已被其他用户占用");
          }
          await r.set(Keys.userByEmail(email), userId);
        }
        if (user.email) await r.del(Keys.userByEmail(user.email));
        await setUserField(userId, "email", email);
      }
    }
    if (input.avatarUrl !== undefined) {
      await setUserField(userId, "avatarUrl", input.avatarUrl.trim());
    }
    await writeAdminAuditLog("admin_user_update", adminId, { userId });
    return { ok: true };
  }

  /** 管理员重置用户密码 */
  async adminUserPassword(userId: string, password: string, adminId: string) {
    const policyOn = await isPasswordPolicyEnabled();
    if (!password || (policyOn ? !passwordMeetsPolicy(password) : password.length < 6)) {
      throw new BizException(
        ErrorCode.INVALID_AMOUNT,
        policyOn ? `密码需满足：${PASSWORD_POLICY_HINT}` : "密码至少 6 位",
      );
    }
    const user = await getUserById(userId);
    if (!user) throw new BizException(ErrorCode.NOT_FOUND, "用户不存在", 404);
    await this.assertMayManageUser(userId, adminId, "重置密码", { allowSelf: false });
    const hash = await bcrypt.hash(password, 10);
    // setUserField 写 passwordHash 时会顺带吊销该用户的全部登录态（令牌版本 +1）
    await setUserField(userId, "passwordHash", hash);
    await recordPasswordStrength(userId, passwordMeetsPolicy(password));
    await writeAdminAuditLog("admin_user_password_reset", adminId, { userId });
    return { ok: true };
  }

  /** 查看用户交易流水 */
  async userTransactions(userId: string, limit = 20) {
    const user = await getUserById(userId);
    if (!user) throw new BizException(ErrorCode.NOT_FOUND, "用户不存在", 404);
    return this.wallet.transactions(userId, limit);
  }

  /**
   * 管理员调整用户余额（正数增加 / 负数扣减）。
   * 防护：
   *   - 单次幅度有上限（admin_balance_adjust_max，默认 100000 币），大额必须填原因；
   *   - 受限管理员不能给自己加币、不能动超管的钱包；
   *   - 余额变更与流水在同一事务里、对钱包行加锁，和送礼/充值等并发写入互斥
   *     （旧实现「先读余额 → 再非原子 UPDATE → 再写流水」，并发时流水里的 balance_after 是错的）。
   */
  async adminBalanceAdjust(userId: string, delta: number, reason: string, adminId: string) {
    if (!Number.isFinite(delta) || !Number.isInteger(delta) || delta === 0) {
      throw new BizException(ErrorCode.INVALID_AMOUNT, "调整数额需为非零整数");
    }
    const user = await getUserById(userId);
    if (!user) throw new BizException(ErrorCode.NOT_FOUND, "用户不存在", 404);
    await this.assertMayManageUser(userId, adminId, "调整余额", { allowSelf: false });

    const cfg = await this.system.getConfig();
    const max = Math.max(1, Number(cfg.admin_balance_adjust_max ?? 100000));
    const note = reason.trim();
    if (Math.abs(delta) > max) {
      throw new BizException(ErrorCode.INVALID_AMOUNT, `单次调整不能超过 ${max} 币`);
    }
    if (!note && Math.abs(delta) >= 1000) {
      throw new BizException(ErrorCode.INVALID_AMOUNT, "调整 1000 币及以上必须填写原因");
    }

    const after = await tx(async (conn) => {
      await conn.execute(
        `INSERT INTO wallets (user_id, coins, frozen_coins, total_recharged, total_withdrawn, total_received, updated_at)
         VALUES (?, 0, 0, 0, 0, 0, ?) ON DUPLICATE KEY UPDATE user_id = user_id`,
        [userId, Date.now()],
      );
      const [rows] = await conn.query("SELECT coins FROM wallets WHERE user_id = ? LIMIT 1 FOR UPDATE", [
        userId,
      ]);
      const before = Number((rows as Array<{ coins: string | number }>)[0]?.coins ?? 0);
      const next = before + delta;
      if (next < 0) {
        throw new BizException(ErrorCode.INSUFFICIENT_BALANCE, `余额不足（当前 ${before}）`);
      }
      const now = Date.now();
      await conn.execute("UPDATE wallets SET coins = ?, updated_at = ? WHERE user_id = ?", [
        next,
        now,
        userId,
      ]);
      const meta = note || "管理员调整";
      await conn.execute(
        `INSERT INTO wallet_transactions (id, user_id, type, amount, balance_after, ref_id, meta, created_at)
         VALUES (?, ?, 'admin_adjust', ?, ?, ?, ?, ?)`,
        [genId("tx_"), userId, delta, next, meta, meta, now],
      );
      return next;
    });
    await writeAdminAuditLog("admin_balance_adjust", adminId, { userId, delta, reason: note });
    return { coins: after };
  }

  /** 管理端房间列表：含 viewerCount / streamKey / recordEnabled（录播与在播治理需要） */
  async listRooms() {
    const rows = await listRooms({ includeBanned: true, limit: 500 });
    // 房主展示名：批量 JOIN 用户表（一次 IN 查询，避免每行查一次）
    const ownerIds = [...new Set(rows.map((r) => r.ownerId).filter(Boolean))];
    const [counts, owners] = await Promise.all([
      countViewersBatch(rows.map((r) => r.id)),
      getUsersByIds(ownerIds),
    ]);
    return rows.map((r) => {
      const owner = owners.get(r.ownerId);
      return {
        id: r.id,
        title: r.title,
        ownerId: r.ownerId,
        /** 房主昵称 / 用户名（后台不再只显示 u_xxx） */
        ownerName: owner?.name ?? "",
        ownerUsername: owner?.username ?? "",
        isPublic: r.isPublic,
        category: r.category,
        status: r.status,
        banned: r.banned,
        recordEnabled: r.recordEnabled ?? false,
        /** normal = 主播自己开的房间；redirect = 内容源观看房（不显示付费房开关） */
        roomType: r.roomType ?? "normal",
        streamKey: r.streamKey,
        viewerCount: counts.get(r.id)?.viewerCount ?? 0,
        createdAt: r.createdAt,
        announcement: r.announcement ?? "",
      };
    });
  }

  /** 管理端在播房间列表：仅 status='active'，含 viewerCount / streamKey / recordEnabled */
  async listActiveRooms() {
    const all = await this.listRooms();
    return all.filter((r) => r.status === "active");
  }

  async adminRoomUpdate(
    roomId: string,
    input: { title?: string; isPublic?: boolean; category?: string; announcement?: string },
    adminId: string,
  ) {
    const room = await getRoom(roomId);
    if (!room) throw new BizException(ErrorCode.NOT_FOUND, "房间不存在", 404);
    if (input.title !== undefined && input.title.trim()) {
      await setRoomField(roomId, "title", input.title.trim());
    }
    if (input.isPublic !== undefined) {
      await setRoomField(roomId, "isPublic", input.isPublic ? "true" : "false");
    }
    if (input.category !== undefined) {
      await setRoomField(roomId, "category", input.category.trim());
    }
    if (input.announcement !== undefined) {
      await setRoomField(roomId, "announcement", input.announcement);
    }
    await writeAdminAuditLog("admin_room_update", adminId, { roomId });
    return { ok: true };
  }

  async adminRoomDelete(roomId: string, adminId: string) {
    const room = await getRoom(roomId);
    // 审计 L1 修复：裸 Error 会走 500（泄堆栈），改 BizException 走 404 语义
    if (!room) throw new BizException(ErrorCode.NOT_FOUND, "房间不存在", 404);
    await deleteRoom(roomId);
    await writeAdminAuditLog("admin_room_delete", adminId, { roomId });
    return { ok: true };
  }

  async adminRoomBan(roomId: string, banned: boolean, adminId: string) {
    await setRoomField(roomId, "banned", banned ? "true" : "false");
    await writeAdminAuditLog(`admin_room_ban_${banned}`, adminId, { roomId });
    return { ok: true };
  }

  /**
   * 房间级录播开关（admin 全权治理）：
   * 写 rooms.record_enabled，Worker 开播/在播时读取该字段决定是否入队录制。
   * Worker 未启动（无 Redis 心跳）时开关状态仍保存，返回提示告知录播不会实际进行。
   */
  async adminRoomRecord(roomId: string, enable: boolean, adminId: string) {
    const room = await getRoom(roomId);
    if (!room) throw new BizException(ErrorCode.NOT_FOUND, "房间不存在", 404);
    await setRoomField(roomId, "recordEnabled", enable ? "true" : "false");
    const workerAlive = await recordingWorkerAlive();
    await writeAdminAuditLog("admin_room_record", adminId, { roomId, enable });
    return {
      ok: true,
      roomId,
      recordEnabled: enable,
      workerAlive,
      message: workerAlive
        ? enable
          ? "录播已开启"
          : "录播已关闭"
        : "录播 Worker 未启动，已保存开关状态",
    };
  }

  /**
   * 强推下播（admin 全权治理）：调 reconciler 同款逻辑复位 idle。
   * 1) 尽力删除 MediaMTX 路径（断掉推流会话，主播端被踢）
   * 2) rooms.status 复位 idle 并广播 room.status（房间内所有人收到断流提示）
   * 3) 写审计日志
   */
  async adminRoomForceStop(roomId: string, adminId: string) {
    const room = await getRoom(roomId);
    if (!room) throw new BizException(ErrorCode.NOT_FOUND, "房间不存在", 404);
    if (room.status !== "active") {
      throw new BizException(ErrorCode.CONFLICT, "房间不在直播中");
    }

    // 尽力踢流：MediaMTX 不可达不阻断状态复位（对账兜底仍会收尾）
    let streamKicked = false;
    if (room.streamId) {
      try {
        const { StreamService } = await import("../stream/stream.service");
        const stream = new StreamService();
        await stream.deleteStream(room.streamId, room.provider);
        streamKicked = true;
      } catch {
        /* ignore */
      }
    }

    const { setRoomStatus } = await import("../common/room-store");
    await setRoomStatus(roomId, "idle");
    await writeAdminAuditLog("admin_room_force_stop", adminId, {
      roomId,
      streamKicked,
      ownerId: room.ownerId,
    });
    return {
      ok: true,
      roomId,
      status: "idle" as const,
      streamKicked,
      message: "已强制下播，房间内观众将收到断流提示",
    };
  }

  /** 全站录播列表（跨房间汇总，按时间倒序，最多 200 条） */
  async listRecordings() {
    const roomList = await listRooms({ includeBanned: true, limit: 500 });
    const roomIds = roomList.map((rm) => rm.id);
    if (roomIds.length === 0) return [];
    const titleMap = new Map(roomList.map((rm) => [rm.id, rm.title]));
    const ownerMap = new Map(roomList.map((rm) => [rm.id, rm.ownerId]));

    // 两阶段批量：所有房间的录播索引一次往返，全部录播详情再一次往返
    // 每房间只取最新 200 条（score=时间戳）
    const phase1 = await redisPipeline<string[]>((p) => {
      for (const roomId of roomIds) {
        p.zrevrange(`room:recordings:${roomId}`, 0, 199);
      }
    });

    const refs: { recId: string; roomId: string; roomTitle: string; ownerId: string }[] = [];
    roomIds.forEach((roomId, i) => {
      const recIds = (phase1[i] as string[]) ?? [];
      const title = titleMap.get(roomId) ?? roomId;
      const ownerId = ownerMap.get(roomId) ?? "";
      for (const recId of recIds) refs.push({ recId, roomId, roomTitle: title, ownerId });
    });
    if (refs.length === 0) return [];

    const rows = await redisPipeline<Record<string, string>>((p) => {
      for (const ref of refs) p.hgetall(Keys.recording(ref.recId));
    });

    const items = rows
      .map((rec, i) => ({ rec, ref: refs[i] }))
      .filter(({ rec }) => rec && rec.id)
      .map(({ rec, ref }) => ({
        id: rec.id,
        roomId: ref.roomId,
        roomTitle: ref.roomTitle,
        ownerId: ref.ownerId,
        duration: Number(rec.duration ?? 0),
        createdAt: Number(rec.createdAt ?? 0),
        downloadUrl: rec.downloadUrl,
      }))
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, 200);

    // 录播所属房间的房主：批量补昵称 / 用户名
    const ownerIds = [...new Set(items.map((it) => it.ownerId).filter(Boolean))];
    const owners = await getUsersByIds(ownerIds);
    return items.map((it) => {
      const owner = owners.get(it.ownerId);
      return {
        ...it,
        ownerName: owner?.name ?? "",
        ownerUsername: owner?.username ?? "",
      };
    });
  }

  /** 删除录播记录 */
  async deleteRecording(recordingId: string, adminId: string) {
    const r = redis();
    const rec = await r.hgetall(Keys.recording(recordingId));
    if (!rec || !rec.id) throw new BizException(ErrorCode.NOT_FOUND, "录播不存在", 404);
    await redisPipeline((p) => {
      p.del(Keys.recording(recordingId));
      if (rec.roomId) p.zrem(`room:recordings:${rec.roomId}`, recordingId);
    });
    await writeAdminAuditLog("admin_recording_delete", adminId, { recordingId, roomId: rec.roomId });
    return { ok: true };
  }

  /** 提现列表：在钱包侧数据上补申请人昵称 / 用户名（批量 IN 查询） */
  async listWithdrawals(status: string) {
    const rows = await this.wallet.listWithdrawalsByStatus(status);
    const userIds = [...new Set(rows.map((r) => r.userId))];
    const users = await getUsersByIds(userIds);
    return rows.map((r) => {
      const u = users.get(r.userId);
      return {
        ...r,
        /** 申请人昵称 / 用户名（后台不再只显示用户 ID） */
        userName: u?.name ?? "",
        username: u?.username ?? "",
      };
    });
  }

  async processWithdrawal(id: string, action: "approve" | "reject", adminId: string) {
    // 受限管理员不能审核自己的提现（否则等于自己给自己放款）
    const wd = await getWithdrawal(id);
    if (wd && wd.user_id === adminId) {
      const actor = await resolveAdmin(adminId);
      if (!actor.isSuperAdmin) {
        throw new BizException(ErrorCode.FORBIDDEN, "不能审核自己的提现申请", 403);
      }
    }
    const result = await this.wallet.adminProcessWithdrawal(id, action, adminId);
    await writeAdminAuditLog(`withdrawal_${action}`, adminId, { id });
    return result;
  }

  /** 手动补单（支付回调丢失时人工入账） */
  async completeOrder(orderId: string, adminId: string) {
    // 受限管理员不能给自己的订单补单（等于不付钱给自己加币）
    const order = await getPaymentOrder(orderId);
    if (order && order.userId === adminId) {
      const actor = await resolveAdmin(adminId);
      if (!actor.isSuperAdmin) {
        throw new BizException(ErrorCode.FORBIDDEN, "不能核账自己的订单", 403);
      }
    }
    const result = await this.wallet.adminCompleteOrder(orderId, adminId);
    await writeAdminAuditLog("admin_order_complete", adminId, { orderId, coins: result.coins });
    return result;
  }

  /** 订单列表（收款码渠道默认看"待核对"，也可按状态 / 通道过滤） */
  async listOrders(status?: string, provider?: string) {
    const rows = await this.wallet.adminListOrders(status as never, 200, provider);
    // 充值申请人 / 审核人：带上用户名 / 昵称；只显示 u_xxx 后台看不出是谁
    const ids = [
      ...new Set(
        rows
          .flatMap((o) => [o.userId, o.reviewedBy])
          .filter((x): x is string => typeof x === "string" && x.length > 0),
      ),
    ];
    const users = await getUsersByIds(ids);
    // 充值用户注册时使用的邀请码 → 邀请码创建人（上级邀请人）
    const usedInviteCodes = [
      ...new Set(
        [...users.values()]
          .map((u) => u.inviteCode)
          .filter((c): c is string => typeof c === "string" && c.length > 0),
      ),
    ];
    const inviteRows = await Promise.all(usedInviteCodes.map((c) => getInviteCode(c)));
    const codeToInviter = new Map<string, string>();
    for (const inv of inviteRows) {
      if (inv?.createdBy) codeToInviter.set(inv.code, inv.createdBy);
    }
    const inviterUsers = await getUsersByIds([...new Set(codeToInviter.values())]);
    return rows.map((o) => {
      const u = users.get(o.userId);
      const reviewer = users.get(o.reviewedBy ?? "");
      const inviteCode = u?.inviteCode ?? "";
      const inviterId = inviteCode ? (codeToInviter.get(inviteCode) ?? "") : "";
      const inviter = inviterId ? inviterUsers.get(inviterId) : undefined;
      return {
        id: o.orderId,
        // 后台看的短订单号：YYYYMMDD-HHMMSS-XXX（内部 ID 不动——网关的 out_trade_no 有长度限制）
        displayNo: orderDisplayNo(o.createdAt, o.orderId),
        userId: o.userId,
        userName: u?.name ?? "",
        username: u?.username ?? "",
        // 充值账号的上级邀请归属：hasInviter=false 表示注册时没填邀请码
        inviteCode,
        hasInviter: inviteCode.length > 0,
        inviterId,
        inviterName: inviter?.name ?? "",
        inviterUsername: inviter?.username ?? "",
        amount: o.amount,
        coins: o.coins,
        provider: o.provider,
        status: o.status,
        remarkCode: o.remarkCode,
        payerNote: o.payerNote,
        screenshotUrl: o.screenshotUrl,
        reviewedBy: o.reviewedBy,
        reviewerName: reviewer?.name ?? "",
        reviewerUsername: reviewer?.username ?? "",
        reviewedAt: o.reviewedAt,
        tradeNo: o.tradeNo,
        paidAt: o.paidAt,
        createdAt: o.createdAt,
      };
    });
  }

  /** 付款截图（用户上传的转账凭证）：只给有订单查看权限的管理员看，不公开静态托管 */
  sendClaimShot(file: string, res: Response) {
    if (!/^clm_[a-z0-9]+_[a-f0-9]{8}\.(png|jpe?g|webp)$/i.test(file)) {
      throw new BizException(ErrorCode.NOT_FOUND, "截图不存在", 404);
    }
    const p = path.join(CLAIM_SHOT_DIR, file);
    if (!fs.existsSync(p)) throw new BizException(ErrorCode.NOT_FOUND, "截图不存在", 404);
    res.sendFile(p);
  }

  /** 收款码核账：驳回（未收到款/信息不符） */
  async rejectOrder(orderId: string, adminId: string) {
    const result = await this.wallet.adminRejectOrder(orderId, adminId);
    await writeAdminAuditLog("admin_order_reject", adminId, { orderId });
    return result;
  }

  async listRoles() {
    return listRolesWithCounts();
  }

  /** 新建自定义角色（内置角色已由迁移脚本写好，不能在这里改） */
  async createRole(
    input: {
      name?: unknown;
      description?: unknown;
      permissions?: unknown;
      grantsVip?: unknown;
      grantsBroadcast?: unknown;
      grantsExternalSource?: unknown;
    },
    adminId: string,
  ) {
    const name = typeof input.name === "string" ? input.name.trim() : "";
    if (!name || name.length > 32) {
      throw new BizException(ErrorCode.INVALID_AMOUNT, "角色名称必填且不超过 32 字");
    }
    if (await roleNameExists(name)) {
      throw new BizException(ErrorCode.CONFLICT, "角色名已存在", 409);
    }
    const description = typeof input.description === "string" ? input.description.trim().slice(0, 255) : "";
    let role;
    try {
      role = await createRoleRow({
        name,
        description,
        permissions: sanitizePermissions(input.permissions),
        grantsVip: input.grantsVip === true,
        grantsBroadcast: input.grantsBroadcast === true,
        grantsExternalSource: input.grantsExternalSource === true,
      });
    } catch (e) {
      if ((e as { code?: string }).code === "ER_DUP_ENTRY") {
        throw new BizException(ErrorCode.CONFLICT, "角色名已存在", 409);
      }
      throw e;
    }
    await writeAdminAuditLog("role_create", adminId, { roleId: role.id, name: role.name });
    return role;
  }

  /** 改自定义角色的名称 / 说明 / 权限 / 权益；内置角色固定 */
  async updateRole(
    roleId: string,
    patch: {
      name?: unknown;
      description?: unknown;
      permissions?: unknown;
      grantsVip?: unknown;
      grantsBroadcast?: unknown;
      grantsExternalSource?: unknown;
    },
    adminId: string,
  ) {
    const id = (roleId ?? "").trim();
    const existing = await getRole(id);
    if (!existing) throw new BizException(ErrorCode.NOT_FOUND, "角色不存在", 404);
    if (existing.isSystem || SYSTEM_ROLE_IDS.has(existing.id)) {
      throw new BizException(ErrorCode.FORBIDDEN, "内置角色不能修改，请新建自定义角色", 403);
    }
    const next: {
      name?: string;
      description?: string;
      permissions?: string[];
      grantsVip?: boolean;
      grantsBroadcast?: boolean;
      grantsExternalSource?: boolean;
    } = {};
    if (patch.name !== undefined) {
      const name = typeof patch.name === "string" ? patch.name.trim() : "";
      if (!name || name.length > 32) {
        throw new BizException(ErrorCode.INVALID_AMOUNT, "角色名称必填且不超过 32 字");
      }
      if (await roleNameExists(name, id)) {
        throw new BizException(ErrorCode.CONFLICT, "角色名已存在", 409);
      }
      next.name = name;
    }
    if (patch.description !== undefined) {
      next.description = typeof patch.description === "string" ? patch.description.trim().slice(0, 255) : "";
    }
    if (patch.permissions !== undefined) next.permissions = sanitizePermissions(patch.permissions);
    if (patch.grantsVip !== undefined) next.grantsVip = patch.grantsVip === true;
    if (patch.grantsBroadcast !== undefined) next.grantsBroadcast = patch.grantsBroadcast === true;
    if (patch.grantsExternalSource !== undefined) {
      next.grantsExternalSource = patch.grantsExternalSource === true;
    }
    if (Object.keys(next).length === 0) {
      throw new BizException(ErrorCode.INVALID_AMOUNT, "没有要修改的内容");
    }
    let row;
    try {
      row = await updateRoleRow(id, next);
    } catch (e) {
      if ((e as { code?: string }).code === "ER_DUP_ENTRY") {
        throw new BizException(ErrorCode.CONFLICT, "角色名已存在", 409);
      }
      throw e;
    }
    invalidateAdminContext();
    invalidateUserPerms();
    await writeAdminAuditLog("role_update", adminId, { roleId: id, ...next });
    return row;
  }

  async deleteRole(roleId: string, adminId: string) {
    const id = (roleId ?? "").trim();
    const existing = await getRole(id);
    if (!existing) throw new BizException(ErrorCode.NOT_FOUND, "角色不存在", 404);
    if (existing.isSystem || SYSTEM_ROLE_IDS.has(id)) {
      throw new BizException(ErrorCode.FORBIDDEN, "内置角色不能删除", 403);
    }
    const users = await countRoleUsers(id);
    if (users > 0) {
      throw new BizException(ErrorCode.CONFLICT, `还有 ${users} 个账号在使用该角色，请先解除`, 409);
    }
    await deleteRoleRow(id);
    invalidateAdminContext();
    invalidateUserPerms();
    await writeAdminAuditLog("role_delete", adminId, { roleId: id });
    return { ok: true };
  }

  /** 覆盖设置账号的手动角色（可多角色）；超级管理员至少保留一个启用中的 */
  async setUserRolesForUser(userId: string, roleIdsRaw: unknown, adminId: string) {
    const user = await getUserById(userId);
    if (!user) throw new BizException(ErrorCode.NOT_FOUND, "用户不存在", 404);
    const roleIds = Array.isArray(roleIdsRaw)
      ? [...new Set(roleIdsRaw.filter((x): x is string => typeof x === "string" && x.length > 0))]
      : [];
    const roles = await Promise.all(roleIds.map((id) => getRole(id)));
    const missing = roleIds.filter((id, i) => !roles[i]);
    if (missing.length > 0) {
      throw new BizException(ErrorCode.NOT_FOUND, `角色不存在：${missing.join("、")}`, 404);
    }
    const willBeSuper = roleIds.includes(SUPER_ADMIN_ROLE_ID);
    const currentRoleIds = await listUserRoleIds(userId);
    const wasSuper = !!user.isSuperAdmin || currentRoleIds.includes(SUPER_ADMIN_ROLE_ID);
    const actor = await resolveAdmin(adminId);
    if (!actor.isSuperAdmin) {
      // 非超管的「分配角色」权限不能碰超管账号，也不能授/撤超级管理员角色
      if (wasSuper || willBeSuper) {
        throw new BizException(ErrorCode.FORBIDDEN, "只有超级管理员可以分配或取消超级管理员角色", 403);
      }
      // 只能增删自己权限范围内的角色（防止通过分配角色给自己/别人提权）
      const currentSet = new Set(currentRoleIds);
      const nextSet = new Set(roleIds);
      const changedIds = [
        ...currentRoleIds.filter((id) => !nextSet.has(id)),
        ...roleIds.filter((id) => !currentSet.has(id)),
      ];
      if (changedIds.length > 0) {
        const currentRoles = (await getStoredRolesForUsers([userId])).get(userId) ?? [];
        const roleById = new Map(currentRoles.map((r) => [r.id, r]));
        for (let i = 0; i < roleIds.length; i += 1) {
          const r = roles[i];
          if (r) roleById.set(r.id, r);
        }
        for (const id of changedIds) {
          const role = roleById.get(id);
          for (const perm of role?.permissions ?? []) {
            if (!matchPermission(perm, actor.permissions)) {
              throw new BizException(
                ErrorCode.FORBIDDEN,
                `不能分配超过自己权限范围的角色：${role?.name ?? id}`,
                403,
              );
            }
          }
        }
      }
    }
    if (wasSuper && !willBeSuper) {
      const others = await countActiveSuperAdmins(userId);
      if (others < 1) {
        throw new BizException(
          ErrorCode.CONFLICT,
          "系统至少需要保留一个启用中的超级管理员，不能取消最后一个超管",
          409,
        );
      }
    }
    await setUserRoles(userId, roleIds, adminId);
    invalidateAdminContext(userId);
    invalidateUserPerms(userId);
    await writeAdminAuditLog("user_roles_set", adminId, { userId, roleIds });
    return { ok: true, roleIds };
  }

  /** 兼容旧单角色接口：roleId=null 表示清空（只保留默认普通用户身份） */
  async setUserRole(userId: string, roleId: string | null, adminId: string) {
    return this.setUserRolesForUser(userId, roleId ? [roleId] : [], adminId);
  }

  /** 角色分配页的账号列表：只给分配角色需要的数据，不暴露邮箱 / 余额等 */
  async listRoleAssignUsers() {
    const rows = await q<{ id: string; name: string | null; username: string }>(
      "SELECT id, name, username FROM users ORDER BY created_at DESC",
    );
    const ids = rows.map((r) => r.id);
    const [effective, manual] = await Promise.all([
      listEffectiveRolesForUsers(ids),
      listUserRoleIdsMap(),
    ]);
    return rows.map((r) => ({
      id: r.id,
      name: r.name || r.username,
      username: r.username,
      roles: effective.get(r.id) ?? [],
      manualRoleIds: manual[r.id] ?? [],
    }));
  }

  async listAudit(limit = 100) {
    type AuditRow = { adminId?: string } & Record<string, unknown>;
    const entries = await redis().lrange(Keys.adminAuditLog, 0, limit - 1);
    const parsed = entries
      .map((e) => {
        try {
          return JSON.parse(e) as AuditRow;
        } catch {
          return null;
        }
      })
      .filter((e): e is AuditRow => e != null);
    // 操作人：批量补昵称 / 用户名，后台「操作日志」不再只显示 u_xxx
    const adminIds = [
      ...new Set(
        parsed
          .map((e) => e.adminId)
          .filter((id): id is string => typeof id === "string" && id.length > 0),
      ),
    ];
    const admins = await getUsersByIds(adminIds);
    return parsed.map((e) => {
      const admin = e.adminId ? admins.get(e.adminId) : undefined;
      return {
        ...e,
        adminName: admin?.name ?? "",
        adminUsername: admin?.username ?? "",
      };
    });
  }

  async listSensitiveWords() {
    return redis().smembers(Keys.adminSensitiveWords);
  }

  /**
   * 添加敏感词：关键字，或者 /正则/i。
   * 先校验（正则要能编译、不能有量词套量词、实际试跑不能超时），不合法的直接拒绝并说明原因。
   */
  async addSensitiveWord(word: string, adminId: string) {
    const { validateSensitiveWord } = await import("../common/sensitive-words");
    const check = await validateSensitiveWord(word);
    if (!check.ok) throw new BizException(ErrorCode.INVALID_AMOUNT, check.error);
    if ((await redis().scard(Keys.adminSensitiveWords)) >= MAX_SENSITIVE_WORDS) {
      throw new BizException(ErrorCode.INVALID_AMOUNT, `敏感词最多 ${MAX_SENSITIVE_WORDS} 条`);
    }
    await redis().sadd(Keys.adminSensitiveWords, check.word);
    invalidateCache("sensitive_words");
    await writeAdminAuditLog("sensitive_word_add", adminId, { word: check.word });
    return { ok: true };
  }

  async removeSensitiveWord(word: string, adminId: string) {
    await redis().srem(Keys.adminSensitiveWords, word);
    invalidateCache("sensitive_words");
    await writeAdminAuditLog("sensitive_word_remove", adminId, { word });
    return { ok: true };
  }

  /** 举报列表：补上举报人 / 被举报人昵称和房间标题（后台只显示 ID 看不出是谁） */
  async listReports(status?: string) {
    const rows = await this.moderation.listReports(status);
    const ids = [
      ...new Set(
        rows
          .flatMap((r) => [r.reporterId, r.targetUserId])
          .filter((x): x is string => typeof x === "string" && x.length > 0),
      ),
    ];
    const users = await getUsersByIds(ids);
    const roomIds = [...new Set(rows.map((r) => r.roomId).filter((x): x is string => !!x))];
    const rooms = roomIds.length
      ? await q<{ id: string; title: string }>(
          `SELECT id, title FROM rooms WHERE id IN (${roomIds.map(() => "?").join(",")})`,
          roomIds,
        )
      : [];
    const titleById = new Map(rooms.map((r) => [r.id, r.title]));
    return rows.map((r) => {
      const reporter = users.get(r.reporterId ?? "");
      const target = users.get(r.targetUserId ?? "");
      return {
        ...r,
        reporterName: reporter?.name ?? "",
        reporterUsername: reporter?.username ?? "",
        targetName: target?.name ?? "",
        targetUsername: target?.username ?? "",
        roomTitle: titleById.get(r.roomId ?? "") ?? "",
      };
    });
  }

  async processReport(reportId: string, action: "resolve" | "dismiss", adminId: string) {
    const result = await this.moderation.processReport(reportId, action, adminId);
    await writeAdminAuditLog(`report_${action}`, adminId, { reportId });
    return result;
  }

  async getFeatures() {
    return this.system.getFeatures();
  }

  async updateFeatures(features: Record<string, boolean | string>, adminId: string) {
    const before = await this.system.getFeatures();
    for (const [k, v] of Object.entries(features)) {
      await this.system.setFeature(k, v);
    }
    await writeAdminAuditLog("features_update", adminId, features);
    const after = await this.system.getFeatures();
    // 维护模式开/关：强制所有在线页面刷新，立即进入/退出维护页
    if (before.maintenanceEnabled !== after.maintenanceEnabled) {
      const { EVT, publishEvent } = await import("../common/event-bus");
      publishEvent(EVT.SYSTEM_RELOAD, { reason: "maintenance", ts: Date.now() });
    }
    return after;
  }

  /** 批量执行器：逐项执行、单项失败不阻断，返回成功数与失败明细 */
  private async runBatch(
    ids: string[],
    fn: (id: string) => Promise<unknown>,
  ): Promise<{ ok: true; succeeded: number; failed: { id: string; error: string }[] }> {
    if (!Array.isArray(ids) || ids.length === 0) {
      throw new BizException(ErrorCode.INVALID_AMOUNT, "未选择任何项");
    }
    if (ids.length > 200) {
      throw new BizException(ErrorCode.INVALID_AMOUNT, "单次批量最多 200 项");
    }
    const failed: { id: string; error: string }[] = [];
    let succeeded = 0;
    for (const id of ids) {
      try {
        await fn(id);
        succeeded++;
      } catch (e) {
        failed.push({ id, error: e instanceof Error ? e.message : "失败" });
      }
    }
    return { ok: true, succeeded, failed };
  }

  batchUserFlag(userIds: string[], field: "banned" | "muted", value: boolean, adminId: string) {
    return this.runBatch(userIds, (id) => this.setUserFlag(id, field, value, adminId));
  }

  batchRoom(roomIds: string[], action: "ban" | "unban" | "delete", adminId: string) {
    return this.runBatch(roomIds, (id) =>
      action === "delete"
        ? this.adminRoomDelete(id, adminId)
        : this.adminRoomBan(id, action === "ban", adminId),
    );
  }

  batchRecordingDelete(recordingIds: string[], adminId: string) {
    return this.runBatch(recordingIds, (id) => this.deleteRecording(id, adminId));
  }

  batchWithdrawal(ids: string[], action: "approve" | "reject", adminId: string) {
    return this.runBatch(ids, (id) => this.processWithdrawal(id, action, adminId));
  }

  /** 强制刷新全部在线页面（前端资源更新、紧急公告等场景） */
  async broadcastReload(adminId: string) {
    const { EVT, publishEvent } = await import("../common/event-bus");
    publishEvent(EVT.SYSTEM_RELOAD, { reason: "admin", ts: Date.now() });
    await writeAdminAuditLog("broadcast_reload", adminId, {});
    return { ok: true };
  }

  /** 支付网关可后台配置的字段（白名单）与其中的敏感项 */
  private static readonly PAYMENT_FIELDS: Record<string, string[]> = {
    // mock 无凭据可配，仅支持启停（是否注册仍由 PAYMENT_MOCK_ENABLED/NODE_ENV 决定）
    mock: ["enabled"],
    // 收款码没有网关凭据（图片在「收款与货币」卡片里传），这里只管启停
    manual: ["enabled"],
    epay: ["pid", "key", "gateway", "enabled"],
    // 本地支付接口：商户号/密钥/通道编码只在 .env（pay-local-api 进程也要读同一份配置），后台只能启停
    localpay: ["enabled"],
    alipay: ["appId", "privateKey", "alipayPublicKey", "gateway", "enabled"],
    wechat: ["appId", "mchId", "apiV3Key", "serialNo", "privateKey", "enabled"],
    stripe: ["secretKey", "webhookSecret", "currency", "enabled"],
  };
  private static readonly PAYMENT_SECRET_FIELDS = new Set([
    "key",
    "privateKey",
    "apiV3Key",
    "secretKey",
    "webhookSecret",
  ]);

  private static maskSecret(v: string): string {
    if (v.length <= 8) return "••••••••";
    return `${v.slice(0, 4)}••••${v.slice(-4)}`;
  }

  /** 各网关配置/启用状态总览（可同时启用多个） */
  async paymentGateways() {
    return this.payment.gatewayStatus();
  }

  async getPaymentConfig(provider: string) {
    const fields = AdminService.PAYMENT_FIELDS[provider];
    if (!fields) throw new BizException(ErrorCode.NOT_FOUND, "未知支付网关", 404);
    const stored = (await redis().hgetall(Keys.paymentConfig(provider))) ?? {};
    const config: Record<string, string> = {};
    for (const f of fields) {
      const v = stored[f] ?? "";
      config[f] = v && AdminService.PAYMENT_SECRET_FIELDS.has(f) ? AdminService.maskSecret(v) : v;
    }
    return { provider, config };
  }

  /** 敏感字段回显为掩码；提交时含「••」的值视为未修改，空字符串表示清除（回退环境变量） */
  async updatePaymentConfig(provider: string, partial: Record<string, string>, adminId: string) {
    const fields = AdminService.PAYMENT_FIELDS[provider];
    if (!fields) throw new BizException(ErrorCode.NOT_FOUND, "未知支付网关", 404);
    const key = Keys.paymentConfig(provider);
    const stored = (await redis().hgetall(key)) ?? {};
    const changed: string[] = [];
    for (const f of fields) {
      if (!(f in partial)) continue;
      const v = String(partial[f] ?? "").trim();
      if (v.includes("••")) continue; // 掩码原样提交 = 未修改
      if (v === (stored[f] ?? "")) continue; // 和原来一样：不写，也不算改动
      if (v === "") {
        await redis().hdel(key, f);
      } else {
        await redis().hset(key, f, v);
      }
      changed.push(f);
    }
    // 审计只记真正改了的字段名，不落密钥明文；什么都没改就不记
    if (changed.length > 0) await writeAdminAuditLog("payment_config_update", adminId, { provider, changed });
    return this.getPaymentConfig(provider);
  }

  async getConfig() {
    return this.system.getConfig();
  }

  async updateConfig(config: Record<string, string>, adminId: string) {
    await this.system.setConfig(config);
    await writeAdminAuditLog("config_update", adminId, config);
    return this.system.getConfig();
  }

  async setAnnouncement(input: { title: string; content: string }, adminId: string) {
    await this.system.setConfig({
      announcement_title: input.title ?? "",
      announcement: input.content ?? "",
    });
    await writeAdminAuditLog("announcement_update", adminId);
    return { ok: true };
  }

  async danmakuList(roomId: string, limit = 100) {
    const members = await redis().zrevrange(Keys.danmakuZset(roomId), 0, limit - 1);
    return members
      .map((m) => {
        try {
          return JSON.parse(m);
        } catch {
          return null;
        }
      })
      .filter(Boolean);
  }
}
