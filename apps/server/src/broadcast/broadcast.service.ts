import { Injectable } from "@nestjs/common";
import { ErrorCode } from "@starlive/shared";
import { invalidateUserPerms, USER_PERMS, type UserPerm } from "../common/user-perms";
import { BizException } from "../common/errors";
import { exec, q, q1, tx } from "../common/mysql";
import { genId } from "../common/audit";
import { getStoredRolesForUsers } from "../common/role-store";
import { getUserById } from "../common/user-store";

export interface BroadcasterApplication {
  id: string;
  userId: string;
  username?: string;
  name?: string;
  status: "pending" | "approved" | "rejected";
  note: string;
  rejectReason: string;
  reviewedBy: string;
  createdAt: number;
  reviewedAt: number;
}

interface AppRow {
  id: string;
  user_id: string;
  status: BroadcasterApplication["status"];
  note: string | null;
  reject_reason: string | null;
  reviewed_by: string | null;
  created_at: string | number;
  reviewed_at: string | number | null;
  username?: string | null;
  name?: string | null;
}

function rowToApp(r: AppRow): BroadcasterApplication {
  return {
    id: r.id,
    userId: r.user_id,
    username: r.username ?? undefined,
    name: r.name ?? r.username ?? undefined,
    status: r.status,
    note: r.note ?? "",
    rejectReason: r.reject_reason ?? "",
    reviewedBy: r.reviewed_by ?? "",
    createdAt: Number(r.created_at ?? 0),
    reviewedAt: r.reviewed_at != null ? Number(r.reviewed_at) : 0,
  };
}

const SELECT_APP = `SELECT a.id, a.user_id, a.status, a.note, a.reject_reason, a.reviewed_by,
                           a.created_at, a.reviewed_at, u.username, u.name
                      FROM broadcaster_applications a
                      LEFT JOIN users u ON u.id = a.user_id`;

@Injectable()
export class BroadcastService {
  /** 提交开播申请：一人同时只允许一条 pending（重复申请 409） */
  async apply(
    userId: string,
    input: { note?: string },
  ): Promise<{ ok: true; id: string; status: string }> {
    const user = await getUserById(userId);
    if (!user) throw new BizException(ErrorCode.UNAUTHORIZED, "未登录", 401);
    const existing = await q1<{ id: string; status: BroadcasterApplication["status"] }>(
      "SELECT id, status FROM broadcaster_applications WHERE user_id = ? AND status = 'pending' LIMIT 1",
      [userId],
    );
    if (existing) {
      throw new BizException(ErrorCode.CONFLICT, "你已有一条待审核的开播申请", 409);
    }
    const note = (input.note ?? "").trim().slice(0, 255);
    const id = genId("ba_");
    await exec(
      `INSERT INTO broadcaster_applications (id, user_id, status, note, created_at)
       VALUES (?, ?, 'pending', ?, ?)`,
      [id, userId, note || null, Date.now()],
    );
    return { ok: true, id, status: "pending" };
  }

  /** 查自己的申请（含最近一条历史，便于看到拒绝原因） */
  async myApplication(userId: string): Promise<BroadcasterApplication | null> {
    const rows = await q<AppRow>(
      `${SELECT_APP} WHERE a.user_id = ? ORDER BY a.created_at DESC, a.id DESC LIMIT 1`,
      [userId],
    );
    return rows.length > 0 ? rowToApp(rows[0]) : null;
  }

  /** 待审列表（admin） */
  async listPending(): Promise<BroadcasterApplication[]> {
    const rows = await q<AppRow>(
      `${SELECT_APP} WHERE a.status = 'pending' ORDER BY a.created_at ASC LIMIT 200`,
    );
    return rows.map(rowToApp);
  }

  /** 全部申请列表（admin，后台页展示历史） */
  async listAll(limit = 100): Promise<BroadcasterApplication[]> {
    const rows = await q<AppRow>(
      `${SELECT_APP} ORDER BY a.created_at DESC LIMIT ?`,
      [Math.min(Math.max(limit, 1), 200)],
    );
    return rows.map(rowToApp);
  }

  /** 审批（admin）：approve 事务内写 user_permissions 并失效缓存 */
  async review(
    id: string,
    input: { approve: boolean; reason?: string },
    adminId: string,
  ): Promise<{ ok: true }> {
    const app = await q1<AppRow>(
      "SELECT id, user_id, status FROM broadcaster_applications WHERE id = ? LIMIT 1",
      [id],
    );
    if (!app) throw new BizException(ErrorCode.NOT_FOUND, "申请不存在", 404);
    if (app.status !== "pending") {
      throw new BizException(ErrorCode.CONFLICT, "该申请已处理", 409);
    }
    const now = Date.now();
    if (input.approve) {
      await tx(async (conn) => {
        await conn.execute(
          "UPDATE broadcaster_applications SET status = 'approved', reviewed_by = ?, reviewed_at = ? WHERE id = ?",
          [adminId, now, id],
        );
        await conn.execute(
          `INSERT INTO user_permissions (user_id, perm, granted_by, created_at)
           VALUES (?, 'broadcast', ?, ?)
           ON DUPLICATE KEY UPDATE granted_by = VALUES(granted_by)`,
          [app.user_id, adminId, now],
        );
      });
      invalidateUserPerms(app.user_id);
    } else {
      const reason = (input.reason ?? "").trim().slice(0, 255);
      await exec(
        "UPDATE broadcaster_applications SET status = 'rejected', reject_reason = ?, reviewed_by = ?, reviewed_at = ? WHERE id = ?",
        [reason || null, adminId, now, id],
      );
    }
    return { ok: true };
  }

  /** 开播 / 直播源权限小表：全部用户 + 两个权限键的持有情况（含角色带来的权益） */
  async listUserPerms(): Promise<
    {
      userId: string;
      username: string;
      name: string;
      isSuperAdmin: boolean;
      perms: string[];
      /** 由角色带的权限（页面上勾选框置灰，改角色才能收回） */
      rolePerms: string[];
    }[]
  > {
    const users = await q<{ id: string; username: string; name: string | null; is_super_admin: number }>(
      "SELECT id, username, name, is_super_admin FROM users ORDER BY created_at DESC LIMIT 500",
    );
    const ids = users.map((u) => u.id);
    const [permRows, rolesMap] = await Promise.all([
      q<{ user_id: string; perm: string }>("SELECT user_id, perm FROM user_permissions"),
      getStoredRolesForUsers(ids),
    ]);
    const map = new Map<string, string[]>();
    for (const r of permRows) {
      const arr = map.get(r.user_id) ?? [];
      arr.push(r.perm);
      map.set(r.user_id, arr);
    }
    return users.map((u) => {
      const rolePerms: string[] = [];
      const roles = rolesMap.get(u.id) ?? [];
      if (roles.some((r) => r.grantsBroadcast)) rolePerms.push("broadcast");
      if (roles.some((r) => r.grantsExternalSource)) rolePerms.push("external_source");
      return {
        userId: u.id,
        username: u.username,
        name: u.name ?? u.username,
        isSuperAdmin: Number(u.is_super_admin) === 1,
        perms: [...new Set([...(map.get(u.id) ?? []), ...rolePerms])],
        rolePerms,
      };
    });
  }

  /** 管理员直接勾选/取消授权（实时生效） */
  async grant(userId: string, perm: string, grant: boolean, adminId: string): Promise<{ ok: true }> {
    if (!USER_PERMS.includes(perm as UserPerm)) {
      throw new BizException(ErrorCode.INVALID_AMOUNT as never, `未知权限 ${perm}`, 400);
    }
    const user = await getUserById(userId);
    if (!user) throw new BizException(ErrorCode.NOT_FOUND, "用户不存在", 404);
    if (grant) {
      await exec(
        `INSERT INTO user_permissions (user_id, perm, granted_by, created_at)
         VALUES (?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE granted_by = VALUES(granted_by)`,
        [userId, perm, adminId, Date.now()],
      );
    } else {
      await exec("DELETE FROM user_permissions WHERE user_id = ? AND perm = ?", [userId, perm]);
    }
    invalidateUserPerms(userId);
    return { ok: true };
  }
}
