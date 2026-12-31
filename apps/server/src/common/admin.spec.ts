import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * resolveAdmin 已从 Redis 迁移到 MySQL（users.role_id / is_super_admin + roles.permissions）。
 * 缓存仍是 10s 进程内缓存（common/cache），所以「命中缓存」用 SQL 调用次数断言。
 */
const db = vi.hoisted(() => ({
  q1: vi.fn(async (_sql: string, _params: unknown[] = []) => null as unknown),
  q: vi.fn(async (_sql: string, _params: unknown[] = []) => [] as unknown[]),
  exec: vi.fn(async (_sql: string, _params: unknown[] = []) => ({ affectedRows: 1 })),
}));

vi.mock("./mysql", () => ({ q: db.q, q1: db.q1, exec: db.exec }));
vi.mock("../config/config", () => ({
  config: { adminUserIds: ["u_env_admin"] },
}));

import { adminHasAnyPerm, hasAdminAccess, isAdminUser, invalidateAdminContext, resolveAdmin } from "./admin";
import { invalidateCache } from "./cache";
import { DEFAULT_ADMIN_PERMISSIONS } from "./permissions";

/** 按 SQL 文本模拟 users / roles 两条查询 */
function mockRoleLookup(roleId: string | null, isSuperAdmin = 0, permissions: unknown = null) {
  db.q1.mockImplementation(async (sql: string) => {
    const s = String(sql);
    if (s.includes("FROM users")) return { role_id: roleId, is_super_admin: isSuperAdmin };
    if (s.includes("FROM roles")) return { permissions };
    return null;
  });
}

describe("resolveAdmin（MySQL 角色解析 + 10s 进程内缓存）", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    db.q1.mockResolvedValue(null);
    invalidateCache(); // 清全局缓存，测试相互隔离
  });

  it("环境变量超管直通，不查 MySQL", async () => {
    const ctx = await resolveAdmin("u_env_admin");
    expect(ctx.isSuperAdmin).toBe(true);
    expect(ctx.permissions).toEqual(DEFAULT_ADMIN_PERMISSIONS);
    expect(db.q1).not.toHaveBeenCalled();
  });

  it("按 users.role_id 查 roles.permissions；10s 内重复调用命中缓存", async () => {
    mockRoleLookup("mod", 0, JSON.stringify(["rooms.*"]));

    const first = await resolveAdmin("u_1");
    expect(first).toEqual({ isSuperAdmin: false, permissions: ["rooms.*"] });
    // users + roles 各一条
    expect(db.q1).toHaveBeenCalledTimes(2);

    const second = await resolveAdmin("u_1");
    expect(second).toEqual(first);
    // 缓存命中：不再打 MySQL
    expect(db.q1).toHaveBeenCalledTimes(2);
  });

  it("invalidateAdminContext(userId) 后重新读取到最新角色", async () => {
    mockRoleLookup("mod", 0, JSON.stringify(["rooms.*"]));
    expect((await resolveAdmin("u_1")).permissions).toEqual(["rooms.*"]);
    expect(db.q1).toHaveBeenCalledTimes(2);

    // 变更角色（模拟 setUserRole）并失效缓存
    mockRoleLookup("super_admin", 0);
    invalidateAdminContext("u_1");

    const ctx = await resolveAdmin("u_1");
    expect(ctx.isSuperAdmin).toBe(true);
    expect(ctx.permissions).toEqual(DEFAULT_ADMIN_PERMISSIONS);
    // super_admin 命中短路分支：只查 users，不再查 roles
    expect(db.q1).toHaveBeenCalledTimes(3);
    expect(String(db.q1.mock.calls[2][0])).toContain("FROM users");
  });

  it("is_super_admin=1 直接判定超管", async () => {
    mockRoleLookup("mod", 1);
    const ctx = await resolveAdmin("u_super");
    expect(ctx.isSuperAdmin).toBe(true);
    expect(ctx.permissions).toEqual(DEFAULT_ADMIN_PERMISSIONS);
    expect(db.q1).toHaveBeenCalledTimes(1);
  });

  it("无角色用户返回空权限（不查 roles）", async () => {
    mockRoleLookup(null, 0);
    const ctx = await resolveAdmin("u_nobody");
    expect(ctx).toEqual({ isSuperAdmin: false, permissions: [] });
    expect(db.q1).toHaveBeenCalledTimes(1);
  });

  it("多角色：角色权限并集生效，不再读账号级权限表", async () => {
    mockRoleLookup(null, 0);
    db.q.mockImplementation(async (sql: string) => {
      const s = String(sql);
      if (s.includes("FROM user_roles")) {
        return [{ permissions: JSON.stringify(["rooms.*"]) }, { permissions: JSON.stringify(["users.read"]) }];
      }
      // 旧的账号级权限表就算有数据也不再参与解析
      if (s.includes("FROM user_admin_permissions")) return [{ perm: "users.ban" }];
      return [];
    });
    expect(await resolveAdmin("u_multi")).toEqual({
      isSuperAdmin: false,
      permissions: ["rooms.*", "users.read"],
    });
  });
});

/**
 * 管理员判定必须看字段。resolveAdmin 对普通用户/已注销用户同样返回对象（permissions 为空），
 * 从不返回 null——曾有调用方写 `if (!admin)` / `Boolean(admin)`，结果任何登录用户都被当成管理员。
 */
describe("isAdminUser / hasAdminAccess", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    db.q1.mockResolvedValue(null);
    db.q.mockResolvedValue([]);
    invalidateCache();
  });

  it("普通用户：resolveAdmin 的返回是真值对象，isAdminUser 判否", async () => {
    mockRoleLookup(null, 0);
    expect(await resolveAdmin("u_nobody")).toBeTruthy();
    expect(await isAdminUser("u_nobody")).toBe(false);
  });

  it("已注销用户（查无此人）→ 非管理员", async () => {
    expect(await isAdminUser("u_ghost")).toBe(false);
  });

  it("角色带权限 → 管理员；角色权限为空 → 非管理员", async () => {
    mockRoleLookup("ops", 0, JSON.stringify(["rooms.*"]));
    expect(await isAdminUser("u_role_ops")).toBe(true);

    mockRoleLookup("empty", 0, JSON.stringify([]));
    expect(await isAdminUser("u_role_empty")).toBe(false);
  });

  it("超管 → 管理员；被禁用的超管 → 立即失去管理权限", async () => {
    mockRoleLookup("mod", 1);
    expect(await isAdminUser("u_super")).toBe(true);

    db.q1.mockImplementation(async (sql: string) =>
      String(sql).includes("FROM users") ? { role_id: "mod", is_super_admin: 1, disabled: 1 } : null,
    );
    expect(await isAdminUser("u_super_disabled")).toBe(false);
  });

  it("数据库异常 → 按非管理员处理（fail-closed），不向上抛错", async () => {
    db.q1.mockRejectedValue(new Error("db down"));
    await expect(isAdminUser("u_rando")).resolves.toBe(false);
  });

  it("hasAdminAccess：null / 空权限 / 缺 permissions 字段的非超管一律判否", () => {
    expect(hasAdminAccess(null)).toBe(false);
    expect(hasAdminAccess(undefined)).toBe(false);
    expect(hasAdminAccess({ isSuperAdmin: false, permissions: [] })).toBe(false);
    expect(hasAdminAccess({ isSuperAdmin: false } as never)).toBe(false);
    expect(hasAdminAccess({ isSuperAdmin: false, permissions: ["rooms.*"] })).toBe(true);
    expect(hasAdminAccess({ isSuperAdmin: true } as never)).toBe(true);
  });
});

describe("「房管」权限点（moderation.room）：只在直播间里有效，不算管理员", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    db.q1.mockResolvedValue(null);
    invalidateCache();
  });

  it("hasAdminAccess：只有房管权限点 → 不是管理员；房管再加任意后台权限 → 是", () => {
    expect(hasAdminAccess({ isSuperAdmin: false, permissions: ["moderation.room"] })).toBe(false);
    expect(hasAdminAccess({ isSuperAdmin: false, permissions: ["moderation.room", "users.mute"] })).toBe(true);
    expect(hasAdminAccess({ isSuperAdmin: true, permissions: ["moderation.room"] })).toBe(true);
    expect(hasAdminAccess({ isSuperAdmin: false, permissions: [] })).toBe(false);
    expect(hasAdminAccess(null)).toBe(false);
  });

  it("isAdminUser：只有房管权限点的账号不是管理员（后台守卫据此拒绝）", async () => {
    mockRoleLookup("roommod", 0, JSON.stringify(["moderation.room"]));
    expect(await isAdminUser("u_roommod")).toBe(false);
    expect((await resolveAdmin("u_roommod")).permissions).toEqual(["moderation.room"]); // 权限点本身还在：直播间里要用
  });

  it("adminHasAnyPerm：几个候选键命中任何一个即可；通配键和超管恒真；普通用户恒假", async () => {
    mockRoleLookup("ops", 0, JSON.stringify(["users.mute"]));
    expect(await adminHasAnyPerm("u_ops", ["users.ban", "users.mute"])).toBe(true); // 只能禁言
    expect(await adminHasAnyPerm("u_ops", ["users.ban"])).toBe(false); // 不能封禁
    invalidateCache();
    mockRoleLookup("ops2", 0, JSON.stringify(["users.*"]));
    expect(await adminHasAnyPerm("u_ops2", ["users.ban", "users.mute"])).toBe(true);
    expect(await adminHasAnyPerm("u_ops2", ["rooms.write"])).toBe(false);
    invalidateCache();
    mockRoleLookup(null, 0);
    expect(await adminHasAnyPerm("u_plain", ["users.ban", "users.mute"])).toBe(false);
    // 超管不看点
    expect(await adminHasAnyPerm("u_env_admin", ["anything.here"])).toBe(true);
  });
});
