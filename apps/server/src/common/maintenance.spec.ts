import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * H4 维护模式全局门禁（common/maintenance.ts）单测：
 *   - 开关关闭：一律放行（middleware next()）
 *   - 开关开启：放行清单（login/register/health/system/*）next()；其余普通用户 403「系统维护中」
 *   - 超管（isSuperAdmin）非放行路径也放行
 *   - 未登录访问需鉴权路径 → 403
 *   - assertNotMaintenanceForUser：普通用户抛 403 BizException；超管放行；WS 集成用
 * mock ./redis（内存 features map）与 ./admin（按 userId 判定超管），不连真实 Redis/MySQL。
 */
const features = new Map<string, string>();

vi.mock("../config/config", () => ({
  config: { sessionCookie: "session", adminUserIds: [] },
  isProduction: false,
}));

vi.mock("./redis", () => ({
  redis: () => ({
    hget: async (_key: string, field: string) => features.get(field) ?? null,
  }),
}));

vi.mock("./admin", () => ({
  resolveAdmin: vi.fn(async (userId: string) =>
    userId === "u_super" ? { isSuperAdmin: true, permissions: [] } : { isSuperAdmin: false, permissions: [] },
  ),
}));

vi.mock("./jwt", () => ({
  verifyJwt: vi.fn(async (token: string) =>
    token === "tok_super" ? { sub: "u_super" } : token === "tok_user" ? { sub: "u_plain" } : null,
  ),
}));

import { maintenanceGuard, assertNotMaintenanceForUser, MAINTENANCE_MESSAGE } from "./maintenance";
import type { Request, Response, NextFunction } from "express";

function reqOf(path: string, token?: string): Request {
  return {
    path,
    method: "GET",
    headers: token ? { authorization: `Bearer ${token}` } : {},
  } as unknown as Request;
}

function resOf(): { res: Response; body: { code?: number; message?: string } | null; status: number } {
  const state = { body: null as { code?: number; message?: string } | null, status: 200 };
  const res = {
    status(code: number) {
      state.status = code;
      return this;
    },
    json(b: { code?: number; message?: string }) {
      state.body = b;
      return this;
    },
  } as unknown as Response;
  return { res, ...state, get body() { return state.body; }, get status() { return state.status; } } as never as ReturnType<typeof mkOut>;
}

// 上面花哨的 getter 不必要——直接用一个可变记录对象
function mkOut(): { res: Response; status: number; body: { code?: number; message?: string } | null } {
  const rec = { status: 200, body: null as { code?: number; message?: string } | null };
  const res = {
    status(code: number) {
      rec.status = code;
      return this;
    },
    json(b: { code?: number; message?: string }) {
      rec.body = b;
      return this;
    },
  } as unknown as Response;
  return { res, status: rec.status, body: rec.body, ...(({ rec } as unknown) as Record<string, never>) } as never;
}

/** 简化：直接用一个 res 桩 + 外部记录 */
function runGuard(path: string, token?: string): Promise<{ blocked: boolean; status: number; body: { code?: number; message?: string } | null }> {
  const rec: { blocked: boolean; status: number; body: { code?: number; message?: string } | null } = {
    blocked: false,
    status: 200,
    body: null,
  };
  const res = {
    status(code: number) {
      rec.status = code;
      return this;
    },
    json(b: { code?: number; message?: string }) {
      rec.body = b;
      rec.blocked = true;
      return this;
    },
  } as unknown as Response;
  const next = vi.fn(() => {
    rec.blocked = false;
  }) as unknown as NextFunction;
  return new Promise((resolve) => {
    maintenanceGuard()(reqOf(path, token), res, next);
    setTimeout(() => resolve({ blocked: rec.blocked || rec.body !== null, status: rec.status, body: rec.body }), 10);
  });
}

describe("H4 维护模式全局门禁", () => {
  beforeEach(() => {
    features.clear();
  });

  it("开关关闭：任意路径放行（含需鉴权路径）", async () => {
    const r = await runGuard("wallet/withdrawal/request");
    expect(r.blocked).toBe(false);
  });

  it("开关开启：login/register/health/system 公开路径放行", async () => {
    features.set("maintenanceEnabled", "true");
    for (const p of ["auth/login", "auth/register", "auth/send-code", "health", "system/config", "system/features"]) {
      const r = await runGuard(p);
      expect(r.blocked, p).toBe(false);
    }
  });

  it("开关开启：普通用户访问业务接口（送礼/提现）→ 403 系统维护中", async () => {
    features.set("maintenanceEnabled", "true");
    for (const p of ["wallet/withdrawal/request", "gift/send", "redpacket/create", "room/create", "danmaku/send"]) {
      const r = await runGuard(p, "tok_user");
      expect(r.blocked, p).toBe(true);
      expect(r.status).toBe(403);
      expect(r.body).toMatchObject({ code: 403, message: MAINTENANCE_MESSAGE });
    }
  });

  it("开关开启：超管（isSuperAdmin）访问业务接口放行", async () => {
    features.set("maintenanceEnabled", "true");
    const r = await runGuard("wallet/withdrawal/request", "tok_super");
    expect(r.blocked).toBe(false);
  });

  it("开关开启：未登录访问业务接口 → 403（不泄露登录态差异）", async () => {
    features.set("maintenanceEnabled", "true");
    const r = await runGuard("gift/send");
    expect(r.blocked).toBe(true);
    expect(r.status).toBe(403);
    expect(r.body!.message).toBe(MAINTENANCE_MESSAGE);
  });

  it("assertNotMaintenanceForUser：普通用户抛 403 BizException，超管放行，关闭时一律放行", async () => {
    features.set("maintenanceEnabled", "true");
    await expect(assertNotMaintenanceForUser("u_plain")).rejects.toMatchObject({ code: 403, message: MAINTENANCE_MESSAGE });
    await expect(assertNotMaintenanceForUser("u_super")).resolves.toBeUndefined();
    features.set("maintenanceEnabled", "false");
    await expect(assertNotMaintenanceForUser("u_plain")).resolves.toBeUndefined();
    // 未登录（undefined）：维护开启时拒绝（WS 游客进房被拦）
    features.set("maintenanceEnabled", "true");
    await expect(assertNotMaintenanceForUser(undefined)).rejects.toMatchObject({ code: 403 });
  });
});
