import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * user-perms：用户级权限（broadcast / external_source）
 * is_super_admin=1 恒 true；普通用户查 user_permissions 表；
 * 10s 进程内缓存（命中缓存用 SQL 调用次数断言）。
 */
const db = vi.hoisted(() => ({
  q1: vi.fn(async (_sql: string, _params: unknown[] = []) => null as unknown),
  q: vi.fn(async (_sql: string, _params: unknown[] = []) => [] as unknown[]),
  exec: vi.fn(async (_sql: string, _params: unknown[] = []) => ({ affectedRows: 1 })),
}));

vi.mock("./mysql", () => ({ q: db.q, q1: db.q1, exec: db.exec }));

import { hasPerm, invalidateUserPerms, getUserPermKeys } from "./user-perms";
import { invalidateCache } from "./cache";

/** 按 SQL 文本模拟 users / user_permissions 两条查询 */
function mockPermLookup(isSuperAdmin = 0, perms: string[] = []) {
  db.q1.mockImplementation(async (sql: string) => {
    if (String(sql).includes("FROM users")) return { is_super_admin: isSuperAdmin };
    return null;
  });
  db.q.mockImplementation(async (sql: string) => {
    if (String(sql).includes("FROM user_permissions")) {
      return perms.map((perm) => ({ perm }));
    }
    return [];
  });
}

describe("hasPerm（用户级权限 + 10s 进程内缓存）", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    db.q1.mockResolvedValue(null);
    db.q.mockResolvedValue([]);
    invalidateCache(); // 清全局缓存，测试相互隔离
  });

  it("is_super_admin=1 恒有权限（不查 user_permissions）", async () => {
    mockPermLookup(1);
    expect(await hasPerm("u_admin", "broadcast")).toBe(true);
    expect(await hasPerm("u_admin", "external_source")).toBe(true);
    // 只查了 users，没查 user_permissions
    expect(db.q).not.toHaveBeenCalled();
  });

  it("有 broadcast 授权则可开播，无授权则 false", async () => {
    mockPermLookup(0, ["broadcast"]);
    expect(await hasPerm("u_1", "broadcast")).toBe(true);
    expect(await hasPerm("u_1", "external_source")).toBe(false);
  });

  it("10s 内重复调用命中缓存（SQL 调用次数不变）", async () => {
    mockPermLookup(0, ["broadcast"]);
    await hasPerm("u_1", "broadcast");
    expect(db.q).toHaveBeenCalledTimes(1);
    // q1：users 一次 + 角色权益（broadcast/external_source）一次
    expect(db.q1).toHaveBeenCalledTimes(2);

    const again = await hasPerm("u_1", "broadcast");
    expect(again).toBe(true);
    expect(db.q).toHaveBeenCalledTimes(1);
    expect(db.q1).toHaveBeenCalledTimes(2);
  });

  it("invalidateUserPerms(userId) 后重新读取到最新授权", async () => {
    mockPermLookup(0, []);
    expect(await hasPerm("u_1", "broadcast")).toBe(false);

    // 管理员勾选授权后失效缓存
    mockPermLookup(0, ["broadcast"]);
    invalidateUserPerms("u_1");

    expect(await hasPerm("u_1", "broadcast")).toBe(true);
    expect(db.q).toHaveBeenCalledTimes(2);
  });

  it("主播角色直接给开播权限（不依赖 user_permissions 单独授权）", async () => {
    db.q.mockResolvedValue([]);
    db.q1.mockImplementation(async (sql: string) => {
      if (String(sql).includes("FROM users")) return { is_super_admin: 0, role_id: null };
      if (String(sql).includes("MAX(r.grants_vip)")) {
        return { vip: 0, broadcast: 1, external_source: 0 };
      }
      return null;
    });
    expect(await hasPerm("u_broadcaster", "broadcast")).toBe(true);
    expect(await hasPerm("u_broadcaster", "external_source")).toBe(false);
  });

  it("用户不存在 → 无任何权限", async () => {
    mockPermLookup(0, []);
    db.q1.mockResolvedValue(null);
    expect(await hasPerm("u_ghost", "broadcast")).toBe(false);
  });

  it("getUserPermKeys：超管返回全部键，普通用户仅返回已授权键", async () => {
    mockPermLookup(1);
    expect(await getUserPermKeys("u_admin")).toEqual(["broadcast", "external_source"]);

    mockPermLookup(0, ["external_source"]);
    expect(await getUserPermKeys("u_2")).toEqual(["external_source"]);
  });
});
