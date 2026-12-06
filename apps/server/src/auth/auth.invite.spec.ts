import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * 注册邀请码 + 注册请求体白名单（mock ./mysql ./redis，不连真实服务）：
 *   - 不填邀请码：行为和以前一样，不查邀请码表
 *   - 填了：转大写后必须存在且没停用，否则「邀请码无效」、不建账号
 *   - 功能开关关掉：同样报无效，不查库
 *   - 对外的 register 没有「跳过邮箱验证码」这个入口；控制器只把注册用的五个字段交给服务层
 */
const db = vi.hoisted(() => ({
  q: vi.fn(async (_sql: string, _params: unknown[] = []) => [] as Record<string, unknown>[]),
  q1: vi.fn(async (_sql: string, _params: unknown[] = []) => null as unknown),
  exec: vi.fn(async (_sql: string, _params: unknown[] = []) => ({ affectedRows: 1 })),
}));

vi.mock("../common/mysql", () => db);

const redisMock = vi.hoisted(() => {
  const features = new Map<string, string>();
  return {
    features,
    client: { hget: vi.fn(async (_key: string, field: string) => features.get(field) ?? null) },
  };
});
vi.mock("../common/redis", () => ({ redis: () => redisMock.client }));

vi.mock("../common/mailer", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../common/mailer")>();
  return { ...actual, sendVerifyCode: vi.fn(async () => undefined), mailerReady: vi.fn(async () => true) };
});
vi.mock("./admin", () => ({
  resolveAdmin: vi.fn(async () => ({ isSuperAdmin: false, permissions: [] })),
  invalidateAdminContext: vi.fn(),
}));
vi.mock("../common/rate-limit", () => ({
  assertRateLimit: vi.fn(async () => undefined),
  clientIp: () => "127.0.0.1",
}));

import { AuthController } from "./auth.controller";
import { AuthService } from "./auth.service";
import { pickRegisterInput } from "./register-input";
import { config } from "../config/config";
import { hashCode } from "../common/mailer";

interface InviteRow {
  code: string;
  remark: string;
  created_by: string | null;
  disabled: number;
  created_at: number;
  updated_at: number;
}

const inviteRows = new Map<string, InviteRow>();
let verifyRow: Record<string, unknown> | null = null;

/** 建用户那条 INSERT 的参数（最后一列是 invite_code） */
function userInsertParams(): unknown[] | undefined {
  const call = db.exec.mock.calls.find(([sql]) => String(sql).includes("INSERT INTO users"));
  return call?.[1];
}

function inviteRow(code: string, disabled = 0): InviteRow {
  return { code, remark: "", created_by: "u_admin", disabled, created_at: 1, updated_at: 1 };
}

describe("注册时的邀请码", () => {
  let svc: AuthService;
  const originalVerify = config.emailVerifyRequired;

  beforeEach(() => {
    vi.clearAllMocks();
    inviteRows.clear();
    verifyRow = null;
    redisMock.features.clear();
    // 默认按「部署方关了邮箱验证」测：注册只要用户名和密码，用例集中在邀请码上
    config.emailVerifyRequired = false;
    svc = new AuthService();
    db.q1.mockImplementation(async (sql: string, params: unknown[] = []) => {
      if (sql.includes("FROM invite_codes")) return inviteRows.get(String(params[0])) ?? null;
      if (sql.includes("FROM verify_codes")) return verifyRow;
      return null;
    });
  });

  afterEach(() => {
    config.emailVerifyRequired = originalVerify;
  });

  it("不填邀请码：和以前一样，不查邀请码表，账号不带邀请码", async () => {
    const r = await svc.register({ username: "u_noinvite", password: "secret6" });
    expect(r.username).toBe("u_noinvite");
    expect(db.q1.mock.calls.some(([sql]) => String(sql).includes("invite_codes"))).toBe(false);
    const params = userInsertParams();
    expect(params).toBeTruthy();
    expect(params![params!.length - 1]).toBeNull();
  });

  it("填了有效码：小写带空格也认，按大写查、账号里记大写", async () => {
    inviteRows.set("PROMO2026", inviteRow("PROMO2026"));
    await svc.register({ username: "u_invite", password: "secret6", inviteCode: "  promo2026 " });

    const lookup = db.q1.mock.calls.find(([sql]) => String(sql).includes("FROM invite_codes"));
    expect(lookup).toBeTruthy();
    expect((lookup![1] as unknown[])[0]).toBe("PROMO2026");
    expect(userInsertParams()!.at(-1)).toBe("PROMO2026");
  });

  it("邀请码不存在：报「邀请码无效」，不建账号", async () => {
    await expect(
      svc.register({ username: "u_bad", password: "secret6", inviteCode: "NOSUCHCODE" }),
    ).rejects.toThrow("邀请码无效");
    expect(userInsertParams()).toBeUndefined();
  });

  it("邀请码已停用：同样报「邀请码无效」（和不存在不区分），不建账号", async () => {
    inviteRows.set("OLDCODE", inviteRow("OLDCODE", 1));
    await expect(
      svc.register({ username: "u_bad", password: "secret6", inviteCode: "oldcode" }),
    ).rejects.toThrow("邀请码无效");
    expect(userInsertParams()).toBeUndefined();
  });

  it("格式不对的邀请码：报无效，不去查库", async () => {
    await expect(
      svc.register({ username: "u_bad", password: "secret6", inviteCode: "有中文" }),
    ).rejects.toThrow("邀请码无效");
    await expect(
      svc.register({ username: "u_bad", password: "secret6", inviteCode: "A".repeat(33) }),
    ).rejects.toThrow("邀请码无效");
    expect(db.q1.mock.calls.some(([sql]) => String(sql).includes("invite_codes"))).toBe(false);
    expect(userInsertParams()).toBeUndefined();
  });

  it("功能开关关掉：即使码是真的也报无效、不查库（注册界面同时不出这一栏）", async () => {
    redisMock.features.set("inviteCodeEnabled", "false");
    inviteRows.set("PROMO2026", inviteRow("PROMO2026"));
    await expect(
      svc.register({ username: "u_bad", password: "secret6", inviteCode: "PROMO2026" }),
    ).rejects.toThrow("邀请码无效");
    expect(db.q1.mock.calls.some(([sql]) => String(sql).includes("invite_codes"))).toBe(false);
  });

  it("邮箱验证开着：有效邀请码 + 正确验证码才能注册，账号带上邀请码", async () => {
    config.emailVerifyRequired = true;
    inviteRows.set("PROMO2026", inviteRow("PROMO2026"));
    verifyRow = { code_hash: hashCode("new@example.com", "123456"), expires_at: Date.now() + 60_000, attempts: 0 };

    // 邀请码不对时，还没走到验证码那一步就报邀请码无效
    await expect(
      svc.register({ username: "u_v", password: "secret6", email: "new@example.com", emailCode: "123456", inviteCode: "NOPE" }),
    ).rejects.toThrow("邀请码无效");

    const r = await svc.register({
      username: "u_v",
      password: "secret6",
      email: "new@example.com",
      emailCode: "123456",
      inviteCode: "PROMO2026",
    });
    expect(r.username).toBe("u_v");
    expect(userInsertParams()!.at(-1)).toBe("PROMO2026");
  });

  it("对外的 register 没有「跳过邮箱验证码」的入口：请求体里带上也进不来", async () => {
    config.emailVerifyRequired = true;
    await expect(
      svc.register({ username: "u_bypass", password: "secret6", skipEmailVerify: true } as never),
    ).rejects.toThrow("请输入邮箱");
    expect(userInsertParams()).toBeUndefined();
  });
});

describe("注册接口的请求体白名单", () => {
  it("pickRegisterInput：只取注册用的五个字段", () => {
    const picked = pickRegisterInput({
      username: "alice",
      password: "secret6",
      email: "a@b.io",
      emailCode: "123456",
      inviteCode: "promo2026",
      skipEmailVerify: true,
      isSuperAdmin: true,
      roleId: "super_admin",
    });
    expect(picked).toStrictEqual({
      username: "alice",
      password: "secret6",
      email: "a@b.io",
      emailCode: "123456",
      inviteCode: "promo2026",
    });
    expect(Object.keys(picked)).not.toContain("skipEmailVerify");
  });

  it("pickRegisterInput：必填项不是字符串按空串（随后被格式校验拒掉），可选项不是字符串按没填", () => {
    expect(pickRegisterInput({ username: 123, password: ["x"] })).toStrictEqual({
      username: "",
      password: "",
      email: undefined,
      emailCode: undefined,
      inviteCode: undefined,
    });
    expect(pickRegisterInput({ username: "alice", password: "secret6", email: 1, emailCode: null, inviteCode: {} }))
      .toStrictEqual({ username: "alice", password: "secret6", email: undefined, emailCode: undefined, inviteCode: undefined });
    for (const body of [null, undefined, "str", 42]) {
      expect(pickRegisterInput(body).username).toBe("");
      expect(pickRegisterInput(body).password).toBe("");
    }
  });

  it("控制器交给服务层的入参里没有 skipEmailVerify；登录用的是取出来的密码", async () => {
    const register = vi.fn(async (_input: unknown) => ({ id: "u_1", username: "alice" }));
    const login = vi.fn(async () => ({ user: { id: "u_1" }, token: "tok" }));
    const res = { cookie: vi.fn() };
    const ctrl = new AuthController({ register, login } as never);

    await ctrl.register(
      { ip: "127.0.0.1" } as never,
      { username: "alice", password: "secret6", skipEmailVerify: true, isSuperAdmin: true },
      res as never,
    );

    expect(register).toHaveBeenCalledTimes(1);
    expect(register.mock.calls[0][0]).toStrictEqual({
      username: "alice",
      password: "secret6",
      email: undefined,
      emailCode: undefined,
      inviteCode: undefined,
    });
    expect(login).toHaveBeenCalledWith({ account: "alice", password: "secret6" });
    expect(res.cookie).toHaveBeenCalledTimes(1);
  });
});
