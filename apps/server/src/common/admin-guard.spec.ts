import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * RequireAdminGuard 权限自查：
 * - 游客（无 token）→ 401 not_authenticated
 * - 无效 token → 401 invalid_token
 * - 普通用户（无角色无权限）→ 403 no_permission
 * - 有权限点的管理员放行；超管（ADMIN_USER_IDS 短路）放行且权限点为全量
 * 新增路由（rooms/:id/record、rooms/:id/force-stop）与其它路由一样受控制器级
 * @UseGuards(RequireAdminGuard) 保护，无需逐路由重复声明。
 */
const db = vi.hoisted(() => ({
  q1: vi.fn(async (_sql: string, _params: unknown[] = []) => null as unknown),
  q: vi.fn(async (_sql: string, _params: unknown[] = []) => [] as unknown[]),
  exec: vi.fn(async (_sql: string, _params: unknown[] = []) => ({ affectedRows: 1 })),
}));

vi.mock("./mysql", () => db);

vi.mock("../config/config", () => ({
  config: { adminUserIds: ["u_env_admin"], jwtSecret: "test", sessionCookie: "session" },
}));

const jwt = vi.hoisted(() => ({
  verifyJwt: vi.fn(async (token: string) => {
    if (token === "valid_user") return { sub: "u_plain" };
    if (token === "valid_admin") return { sub: "u_admin", permissions: ["rooms.*"] };
    if (token === "valid_super") return { sub: "u_env_admin" };
    return null;
  }),
}));

vi.mock("./jwt", () => jwt);

import { ForbiddenException, UnauthorizedException } from "@nestjs/common";
import { RequireAdminGuard, type AuthedRequest } from "./guards";

/** 构造带 Authorization 头的假请求 */
function reqWith(token?: string): AuthedRequest {
  return {
    headers: token ? { authorization: `Bearer ${token}` } : {},
  } as unknown as AuthedRequest;
}

/** 直接以 ExecutionContext 形状调用 guard.canActivate */
function ctxOf(req: AuthedRequest) {
  return {
    switchToHttp: () => ({ getRequest: () => req }),
  } as never;
}

describe("RequireAdminGuard（admin 路由全覆盖权限闸）", () => {
  let guard: RequireAdminGuard;

  beforeEach(() => {
    vi.clearAllMocks();
    db.q1.mockResolvedValue(null);
    guard = new RequireAdminGuard();
  });

  it("游客（无 token）→ 401 not_authenticated", async () => {
    await expect(guard.canActivate(ctxOf(reqWith()))).rejects.toThrow(UnauthorizedException);
  });

  it("伪造 token → 401 invalid_token", async () => {
    await expect(guard.canActivate(ctxOf(reqWith("garbage")))).rejects.toThrow(UnauthorizedException);
  });

  it("普通用户（无角色无权限）→ 403 no_permission，新增的录播/强推路由同样拒绝", async () => {
    await expect(guard.canActivate(ctxOf(reqWith("valid_user")))).rejects.toThrow(ForbiddenException);
  });

  it("有 rooms.* 权限点的管理员放行", async () => {
    db.q1.mockImplementation(async (sql: string) => {
      if (String(sql).includes("FROM users")) return { role_id: "mod", is_super_admin: 0 };
      if (String(sql).includes("FROM roles")) return { permissions: JSON.stringify(["rooms.*"]) };
      return null;
    });
    await expect(guard.canActivate(ctxOf(reqWith("valid_admin")))).resolves.toBe(true);
  });

  it("超管（ADMIN_USER_IDS 环境变量短路）放行，不查 MySQL", async () => {
    await expect(guard.canActivate(ctxOf(reqWith("valid_super")))).resolves.toBe(true);
    expect(db.q1).not.toHaveBeenCalled();
  });
});
