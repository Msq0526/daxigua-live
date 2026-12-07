import { beforeEach, describe, expect, it, vi } from "vitest";
import "reflect-metadata";

/**
 * 登录态守卫与管理员权限守卫：
 * - RequireAdminGuard：游客 / 伪造 token → 401；登录态被吊销（封禁/改密）→ 401；普通用户 → 403；
 *   持权限点的管理员放行；超管（ADMIN_USER_IDS 短路）放行且只查一次会话快照、不查角色。
 * - AdminPermGuard：按 @AdminPerm 标注的权限键判定；超管恒放行；未标注默认只有超管能调。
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
    // 签发时版本 0，之后账号被吊销过一次（库里已是 1）
    if (token === "revoked_user") return { sub: "u_plain", tv: 0 };
    return null;
  }),
}));

vi.mock("./jwt", () => jwt);

import { ForbiddenException, UnauthorizedException } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { invalidateCache } from "./cache";
import {
  AdminPerm,
  AdminPermAny,
  AdminPermGuard,
  AuthGuard,
  OptionalAuthGuard,
  RequireAdminGuard,
  type AuthedRequest,
} from "./guards";

/** 按账号返回会话快照（token 版本 / 封禁 / 禁用）；u_ghost 表示账号已不存在 */
const sessions: Record<string, { token_version: number; banned: number; disabled: number } | null> = {
  u_plain: { token_version: 0, banned: 0, disabled: 0 },
  u_admin: { token_version: 0, banned: 0, disabled: 0 },
  u_env_admin: { token_version: 0, banned: 0, disabled: 0 },
  u_ghost: null,
};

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
    getHandler: () => plainHandler,
    getClass: () => PlainController,
  } as never;
}

class PlainController {}
const plainHandler = () => undefined;

/** 让 MySQL mock 按 SQL 文本应答：会话快照 / 用户角色 / 角色权限 */
function mockDb() {
  db.q1.mockImplementation(async (sql: string, params: unknown[] = []) => {
    const s = String(sql);
    if (s.includes("token_version, banned, disabled")) return sessions[String(params[0])] ?? null;
    if (s.includes("FROM users")) return { role_id: "mod", is_super_admin: 0 };
    if (s.includes("FROM roles")) return { permissions: JSON.stringify(["rooms.*"]) };
    return null;
  });
}

/** 每个用例独立：会话快照与管理员上下文都有进程内缓存，必须清掉 */
function resetAll() {
  vi.clearAllMocks();
  invalidateCache();
  sessions.u_plain = { token_version: 0, banned: 0, disabled: 0 };
  sessions.u_admin = { token_version: 0, banned: 0, disabled: 0 };
  sessions.u_ghost = null;
}

describe("登录态有效性（verifySessionToken）", () => {
  beforeEach(() => {
    resetAll();
    mockDb();
  });

  it("AuthGuard：token 被吊销（版本对不上）→ 401 invalid_token", async () => {
    sessions.u_plain = { token_version: 1, banned: 0, disabled: 0 };
    await expect(new AuthGuard().canActivate(ctxOf(reqWith("revoked_user")))).rejects.toThrow(
      UnauthorizedException,
    );
  });

  it("AuthGuard：账号被封禁 → 401，哪怕 token 本身没过期", async () => {
    sessions.u_plain = { token_version: 0, banned: 1, disabled: 0 };
    await expect(new AuthGuard().canActivate(ctxOf(reqWith("valid_user")))).rejects.toThrow(
      UnauthorizedException,
    );
  });

  it("AuthGuard：账号已不存在 → 401", async () => {
    jwt.verifyJwt.mockResolvedValueOnce({ sub: "u_ghost" });
    await expect(new AuthGuard().canActivate(ctxOf(reqWith("valid_user")))).rejects.toThrow(
      UnauthorizedException,
    );
  });

  it("AuthGuard：版本一致 → 放行并挂载 req.user", async () => {
    const req = reqWith("valid_user");
    await expect(new AuthGuard().canActivate(ctxOf(req))).resolves.toBe(true);
    expect(req.user?.sub).toBe("u_plain");
  });

  it("OptionalAuthGuard：登录态失效时按游客处理（不报错、不挂 req.user）", async () => {
    sessions.u_plain = { token_version: 1, banned: 0, disabled: 0 };
    const req = reqWith("revoked_user");
    await expect(new OptionalAuthGuard().canActivate(ctxOf(req))).resolves.toBe(true);
    expect(req.user).toBeUndefined();
  });

  it("专用令牌（scope = vod 播放地址 / tvbox 订阅，放在 URL 里）不能当登录态用", async () => {
    // 账号本身完全正常、版本也对得上：只因为带了 scope 就要拒
    jwt.verifyJwt.mockResolvedValueOnce({ sub: "u_plain", scope: "vod", vod: "vod_1" });
    await expect(new AuthGuard().canActivate(ctxOf(reqWith("valid_user")))).rejects.toThrow(UnauthorizedException);
    jwt.verifyJwt.mockResolvedValueOnce({ sub: "u_plain", scope: "tvbox" });
    const req = reqWith("valid_user");
    await expect(new OptionalAuthGuard().canActivate(ctxOf(req))).resolves.toBe(true);
    expect(req.user).toBeUndefined();
  });

  it("数据库异常按未登录处理（fail-closed）", async () => {
    db.q1.mockRejectedValueOnce(new Error("db down"));
    await expect(new AuthGuard().canActivate(ctxOf(reqWith("valid_user")))).rejects.toThrow(
      UnauthorizedException,
    );
  });
});

describe("RequireAdminGuard（admin 路由全覆盖权限闸）", () => {
  let guard: RequireAdminGuard;

  beforeEach(() => {
    resetAll();
    mockDb();
    guard = new RequireAdminGuard();
  });

  it("游客（无 token）→ 401 not_authenticated", async () => {
    await expect(guard.canActivate(ctxOf(reqWith()))).rejects.toThrow(UnauthorizedException);
  });

  it("伪造 token → 401 invalid_token", async () => {
    await expect(guard.canActivate(ctxOf(reqWith("garbage")))).rejects.toThrow(UnauthorizedException);
  });

  it("普通用户（无角色无权限）→ 403 no_permission，新增的录播/强推路由同样拒绝", async () => {
    db.q1.mockImplementation(async (sql: string) => {
      if (String(sql).includes("token_version, banned, disabled")) return sessions.u_plain;
      if (String(sql).includes("FROM users")) return { role_id: null, is_super_admin: 0 };
      return null;
    });
    await expect(guard.canActivate(ctxOf(reqWith("valid_user")))).rejects.toThrow(ForbiddenException);
  });

  it("有 rooms.* 权限点的管理员放行", async () => {
    await expect(guard.canActivate(ctxOf(reqWith("valid_admin")))).resolves.toBe(true);
  });

  it("只有「房管」权限点的账号 → 403：房管只在直播间里有效（禁言 / 踢出 / 拉黑观众），进不了后台", async () => {
    db.q1.mockImplementation(async (sql: string) => {
      if (String(sql).includes("token_version, banned, disabled")) return sessions.u_admin;
      if (String(sql).includes("FROM users")) return { role_id: "roommod", is_super_admin: 0 };
      if (String(sql).includes("FROM roles")) return { permissions: JSON.stringify(["moderation.room"]) };
      return null;
    });
    await expect(guard.canActivate(ctxOf(reqWith("valid_admin")))).rejects.toThrow(ForbiddenException);
    // 「房管」再加任何一个后台权限，就又是管理员了
    invalidateCache();
    db.q1.mockImplementation(async (sql: string) => {
      if (String(sql).includes("token_version, banned, disabled")) return sessions.u_admin;
      if (String(sql).includes("FROM users")) return { role_id: "ops", is_super_admin: 0 };
      if (String(sql).includes("FROM roles")) return { permissions: JSON.stringify(["moderation.room", "users.mute"]) };
      return null;
    });
    await expect(guard.canActivate(ctxOf(reqWith("valid_admin")))).resolves.toBe(true);
  });

  it("登录态已吊销的管理员 → 401（角色再高也没用）", async () => {
    jwt.verifyJwt.mockResolvedValueOnce({ sub: "u_admin", tv: 0, permissions: ["rooms.*"] });
    sessions.u_admin = { token_version: 2, banned: 0, disabled: 0 };
    await expect(guard.canActivate(ctxOf(reqWith("valid_admin")))).rejects.toThrow(UnauthorizedException);
  });

  it("超管（ADMIN_USER_IDS 环境变量短路）放行：只查一次会话快照，不查角色", async () => {
    await expect(guard.canActivate(ctxOf(reqWith("valid_super")))).resolves.toBe(true);
    expect(db.q1).toHaveBeenCalledTimes(1);
    expect(String(db.q1.mock.calls[0][0])).toContain("token_version, banned, disabled");
  });
});

@AdminPerm("users.ban")
class AnnotatedController {
  banUser() {
    return undefined;
  }
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  unannotated() {
    return undefined;
  }
}

/** 封禁 / 全站禁言共用一个接口：两个权限键有任何一个就能调（接口里再按参数细分） */
@AdminPermAny("users.ban", "users.mute")
class FlagController {
  setUserFlag() {
    return undefined;
  }
}

/** 直播间治理工具：房管权限点（或内容治理全权）可以调 */
@AdminPermAny("moderation.room", "moderation.*")
class RoomToolController {
  tool() {
    return undefined;
  }
}

class BareController {
  doThing() {
    return undefined;
  }
}

function permCtx(req: AuthedRequest, handler: () => unknown, clazz: new () => unknown) {
  return {
    switchToHttp: () => ({ getRequest: () => req }),
    getHandler: () => handler,
    getClass: () => clazz,
  } as never;
}

describe("AdminPermGuard（按权限键逐路由校验）", () => {
  let guard: AdminPermGuard;

  beforeEach(() => {
    resetAll();
    guard = new AdminPermGuard(new Reflector());
  });

  /** 管理员上下文：超管 / 持指定权限键的受限管理员 */
  function mockAdmin(perms: string[] | "super") {
    db.q1.mockImplementation(async (sql: string) => {
      if (String(sql).includes("FROM users")) {
        return perms === "super" ? { role_id: "super_admin", is_super_admin: 1 } : { role_id: "ops", is_super_admin: 0 };
      }
      if (String(sql).includes("FROM roles")) return { permissions: JSON.stringify(perms === "super" ? [] : perms) };
      return null;
    });
  }

  /** 本守卫排在登录 / 管理员守卫之后：请求上已挂好 req.user */
  const adminReq = () =>
    ({
      headers: { authorization: "Bearer valid_admin" },
      user: { sub: "u_admin" },
    }) as unknown as AuthedRequest;

  it("超管：任何接口都放行，包括没标注权限键的", async () => {
    mockAdmin("super");
    const g = new AdminPermGuard(new Reflector());
    await expect(
      g.canActivate(permCtx(adminReq(), AnnotatedController.prototype.banUser, AnnotatedController)),
    ).resolves.toBe(true);
    await expect(g.canActivate(permCtx(adminReq(), BareController.prototype.doThing, BareController))).resolves.toBe(
      true,
    );
  });

  it("受限管理员：持有匹配的细项权限键 → 放行", async () => {
    mockAdmin(["users.ban"]);
    await expect(
      guard.canActivate(permCtx(adminReq(), AnnotatedController.prototype.banUser, AnnotatedController)),
    ).resolves.toBe(true);
  });

  it("受限管理员：只持通配键 users.* 也覆盖 users.ban", async () => {
    mockAdmin(["users.*"]);
    await expect(
      guard.canActivate(permCtx(adminReq(), AnnotatedController.prototype.banUser, AnnotatedController)),
    ).resolves.toBe(true);
  });

  it("受限管理员：权限键不匹配 → 403", async () => {
    mockAdmin(["rooms.read"]);
    await expect(
      guard.canActivate(permCtx(adminReq(), AnnotatedController.prototype.banUser, AnnotatedController)),
    ).rejects.toThrow(ForbiddenException);
  });

  it("受限管理员：接口没标注权限键 → 默认只有超管能调（403）", async () => {
    mockAdmin(["users.*"]);
    await expect(
      guard.canActivate(permCtx(adminReq(), BareController.prototype.doThing, BareController)),
    ).rejects.toThrow(ForbiddenException);
  });

  it("@AdminPermAny：几个权限键里有任何一个就能调（封禁 / 禁言共用一个接口）", async () => {
    const call = () => guard.canActivate(permCtx(adminReq(), FlagController.prototype.setUserFlag, FlagController));
    for (const perms of [["users.mute"], ["users.ban"], ["users.*"]]) {
      mockAdmin(perms);
      invalidateCache();
      await expect(call(), perms.join(",")).resolves.toBe(true);
    }
    mockAdmin(["rooms.read"]);
    invalidateCache();
    await expect(call()).rejects.toThrow(ForbiddenException);
  });

  it("只有「房管」权限点的账号：只能调标注了它的接口，别的管理接口一律 403", async () => {
    mockAdmin(["moderation.room"]);
    invalidateCache();
    await expect(
      guard.canActivate(permCtx(adminReq(), RoomToolController.prototype.tool, RoomToolController)),
    ).resolves.toBe(true);
    await expect(
      guard.canActivate(permCtx(adminReq(), FlagController.prototype.setUserFlag, FlagController)),
    ).rejects.toThrow(ForbiddenException);
    await expect(
      guard.canActivate(permCtx(adminReq(), BareController.prototype.doThing, BareController)),
    ).rejects.toThrow(ForbiddenException);
  });

  it("没经过登录守卫（req.user 为空）→ 401", async () => {
    mockAdmin("super");
    await expect(
      guard.canActivate(permCtx({ headers: {} } as unknown as AuthedRequest, BareController.prototype.doThing, BareController)),
    ).rejects.toThrow(UnauthorizedException);
  });
});
