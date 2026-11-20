import { cached, invalidateCache } from "./cache";
import { q, q1 } from "./mysql";
import { DEFAULT_ADMIN_PERMISSIONS } from "./permissions";

/**
 * 账号级后台管理权限（与 RBAC 角色权限并行）：
 *   users.* / rooms.* / content.* / system.* / stats.read / audit.read / …
 * 存 MySQL user_admin_permissions 表（联合主键 user_id+perm）。
 * 优先级：users.is_super_admin=1 / role_id='super_admin'（超管恒全权）
 *        > 账号级权限（本表，直接勾选）
 *        > users.role_id → roles.permissions（角色，兼容旧数据）
 * 进程内缓存 10s；授权变更后调 invalidateAdminPerms(userId) 立即生效。
 */
export async function getUserAdminPerms(userId: string): Promise<string[]> {
  const rows = await q<{ perm: string }>(
    "SELECT perm FROM user_admin_permissions WHERE user_id = ?",
    [userId],
  );
  return rows.map((r) => r.perm);
}

/** 覆盖保存账号级后台权限（全删全插，事务语义由调用方保证足够简单，此处顺序执行） */
export async function setUserAdminPerms(
  userId: string,
  perms: string[],
  grantedBy: string,
): Promise<void> {
  await q("DELETE FROM user_admin_permissions WHERE user_id = ?", [userId]);
  const now = Date.now();
  for (const p of perms) {
    await q(
      "INSERT INTO user_admin_permissions (user_id, perm, granted_by, created_at) VALUES (?, ?, ?, ?)",
      [userId, p, grantedBy, now],
    );
  }
  invalidateAdminPerms(userId);
}

/** 清空账号级后台权限（回落角色） */
export async function clearUserAdminPerms(userId: string): Promise<void> {
  await q("DELETE FROM user_admin_permissions WHERE user_id = ?", [userId]);
  invalidateAdminPerms(userId);
}

/** 是否持有账号级后台权限（不含超管/角色，仅本表） */
export async function hasAdminPerm(userId: string, perm: string): Promise<boolean> {
  const rows = await q<{ perm: string }>(
    "SELECT perm FROM user_admin_permissions WHERE user_id = ? AND (perm = ? OR perm = ?)",
    [userId, perm, `${perm.split(".")[0]}.*`],
  );
  return rows.length > 0;
}

/** 授权变更后调用：不传 userId 清空全部账号级权限缓存 */
export function invalidateAdminPerms(userId?: string): void {
  invalidateCache(userId ? `admin:ctx:${userId}` : "admin:ctx:");
}
