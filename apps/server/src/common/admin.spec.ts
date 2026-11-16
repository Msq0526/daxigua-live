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

import { invalidateAdminContext, resolveAdmin } from "./admin";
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
});
