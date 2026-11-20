import { config } from "../config/config";
import { cached, invalidateCache } from "./cache";
import { q1 } from "./mysql";
import { DEFAULT_ADMIN_PERMISSIONS } from "./permissions";
import { getUserAdminPerms } from "./user-admin-perms";

export interface AdminContext {
  isSuperAdmin: boolean;
  permissions: string[];
}

/**
 * 解析管理员上下文（P1：改读 MySQL，Redis 重启不再丢权限）
 * 优先级：环境变量 ADMIN_USER_IDS > users.is_super_admin / role_id='super_admin'
 *        > 账号级权限（user_admin_permissions，直接勾选）
 *        > users.role_id → roles.permissions（角色，兼容旧数据）
 * 进程内缓存 10s；角色变更调用 invalidateAdminContext() 立即失效。
 */
export async function resolveAdmin(userId: string): Promise<AdminContext> {
  if (config.adminUserIds.includes(userId)) {
    return { isSuperAdmin: true, permissions: DEFAULT_ADMIN_PERMISSIONS };
  }
  return cached(`admin:ctx:${userId}`, 10_000, async () => {
    const user = await q1<{ role_id: string | null; is_super_admin: number; disabled: number }>(
      "SELECT role_id, is_super_admin, disabled FROM users WHERE id = ? LIMIT 1",
      [userId],
    );
    if (!user) return { isSuperAdmin: false, permissions: [] };
    // 被禁用/封禁的账号：立即收回全部管理权限（已登录会话下次请求即失效）
    if (Number(user.disabled) === 1) {
      return { isSuperAdmin: false, permissions: [] };
    }
    if (Number(user.is_super_admin) === 1 || user.role_id === "super_admin") {
      return { isSuperAdmin: true, permissions: DEFAULT_ADMIN_PERMISSIONS };
    }

    // 账号级权限优先（直接勾选），非空即生效
    const userPerms = await getUserAdminPerms(userId);
    if (userPerms.length > 0) {
      return { isSuperAdmin: false, permissions: userPerms };
    }

    if (!user.role_id) return { isSuperAdmin: false, permissions: [] };

    const role = await q1<{ permissions: unknown }>(
      "SELECT permissions FROM roles WHERE id = ? LIMIT 1",
      [user.role_id],
    );
    let permissions: string[] = [];
    if (role?.permissions) {
      try {
        const parsed =
          typeof role.permissions === "string" ? JSON.parse(role.permissions) : role.permissions;
        if (Array.isArray(parsed)) permissions = parsed as string[];
      } catch {
        permissions = [];
      }
    }
    return { isSuperAdmin: false, permissions };
  });
}

/** 角色/授权变更后调用：不传 userId 清空全部管理员上下文缓存 */
export function invalidateAdminContext(userId?: string): void {
  invalidateCache(userId ? `admin:ctx:${userId}` : "admin:ctx:");
}
