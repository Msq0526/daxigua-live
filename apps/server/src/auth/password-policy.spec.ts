import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as bcrypt from "bcryptjs";
import { ErrorCode, passwordMeetsPolicy } from "@starlive/shared";

/**
 * 密码强度策略单测（mock MySQL / Redis / admin，不连真实服务）：
 *   - 规则：≥10 位 + 大写 + 小写 + 数字 + 特殊符号
 *   - 注册：策略开启时弱密码禁止注册；关闭时保留 6 位底线
 *   - 登录：弱密码返回 PASSWORD_CHANGE_REQUIRED，并写入强度核验结果
 *   - 强制改密：弱旧密码 + 强新密码才允许，并直接签发会话
 */
const db = vi.hoisted(() => ({
  q: vi.fn(async (_sql: string, _params: unknown[] = []) => [] as Record<string, unknown>[]),
  q1: vi.fn(async (_sql: string, _params: unknown[] = []) => null as unknown),
  exec: vi.fn(async (_sql: string, _params: unknown[] = []) => ({ affectedRows: 1 })),
}));
vi.mock("../common/mysql", () => db);

const redisStore = vi.hoisted(() => {
  const m = new Map<string, string>();
  return {
    m,
    client: {
      hget: async (_key: string, field: string) => m.get(field) ?? null,
      hgetall: async () => Object.fromEntries(m),
      get: async () => null,
      set: async () => "OK",
      del: async () => 1,
      hset: async () => 1,
    },
  };
});
vi.mock("../common/redis", () => ({ redis: () => redisStore.client }));

vi.mock("../common/admin", () => ({
  resolveAdmin: vi.fn(async () => ({ isSuperAdmin: false, permissions: [] })),
  invalidateAdminContext: vi.fn(),
}));

import { AuthService } from "./auth.service";
import { config } from "../config/config";

const WEAK = "secret6";
const STRONG = "StrongPass1!";
const ALICE = {
  id: "u_alice",
  username: "alice",
  name: "alice",
  email: null,
  password_hash: "",
  banned: 0,
  muted: 0,
  disabled: 0,
  role_id: null,
  is_super_admin: 0,
  created_at: 1,
  token_version: 0,
  password_strength: null,
  password_checked_at: null,
};

function passwordUpdates(): unknown[][] {
  return db.exec.mock.calls
    .filter(([sql]) => String(sql).includes("password_strength = ?"))
    .map(([, params]) => params as unknown[]);
}

describe("密码强度规则", () => {
  it("必须同时满足 ≥10 位、大小写、数字和特殊符号", () => {
    expect(passwordMeetsPolicy(STRONG)).toBe(true);
    expect(passwordMeetsPolicy("Abcdefghi1")).toBe(false); // 缺特殊符号
    expect(passwordMeetsPolicy("abcdefgh1!")).toBe(false); // 缺大写
    expect(passwordMeetsPolicy("ABCDEFGH1!")).toBe(false); // 缺小写
    expect(passwordMeetsPolicy("Abcdefghij!")).toBe(false); // 缺数字
    expect(passwordMeetsPolicy("Abcdef1!")).toBe(false); // 不足 10 位
    expect(passwordMeetsPolicy("Abc defghij1")).toBe(false); // 空格不算特殊符号
  });
});

describe("注册 / 登录 / 强制改密", () => {
  let svc: AuthService;
  const originalEmailVerify = config.emailVerifyRequired;

  beforeEach(() => {
    vi.clearAllMocks();
    redisStore.m.clear();
    config.emailVerifyRequired = false;
    db.q.mockResolvedValue([]);
    db.q1.mockResolvedValue(null);
    db.exec.mockResolvedValue({ affectedRows: 1 });
    svc = new AuthService();
  });

  afterEach(() => {
    config.emailVerifyRequired = originalEmailVerify;
  });

  function mockUser(password: string, overrides: Record<string, unknown> = {}) {
    let hash = "";
    // 真实 bcrypt 计算；调用前先同步 hash，再挂到 mock 行上
    return bcrypt.hash(password, 4).then((h) => {
      hash = h;
      const row = { ...ALICE, password_hash: hash, ...overrides };
      db.q1.mockImplementation(async (sql: string) => {
        const s = String(sql);
        if (s.includes("FROM users WHERE username") || s.includes("FROM users WHERE email")) return row;
        if (s.includes("FROM users WHERE id = ?")) return row;
        return null;
      });
      return row;
    });
  }

  it("策略开启：弱密码注册被拒，强密码注册成功并记录达标", async () => {
    redisStore.m.set("passwordPolicyEnabled", "true");
    await expect(svc.register({ username: "newuser", password: WEAK })).rejects.toMatchObject({
      code: ErrorCode.INVALID_AMOUNT,
      message: expect.stringContaining("至少 10 位"),
    });
    expect(db.exec.mock.calls.some(([sql]) => String(sql).includes("INSERT INTO users"))).toBe(false);

    const r = await svc.register({ username: "newuser", password: STRONG });
    expect(r.username).toBe("newuser");
    expect(db.exec.mock.calls.some(([sql]) => String(sql).includes("INSERT INTO users"))).toBe(true);
    expect(passwordUpdates().some((p) => p[0] === 1)).toBe(true);
  });

  it("策略关闭：弱密码仍按 6 位底线注册，但会记录不达标", async () => {
    const r = await svc.register({ username: "newuser", password: WEAK });
    expect(r.username).toBe("newuser");
    expect(passwordUpdates().some((p) => p[0] === 0)).toBe(true);
  });

  it("策略开启：旧账号弱密码登录返回 PASSWORD_CHANGE_REQUIRED，并记录不达标", async () => {
    redisStore.m.set("passwordPolicyEnabled", "true");
    await mockUser(WEAK);
    await expect(svc.login({ account: "alice", password: WEAK })).rejects.toMatchObject({
      code: ErrorCode.PASSWORD_CHANGE_REQUIRED,
    });
    expect(passwordUpdates().some((p) => p[0] === 0)).toBe(true);
  });

  it("策略开启：强密码登录正常并记录达标", async () => {
    redisStore.m.set("passwordPolicyEnabled", "true");
    await mockUser(STRONG);
    const r = await svc.login({ account: "alice", password: STRONG });
    expect(r.token).toBeTruthy();
    expect(passwordUpdates().some((p) => p[0] === 1)).toBe(true);
  });

  it("强制改密：只有弱旧密码 + 强新密码才允许，成功后直接签发会话", async () => {
    redisStore.m.set("passwordPolicyEnabled", "true");
    await mockUser(WEAK);

    await expect(
      svc.forceChangePassword({ account: "alice", oldPassword: WEAK, newPassword: WEAK }),
    ).rejects.toMatchObject({ code: ErrorCode.INVALID_AMOUNT });

    const r = await svc.forceChangePassword({
      account: "alice",
      oldPassword: WEAK,
      newPassword: STRONG,
    });
    expect(r.token).toBeTruthy();
    expect(r.user.username).toBe("alice");
    expect(passwordUpdates().some((p) => p[0] === 1)).toBe(true);
  });

  it("强制改密：当前密码已达标时拒绝，避免当成普通改密入口", async () => {
    redisStore.m.set("passwordPolicyEnabled", "true");
    await mockUser(STRONG);
    await expect(
      svc.forceChangePassword({ account: "alice", oldPassword: STRONG, newPassword: "AnotherPass1!" }),
    ).rejects.toMatchObject({ code: ErrorCode.CONFLICT });
  });

  it("强制改密：密码策略关闭或旧密码错误时拒绝", async () => {
    await mockUser(WEAK);
    await expect(
      svc.forceChangePassword({ account: "alice", oldPassword: WEAK, newPassword: STRONG }),
    ).rejects.toMatchObject({ code: ErrorCode.FORBIDDEN });

    redisStore.m.set("passwordPolicyEnabled", "true");
    await expect(
      svc.forceChangePassword({ account: "alice", oldPassword: "WrongPass1!", newPassword: STRONG }),
    ).rejects.toMatchObject({ code: ErrorCode.UNAUTHORIZED });
  });
});
