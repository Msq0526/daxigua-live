import { genId } from "./audit";
import { exec, q, q1, tx } from "./mysql";

/**
 * 角色存储（MySQL）：身份 + 后台权限 + 权益
 *
 * - roles.permissions：后台权限点数组（后台统一使用的权限 key）
 * - roles.grants_*：特殊权益：会员（与充值 VIP 同口径）、开播、免费直播源
 * - user_roles：一个账号可以挂多个角色
 * - 普通用户是默认身份（不存行）；会员身份会随 VIP 生效/过期自动出现、消失
 *
 * 这里的函数不依赖 Nest，鉴权（admin.ts）、用户权限（user-perms.ts）、
 * 会员（vip.service.ts）和后台接口都直接调用，避免各写一套口径。
 */

export const SYSTEM_ROLE_IDS = new Set(["super_admin", "admin", "member", "broadcaster", "user"]);
export const BASE_ROLE_ID = "user";
export const MEMBER_ROLE_ID = "member";
export const BROADCASTER_ROLE_ID = "broadcaster";
export const ADMIN_ROLE_ID = "admin";
export const SUPER_ADMIN_ROLE_ID = "super_admin";

export interface RoleRow {
  id: string;
  name: string;
  description: string;
  permissions: string[];
  grantsVip: boolean;
  grantsBroadcast: boolean;
  grantsExternalSource: boolean;
  isSystem: boolean;
  sortOrder: number;
  createdAt: number;
}

export interface RoleWithCount extends RoleRow {
  userCount: number;
}

export interface EffectiveRole {
  id: string;
  name: string;
  description: string;
  /** true = 不是手动分配的角色（普通用户默认身份 / VIP 自动会员 / 超管标记兜底） */
  auto: boolean;
}

/** 角色表字段（统一列顺序） */
const ROLE_COLS =
  "id, name, description, permissions, grants_vip, grants_broadcast, grants_external_source, is_system, sort_order, created_at";

interface RoleDbRow {
  id: string;
  name: string;
  description: string | null;
  permissions: unknown;
  grants_vip: number | string;
  grants_broadcast: number | string;
  grants_external_source: number | string;
  is_system: number | string;
  sort_order: number | string;
  created_at: number | string;
}

function parsePermissions(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.filter((x): x is string => typeof x === "string");
  if (typeof raw === "string" && raw.trim()) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed)) return parsed.filter((x): x is string => typeof x === "string");
    } catch {
      /* 非法 JSON 当空数组，不让一条脏数据把后台打挂 */
    }
  }
  return [];
}

function toRole(r: RoleDbRow): RoleRow {
  return {
    id: r.id,
    name: r.name,
    description: r.description ?? "",
    permissions: parsePermissions(r.permissions),
    grantsVip: Number(r.grants_vip) === 1,
    grantsBroadcast: Number(r.grants_broadcast) === 1,
    grantsExternalSource: Number(r.grants_external_source) === 1,
    isSystem: Number(r.is_system) === 1,
    sortOrder: Number(r.sort_order) || 0,
    createdAt: Number(r.created_at) || 0,
  };
}

export async function listRoles(): Promise<RoleRow[]> {
  const rows = await q<RoleDbRow>(`SELECT ${ROLE_COLS} FROM roles ORDER BY sort_order, created_at, id`);
  return rows.map(toRole);
}

export async function listRolesWithCounts(): Promise<RoleWithCount[]> {
  const [roles, counts] = await Promise.all([
    listRoles(),
    q<{ role_id: string; n: string | number }>(
      "SELECT role_id, COUNT(*) AS n FROM user_roles GROUP BY role_id",
    ),
  ]);
  const byRole = new Map(counts.map((c) => [c.role_id, Number(c.n) || 0]));
  return roles.map((r) => ({ ...r, userCount: byRole.get(r.id) ?? 0 }));
}

export async function getRole(id: string): Promise<RoleRow | null> {
  if (!id) return null;
  const row = await q1<RoleDbRow>(`SELECT ${ROLE_COLS} FROM roles WHERE id = ? LIMIT 1`, [id]);
  return row ? toRole(row) : null;
}

export async function roleNameExists(name: string, exceptId?: string): Promise<boolean> {
  const row = await q1<{ n: string | number }>(
    "SELECT COUNT(*) AS n FROM roles WHERE name = ? AND id <> ?",
    [name, exceptId ?? ""],
  );
  return Number(row?.n ?? 0) > 0;
}

export async function createRoleRow(input: {
  name: string;
  description: string;
  permissions: string[];
  grantsVip: boolean;
  grantsBroadcast: boolean;
  grantsExternalSource: boolean;
}): Promise<RoleRow> {
  const id = genId("role_");
  const now = Date.now();
  await exec(
    `INSERT INTO roles (id, name, permissions, created_at, description, grants_vip, grants_broadcast, grants_external_source, is_system, sort_order)
     VALUES (?, ?, CAST(? AS JSON), ?, ?, ?, ?, ?, 0, 100)`,
    [
      id,
      input.name,
      JSON.stringify(input.permissions),
      now,
      input.description,
      input.grantsVip ? 1 : 0,
      input.grantsBroadcast ? 1 : 0,
      input.grantsExternalSource ? 1 : 0,
    ],
  );
  return {
    id,
    name: input.name,
    description: input.description,
    permissions: input.permissions,
    grantsVip: input.grantsVip,
    grantsBroadcast: input.grantsBroadcast,
    grantsExternalSource: input.grantsExternalSource,
    isSystem: false,
    sortOrder: 100,
    createdAt: now,
  };
}

export async function updateRoleRow(
  id: string,
  patch: {
    name?: string;
    description?: string;
    permissions?: string[];
    grantsVip?: boolean;
    grantsBroadcast?: boolean;
    grantsExternalSource?: boolean;
  },
): Promise<RoleRow | null> {
  const existing = await getRole(id);
  if (!existing) return null;
  const sets: string[] = [];
  const params: unknown[] = [];
  if (patch.name !== undefined) {
    sets.push("name = ?");
    params.push(patch.name);
  }
  if (patch.description !== undefined) {
    sets.push("description = ?");
    params.push(patch.description);
  }
  if (patch.permissions !== undefined) {
    sets.push("permissions = CAST(? AS JSON)");
    params.push(JSON.stringify(patch.permissions));
  }
  if (patch.grantsVip !== undefined) {
    sets.push("grants_vip = ?");
    params.push(patch.grantsVip ? 1 : 0);
  }
  if (patch.grantsBroadcast !== undefined) {
    sets.push("grants_broadcast = ?");
    params.push(patch.grantsBroadcast ? 1 : 0);
  }
  if (patch.grantsExternalSource !== undefined) {
    sets.push("grants_external_source = ?");
    params.push(patch.grantsExternalSource ? 1 : 0);
  }
  if (sets.length > 0) {
    await exec(`UPDATE roles SET ${sets.join(", ")} WHERE id = ?`, [...params, id]);
  }
  return (await getRole(id)) ?? existing;
}

export async function deleteRoleRow(id: string): Promise<boolean> {
  const r = await exec("DELETE FROM roles WHERE id = ?", [id]);
  return Number(r.affectedRows) > 0;
}

export async function countRoleUsers(roleId: string): Promise<number> {
  const row = await q1<{ n: string | number }>(
    "SELECT COUNT(*) AS n FROM user_roles WHERE role_id = ?",
    [roleId],
  );
  return Number(row?.n ?? 0);
}

/** 每个账号手动分配的角色 id 列表（不含 VIP 自动会员 / 普通用户默认身份） */
export async function listUserRoleIdsMap(): Promise<Record<string, string[]>> {
  const rows = await q<{ user_id: string; role_id: string }>(
    "SELECT user_id, role_id FROM user_roles ORDER BY user_id, role_id",
  );
  const out: Record<string, string[]> = {};
  for (const r of rows) {
    (out[r.user_id] ??= []).push(r.role_id);
  }
  return out;
}

export async function listUserRoleIds(userId: string): Promise<string[]> {
  const rows = await q<{ role_id: string }>(
    "SELECT role_id FROM user_roles WHERE user_id = ? ORDER BY role_id",
    [userId],
  );
  return rows.map((r) => r.role_id);
}

/** 批量取账号手动角色（含角色详情），用于后台列表/校验 */
export async function getStoredRolesForUsers(userIds: string[]): Promise<Map<string, RoleRow[]>> {
  const out = new Map<string, RoleRow[]>();
  if (userIds.length === 0) return out;
  const placeholders = userIds.map(() => "?").join(",");
  const rows = await q<RoleDbRow & { user_id: string }>(
    `SELECT ur.user_id, ${ROLE_COLS.split(", ")
      .map((c) => `r.${c}`)
      .join(", ")}
       FROM user_roles ur
       JOIN roles r ON r.id = ur.role_id
      WHERE ur.user_id IN (${placeholders})
      ORDER BY r.sort_order, r.created_at, r.id`,
    userIds,
  );
  for (const r of rows) {
    const { user_id, ...role } = r;
    const list = out.get(user_id) ?? [];
    list.push(toRole(role as RoleDbRow));
    out.set(user_id, list);
  }
  return out;
}

/** 某账号角色授予的权益（手工角色；VIP 过期自动会员不在这里） */
export async function getUserRoleCapabilities(
  userId: string,
): Promise<{ vip: boolean; broadcast: boolean; externalSource: boolean }> {
  const row = await q1<{
    vip: string | number | null;
    broadcast: string | number | null;
    external_source: string | number | null;
  }>(
    `SELECT MAX(r.grants_vip) AS vip,
            MAX(r.grants_broadcast) AS broadcast,
            MAX(r.grants_external_source) AS external_source
       FROM user_roles ur
       JOIN roles r ON r.id = ur.role_id
      WHERE ur.user_id = ?`,
    [userId],
  );
  return {
    vip: Number(row?.vip ?? 0) === 1,
    broadcast: Number(row?.broadcast ?? 0) === 1,
    externalSource: Number(row?.external_source ?? 0) === 1,
  };
}

export async function userHasVipRole(userId: string): Promise<boolean> {
  return (await getUserRoleCapabilities(userId)).vip;
}

/**
 * 角色权限并集（账号后台权限的唯一来源，见 admin.ts）。
 * 返回 null 表示这个账号没有挂任何角色（调用方可以回退旧的 users.role_id 单角色字段）。
 */
export async function getRolePermissionsForUser(userId: string): Promise<string[] | null> {
  const rows = await q<{ permissions: unknown }>(
    `SELECT r.permissions
       FROM user_roles ur
       JOIN roles r ON r.id = ur.role_id
      WHERE ur.user_id = ?`,
    [userId],
  );
  if (rows.length === 0) return null;
  const set = new Set<string>();
  for (const r of rows) for (const p of parsePermissions(r.permissions)) set.add(p);
  return [...set];
}

/**
 * 账号的有效角色（展示用）：
 *   - 手动分配的角色；
 *   - 会员：VIP 生效（充值或会员角色）时自动出现「会员」身份；
 *   - 超级管理员：旧标记兜底；
 *   - 都没有时显示「普通用户」。
 */
export async function listEffectiveRolesForUsers(
  userIds: string[],
): Promise<Map<string, EffectiveRole[]>> {
  const out = new Map<string, EffectiveRole[]>();
  if (userIds.length === 0) return out;
  const placeholders = userIds.map(() => "?").join(",");
  const [allRoles, stored, superRows, vipRows] = await Promise.all([
    listRoles(),
    getStoredRolesForUsers(userIds),
    q<{ id: string }>(
      `SELECT id FROM users WHERE id IN (${placeholders}) AND (is_super_admin = 1 OR role_id = 'super_admin')`,
      userIds,
    ),
    q<{ user_id: string }>(
      `SELECT DISTINCT user_id FROM memberships WHERE user_id IN (${placeholders}) AND expires_at > ?`,
      [...userIds, Date.now()],
    ),
  ]);
  const roleById = new Map(allRoles.map((r) => [r.id, r]));
  const baseRole = roleById.get(BASE_ROLE_ID);
  const memberRole = roleById.get(MEMBER_ROLE_ID);
  const superRole = roleById.get(SUPER_ADMIN_ROLE_ID);
  const superIds = new Set(superRows.map((r) => r.id));
  const vipIds = new Set(vipRows.map((r) => r.user_id));
  for (const userId of userIds) {
    const list: EffectiveRole[] = [];
    const seen = new Set<string>();
    const add = (role: RoleRow | undefined, auto: boolean) => {
      if (!role || seen.has(role.id)) return;
      seen.add(role.id);
      list.push({ id: role.id, name: role.name, description: role.description, auto });
    };
    const manual = stored.get(userId) ?? [];
    for (const r of manual) add(r, false);
    const vipActive = vipIds.has(userId) || manual.some((r) => r.grantsVip);
    if (vipActive) add(memberRole, true);
    if (superIds.has(userId)) add(superRole, true);
    if (list.length === 0) add(baseRole, true);
    // 按 roles.sort_order 排：超管在前、普通用户在后
    list.sort((a, b) => {
      const sa = roleById.get(a.id)?.sortOrder ?? 0;
      const sb = roleById.get(b.id)?.sortOrder ?? 0;
      return sa - sb;
    });
    out.set(userId, list);
  }
  return out;
}

/**
 * 覆盖保存账号的手动角色。同步超管标记 / 旧 role_id 字段（旧代码还看这两个字段）。
 * 校验「至少保留一个启用超管」由调用方（AdminService）负责，因为要读 users 表并回滚。
 */
export async function setUserRoles(
  userId: string,
  roleIds: string[],
  grantedBy: string,
): Promise<void> {
  const unique = [...new Set(roleIds.filter(Boolean))];
  const now = Date.now();
  const isSuper = unique.includes(SUPER_ADMIN_ROLE_ID);
  await tx(async (conn) => {
    await conn.execute("DELETE FROM user_roles WHERE user_id = ?", [userId]);
    for (const roleId of unique) {
      await conn.execute(
        "INSERT INTO user_roles (user_id, role_id, granted_by, created_at) VALUES (?, ?, ?, ?)",
        [userId, roleId, grantedBy, now],
      );
    }
    await conn.execute(
      "UPDATE users SET is_super_admin = ?, role_id = ?, updated_at = ? WHERE id = ?",
      [isSuper ? 1 : 0, isSuper ? SUPER_ADMIN_ROLE_ID : null, now, userId],
    );
  });
}

export async function countActiveSuperAdmins(exceptUserId?: string): Promise<number> {
  const row = await q1<{ n: string | number }>(
    `SELECT COUNT(*) AS n FROM users u
      WHERE u.disabled = 0
        AND (u.is_super_admin = 1 OR u.role_id = 'super_admin'
             OR EXISTS (SELECT 1 FROM user_roles ur WHERE ur.user_id = u.id AND ur.role_id = 'super_admin'))
        AND u.id <> ?`,
    [exceptUserId ?? ""],
  );
  return Number(row?.n ?? 0);
}
