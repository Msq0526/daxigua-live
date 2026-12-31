import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * 角色存储单测（mock MySQL）：
 *   - 角色字段映射（权限 JSON / 会员 / 开播 / 直播源权益）
 *   - 多角色权限并集；没有角色返回 null（供旧 role_id 兜底）
 *   - 有效角色：VIP 自动会员、超管兜底、无角色=普通用户
 *   - setUserRoles 同步 super_admin 标记与旧 role_id
 */
const txConn = vi.hoisted(() => ({
  execute: vi.fn(async (_sql: string, _params: unknown[] = []) => ({ affectedRows: 1 })),
}));
const db = vi.hoisted(() => ({
  q: vi.fn(async (_sql: string, _params: unknown[] = []) => [] as unknown[]),
  q1: vi.fn(async (_sql: string, _params: unknown[] = []) => null as unknown),
  exec: vi.fn(async (_sql: string, _params: unknown[] = []) => ({ affectedRows: 1 })),
  tx: vi.fn(async (fn: (conn: typeof txConn) => Promise<unknown>) => fn(txConn)),
}));

vi.mock("./mysql", () => db);

import {
  getRolePermissionsForUser,
  getUserRoleCapabilities,
  listEffectiveRolesForUsers,
  listRoles,
  setUserRoles,
} from "./role-store";

const row = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  name: id,
  description: "",
  permissions: "[]",
  grants_vip: 0,
  grants_broadcast: 0,
  grants_external_source: 0,
  is_system: 1,
  sort_order: 100,
  created_at: 1,
  ...over,
});

describe("role-store", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    db.q.mockResolvedValue([]);
    db.q1.mockResolvedValue(null);
    db.exec.mockResolvedValue({ affectedRows: 1 });
  });

  it("listRoles：权限 JSON 解析为数组，权益/内置标记转布尔", async () => {
    db.q.mockResolvedValueOnce([
      row("member", {
        name: "会员",
        permissions: JSON.stringify(["users.read"]),
        grants_vip: 1,
        grants_broadcast: "1",
        grants_external_source: 0,
        is_system: 1,
        sort_order: 30,
      }),
    ]);
    const [r] = await listRoles();
    expect(r).toMatchObject({
      id: "member",
      name: "会员",
      permissions: ["users.read"],
      grantsVip: true,
      grantsBroadcast: true,
      grantsExternalSource: false,
      isSystem: true,
      sortOrder: 30,
    });
  });

  it("getRolePermissionsForUser：多角色权限并集；没角色返回 null", async () => {
    db.q.mockResolvedValueOnce([
      { permissions: JSON.stringify(["rooms.*"]) },
      { permissions: JSON.stringify(["users.read", "rooms.*"]) },
    ]);
    expect(await getRolePermissionsForUser("u_1")).toEqual(["rooms.*", "users.read"]);

    db.q.mockResolvedValueOnce([]);
    expect(await getRolePermissionsForUser("u_none")).toBeNull();
  });

  it("getUserRoleCapabilities：角色带的会员/开播/直播源权益", async () => {
    db.q1.mockResolvedValueOnce({ vip: "1", broadcast: "0", external_source: "1" });
    expect(await getUserRoleCapabilities("u_1")).toEqual({
      vip: true,
      broadcast: false,
      externalSource: true,
    });
  });

  it("listEffectiveRolesForUsers：VIP 自动会员、超管、普通用户默认身份", async () => {
    const roles = [
      row("super_admin", { name: "超级管理员", sort_order: 10 }),
      row("member", { name: "会员", grants_vip: 1, sort_order: 30 }),
      row("user", { name: "普通用户", sort_order: 50 }),
    ];
    db.q.mockImplementation(async (sql: string) => {
      const s = String(sql);
      if (s.includes("FROM roles ORDER BY")) return roles;
      if (s.includes("FROM memberships")) return [{ user_id: "u_vip" }];
      if (s.includes("FROM users")) return [{ id: "u_super" }];
      return [];
    });

    const map = await listEffectiveRolesForUsers(["u_vip", "u_super", "u_plain"]);
    expect(map.get("u_vip")?.map((r) => [r.id, r.auto])).toEqual([["member", true]]);
    expect(map.get("u_super")?.map((r) => [r.id, r.auto])).toEqual([["super_admin", true]]);
    expect(map.get("u_plain")?.map((r) => [r.id, r.auto])).toEqual([["user", true]]);
  });

  it("listEffectiveRolesForUsers：手动角色保留、VIP 自动补会员不重复", async () => {
    const roles = [
      row("member", { name: "会员", grants_vip: 1, sort_order: 30 }),
      row("admin", { name: "管理员", sort_order: 20 }),
      row("user", { name: "普通用户", sort_order: 50 }),
    ];
    db.q.mockImplementation(async (sql: string) => {
      const s = String(sql);
      if (s.includes("FROM roles ORDER BY")) return roles;
      if (s.includes("ur.user_id IN")) {
        return [{ user_id: "u_1", ...row("admin", { name: "管理员", permissions: "[]", sort_order: 20 }) }];
      }
      return [];
    });

    const map = await listEffectiveRolesForUsers(["u_1"]);
    // admin 是手动角色；没有 VIP，普通用户身份不追加
    expect(map.get("u_1")?.map((r) => [r.id, r.auto])).toEqual([["admin", false]]);
  });

  it("setUserRoles：覆盖角色行，并同步超管标记与旧 role_id", async () => {
    await setUserRoles("u_1", ["member", "broadcaster", "member"], "admin_1");
    expect(txConn.execute).toHaveBeenCalledWith("DELETE FROM user_roles WHERE user_id = ?", ["u_1"]);
    expect(txConn.execute).toHaveBeenCalledWith(
      "INSERT INTO user_roles (user_id, role_id, granted_by, created_at) VALUES (?, ?, ?, ?)",
      ["u_1", "member", "admin_1", expect.any(Number)],
    );
    expect(txConn.execute).toHaveBeenCalledWith(
      "INSERT INTO user_roles (user_id, role_id, granted_by, created_at) VALUES (?, ?, ?, ?)",
      ["u_1", "broadcaster", "admin_1", expect.any(Number)],
    );
    expect(txConn.execute).toHaveBeenCalledWith(
      "UPDATE users SET is_super_admin = ?, role_id = ?, updated_at = ? WHERE id = ?",
      [0, null, expect.any(Number), "u_1"],
    );

    txConn.execute.mockClear();
    await setUserRoles("u_2", ["super_admin"], "admin_1");
    expect(txConn.execute).toHaveBeenCalledWith(
      "UPDATE users SET is_super_admin = ?, role_id = ?, updated_at = ? WHERE id = ?",
      [1, "super_admin", expect.any(Number), "u_2"],
    );
  });
});
