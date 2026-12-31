import { cached, invalidateCache } from "./cache";
import { q, q1 } from "./mysql";
import { getUserRoleCapabilities } from "./role-store";

/**
 * 用户级权限（功能权益）：
 *   broadcast       可开播（建房 / 推流）
 *   external_source 可添加免费直播源
 * 来源两处：账号级授权 user_permissions（联合主键 user_id+perm）和角色带的权益
 * （主播角色给 broadcast、自定义角色可带 external_source）；两边合并生效。
 * is_super_admin=1 恒有全部权限。
 * 进程内缓存 10s（与 admin.ts 的 resolveAdmin 同款 cached 模式）；
 * 授权/角色变更后调 invalidateUserPerms(userId) 立即生效。
 */
export const USER_PERMS = ["broadcast", "external_source"] as const;
export type UserPerm = (typeof USER_PERMS)[number];

export interface UserPermContext {
  isSuperAdmin: boolean;
  perms: string[];
}

async function loadUserPermContext(userId: string): Promise<UserPermContext> {
  const user = await q1<{ is_super_admin: number; role_id?: string | null }>(
    "SELECT is_super_admin, role_id FROM users WHERE id = ? LIMIT 1",
    [userId],
  );
  if (!user) return { isSuperAdmin: false, perms: [] };
  if (Number(user.is_super_admin) === 1 || user.role_id === "super_admin") {
    return { isSuperAdmin: true, perms: [...USER_PERMS] };
  }
  const [rows, roleCaps] = await Promise.all([
    q<{ perm: string }>("SELECT perm FROM user_permissions WHERE user_id = ?", [userId]),
    getUserRoleCapabilities(userId),
  ]);
  // 账号级授权 + 角色带的权益（主播角色直接给 broadcast、自定义角色可带 external_source）
  const perms = new Set(rows.map((r) => r.perm));
  if (roleCaps.broadcast) perms.add("broadcast");
  if (roleCaps.externalSource) perms.add("external_source");
  return { isSuperAdmin: false, perms: [...perms] };
}

export async function getUserPermContext(userId: string): Promise<UserPermContext> {
  return cached(`user:perms:${userId}`, 10_000, () => loadUserPermContext(userId));
}

/** 用户持有的权限键列表（超管返回全部键；/auth/me 合并进 permissions 用） */
export async function getUserPermKeys(userId: string): Promise<string[]> {
  const ctx = await getUserPermContext(userId);
  return ctx.isSuperAdmin ? [...USER_PERMS] : ctx.perms;
}

/** 是否拥有某项用户级权限（超管恒 true） */
export async function hasPerm(userId: string, perm: string): Promise<boolean> {
  const ctx = await getUserPermContext(userId);
  if (ctx.isSuperAdmin) return true;
  return ctx.perms.includes(perm);
}

/** 授权变更后调用：不传 userId 清空全部用户权限缓存 */
export function invalidateUserPerms(userId?: string): void {
  invalidateCache(userId ? `user:perms:${userId}` : "user:perms:");
}
