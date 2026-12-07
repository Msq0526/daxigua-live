import { config } from "../config/config";
import { cached, invalidateCache } from "./cache";
import { q1 } from "./mysql";
import { DEFAULT_ADMIN_PERMISSIONS, matchPermission } from "./permissions";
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

/**
 * 只在直播间里生效的权限：「房管」。拿着它的账号在自己所在的直播间里可以禁言 / 踢出 / 拉黑观众，
 * 但不算管理员——进不了后台，也不会因为是「管理员」而拿到别的房间的推流信息。
 */
export const ROOM_MOD_PERMISSION = "moderation.room";
export const ROOM_ONLY_PERMISSIONS: ReadonlySet<string> = new Set([ROOM_MOD_PERMISSION]);

/**
 * 是否真有管理权限：超管，或至少持有一个后台权限键（只有「房管」不算）。
 * resolveAdmin 对普通用户/已注销用户同样返回对象（permissions 为空），不会返回 null——
 * 「是不是管理员」必须看字段；直接拿对象做真值判断（`!admin` / `Boolean(admin)`）对任何登录用户恒为真。
 */
export function hasAdminAccess(a: AdminContext | null | undefined): boolean {
  if (!a) return false;
  return a.isSuperAdmin || (a.permissions ?? []).some((p) => !ROOM_ONLY_PERMISSIONS.has(p));
}

/**
 * 这个人是不是有后台权限的管理员（超管恒是）。多个候选键里命中任何一个即可，
 * 用来给「一个接口按参数不同要不同权限」的路由做判定（比如 user-flag：封禁要 users.ban、禁言要 users.mute 或 users.ban）。
 */
export async function adminHasAnyPerm(userId: string, perms: string[]): Promise<boolean> {
  const a = await resolveAdmin(userId);
  return a.isSuperAdmin || perms.some((p) => matchPermission(p, a.permissions));
}

/** 按用户 ID 判定是否管理员；查询异常按非管理员处理（fail-closed） */
export async function isAdminUser(userId: string): Promise<boolean> {
  try {
    return hasAdminAccess(await resolveAdmin(userId));
  } catch {
    return false;
  }
}

/** 角色/授权变更后调用：不传 userId 清空全部管理员上下文缓存 */
export function invalidateAdminContext(userId?: string): void {
  invalidateCache(userId ? `admin:ctx:${userId}` : "admin:ctx:");
}
