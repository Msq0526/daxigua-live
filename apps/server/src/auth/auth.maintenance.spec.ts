import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * 注册维护门禁单测（mock ./mysql、./redis、./admin，不连真实数据库/Redis）：
 *   - maintenanceEnabled=true → register 拒绝「系统维护中，暂停注册」
 *   - maintenanceEnabled=false / 未设置 → 不拦（走后续流程，缺验证码报常规错误）
 */
const db = vi.hoisted(() => {
  const store = new Map<string, Record<string, unknown>>();
  return {
    store,
    q: vi.fn(async () => [] as Record<string, unknown>[]),
    q1: vi.fn(async (_sql: string, _params: unknown[] = []) => null),
    exec: vi.fn(async (_sql: string, _params: unknown[] = []) => ({ affectedRows: 1 })),
  };
});

// 内存版 features 开关：直接实现 hget/hset，语义与生产 Redis 一致
const features = new Map<string, string>();

vi.mock("../common/mysql", () => db);

vi.mock("../common/redis", () => ({
  redis: () => ({
    hget: async (key: string, field: string) => (key === "system:features" ? features.get(field) ?? null : null),
    hset: async (key: string, field: string, value: string) => {
      if (key === "system:features") features.set(field, value);
      return 1;
    },
    hgetall: async (key: string) => (key === "system:features" ? Object.fromEntries(features) : {}),
    get: async () => null,
    set: async () => "OK",
  }),
}));

vi.mock("./admin", () => ({
  resolveAdmin: vi.fn(async () => ({ isSuperAdmin: false, permissions: [] })),
  invalidateAdminContext: vi.fn(),
}));

import { AuthService } from "./auth.service";
import { redis } from "../common/redis";

describe("注册维护门禁", () => {
  let svc: AuthService;

  beforeEach(() => {
    vi.clearAllMocks();
    db.store.clear();
    features.clear();
    svc = new AuthService();
  });

  it("维护开启时注册被拒：系统维护中，暂停注册", async () => {
    await redis().hset("system:features", "maintenanceEnabled", "true");
    await expect(
      svc.register({ username: "newuser", password: "secret6", email: "a@example.com", emailCode: "123456" }),
    ).rejects.toMatchObject({ code: 403, message: "系统维护中，暂停注册" });
  });

  it("维护关闭（false）时不拦，走后续流程", async () => {
    await redis().hset("system:features", "maintenanceEnabled", "false");
    await expect(
      svc.register({ username: "newuser", password: "secret6", email: "a@example.com", emailCode: "123456" }),
    ).rejects.toThrow(/请先获取邮箱验证码/);
  });

  it("开关字段缺失时默认不拦（回落 false）", async () => {
    await expect(
      svc.register({ username: "newuser", password: "secret6", email: "a@example.com", emailCode: "123456" }),
    ).rejects.toThrow(/请先获取邮箱验证码/);
  });
});
