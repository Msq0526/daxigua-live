import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * M2 OAuth 开放重定向 + M5 setupAdmin 跳过验证码 单测：
 *   M2: safeRedirectPath 只放行站内相对路径（/ 开头、非 //、非 /\、无控制字符）
 *       外部 URL / 协议相对 URL 一律回落 "/"；oauthAuthorizeUrl 与 oauth-callback 共用
 *   M5: emailVerifyRequired=true 时 setupAdmin 直接创建超管（不要求验证码）
 * mock ./mysql ./redis ./admin ./mailer，不连真实服务。
 */
const db = vi.hoisted(() => ({
  q: vi.fn(async () => [] as Record<string, unknown>[]),
  q1: vi.fn(async (_sql: string, _params: unknown[] = []) => null),
  exec: vi.fn(async (_sql: string, _params: unknown[] = []) => ({ affectedRows: 1 })),
}));

const redisStore = vi.hoisted(() => {
  const m = new Map<string, string>();
  return {
    m,
    redis: () => ({
      hget: async (key: string, field: string) => (key === "system:features" ? m.get(field) ?? null : null),
      hset: async (key: string, field: string, value: string) => {
        if (key === "system:features") m.set(field, value);
        return 1;
      },
      hgetall: async () => ({}),
      get: async (k: string) => m.get(k) ?? null,
      set: async (k: string, v: string) => {
        m.set(k, v);
        return "OK";
      },
      del: async (k: string) => {
        m.delete(k);
        return 1;
      },
    }),
  };
});

vi.mock("../common/mysql", () => db);
vi.mock("../common/redis", () => redisStore);
vi.mock("./admin", () => ({
  resolveAdmin: vi.fn(async () => ({ isSuperAdmin: false, permissions: [] })),
  invalidateAdminContext: vi.fn(),
}));
vi.mock("../common/mailer", () => ({
  emailFormatOk: vi.fn((e: string) => /.+@.+\..+/.test(e)),
  genCode: vi.fn(() => "123456"),
  hashCode: vi.fn(() => "h"),
  mailerReady: vi.fn(() => true),
  sendVerifyCode: vi.fn(async () => undefined),
}));

import { AuthService } from "./auth.service";

describe("首装向导判定（needsSetup）", () => {
  let svc: AuthService;

  beforeEach(() => {
    vi.clearAllMocks();
    redisStore.m.clear();
    svc = new AuthService();
  });

  it("库里没有任何超管 → 需要初始化", async () => {
    db.q1.mockImplementation(async (sql: string) => (String(sql).includes("COUNT(*) AS n FROM users") ? { n: 0 } : null));
    expect(await svc.needsSetup()).toBe(true);
  });

  it("只有同步机器人是超管（全新部署的常态）→ 仍然需要初始化，不写 setup_done", async () => {
    db.q1.mockImplementation(async (sql: string) => (String(sql).includes("COUNT(*) AS n FROM users") ? { n: 1 } : null));
    db.q.mockImplementation(async (sql: string) => (String(sql).includes("NOT IN") ? [] : []));
    expect(await svc.needsSetup()).toBe(true);
    expect(redisStore.m.get("system:setup_done")).toBeUndefined();
  });

  it("已经有真人超管 → 不需要初始化，并标记 setup_done", async () => {
    db.q1.mockImplementation(async (sql: string) => (String(sql).includes("COUNT(*) AS n FROM users") ? { n: 2 } : null));
    db.q.mockImplementation(async (sql: string, params: unknown[] = []) => {
      expect(String(sql)).toContain("NOT IN");
      expect(params[0]).toEqual(["u_sync_bot_1"]);
      return [{ id: "u_human_admin" }];
    });
    expect(await svc.needsSetup()).toBe(false);
    expect(redisStore.m.get("system:setup_done")).toBe("1");
  });
});

describe("M2 OAuth redirect 白名单", () => {
  let svc: AuthService;
  beforeEach(() => {
    vi.clearAllMocks();
    svc = new AuthService();
  });

  it("oauthAuthorizeUrl：站内路径原样进 state（URLSearchParams 会再编码一层）", async () => {
    const { getOAuthConfig } = await import("../common/runtime-config");
    vi.spyOn(await import("../common/runtime-config"), "getOAuthConfig").mockResolvedValue({
      providerName: "OAuth",
      clientId: "cid",
      clientSecret: "sec",
      redirectUri: "http://x/cb",
      authUrl: "https://idp.example.com/authorize",
      tokenUrl: "https://idp.example.com/token",
      userInfoUrl: "https://idp.example.com/me",
    });
    void getOAuthConfig;
    const url = await svc.oauthAuthorizeUrl("/profile?tab=1");
    // state = encodeURIComponent("/profile?tab=1") → "%2Fprofile%3Ftab%3D1"，再被 URLSearchParams 编码一次
    expect(url).toContain("state=" + encodeURIComponent(encodeURIComponent("/profile?tab=1")));
  });

  it.each([
    "https://evil.com",
    "http://evil.com/phish",
    "//evil.com",
    "/\\evil.com",
    "javascript:alert(1)",
  ])("oauthAuthorizeUrl：危险 redirect=%s → 回落 /", async (bad) => {
    vi.spyOn(await import("../common/runtime-config"), "getOAuthConfig").mockResolvedValue({
      providerName: "OAuth",
      clientId: "cid",
      clientSecret: "sec",
      redirectUri: "http://x/cb",
      authUrl: "https://idp.example.com/authorize",
      tokenUrl: "https://idp.example.com/token",
      userInfoUrl: "https://idp.example.com/me",
    });
    const url = await svc.oauthAuthorizeUrl(bad);
    expect(url).toContain("state=" + encodeURIComponent(encodeURIComponent("/")));
  });

  it("safeOAuthRedirect（oauth-callback 用）：合法站内路径保留，外部 URL 回落 /", () => {
    expect(svc.safeOAuthRedirect(encodeURIComponent("/recharge"))).toBe("/recharge");
    expect(svc.safeOAuthRedirect(encodeURIComponent("//evil.com"))).toBe("/");
    expect(svc.safeOAuthRedirect(encodeURIComponent("https://evil.com"))).toBe("/");
    expect(svc.safeOAuthRedirect("")).toBe("/");
    expect(svc.safeOAuthRedirect(encodeURIComponent("/\\evil.com"))).toBe("/");
    // 反斜杠变体（浏览器把 \ 当 /）：`/x\evil.com` 替换后是 /x/evil.com（站内单路径），
    // 不会形成 // 协议相对 URL → 白名单放行为站内路径（无开放重定向风险）；
    // 真正危险的 `/\evil.com` 与 `//evil.com` 已在上方用例验证回落 /
    expect(svc.safeOAuthRedirect(encodeURIComponent("/x\\evil.com"))).toBe("/x\\evil.com");
    expect(svc.safeOAuthRedirect(encodeURIComponent("/normal/path"))).toBe("/normal/path");
  });
});

describe("M5 setupAdmin 跳过邮箱验证", () => {
  let svc: AuthService;

  beforeEach(() => {
    vi.clearAllMocks();
    redisStore.m.clear();
    svc = new AuthService();
  });

  it(
    "emailVerifyRequired=true 时 setupAdmin 不要求验证码（首装不死锁）",
    async () => {
      // needsSetup: adminUserIds 空 + setup_done 未标记 + users 无超管（db.q1 → null）
      db.q1.mockImplementation(async (sql: string) => {
      if (String(sql).includes("COUNT(*) AS n FROM users")) return { n: 0 };
      if (String(sql).includes("FROM users WHERE username")) return null; // 用户名未占用
      if (String(sql).includes("verify_codes")) return null;
      return null;
    });
    // bcrypt compare 需要 password_hash 与明文匹配——register 里 bcrypt.hash 真实执行，
    // 这里捕获 register 写入的真实哈希，login 阶段按用户名查回同一行
    let capturedHash = "";
    let createdId = "";
    db.exec.mockImplementation(async (sql: string, params: unknown[] = []) => {
      const s = String(sql);
      if (s.includes("INSERT INTO users")) {
        createdId = String(params[0]);
        // createUser 的参数顺序：id, username, name, email, passwordHash, now（以实际 SQL 为准，宽松匹配 40-60 位 $2 开头串）
        const hash = (params as unknown[]).find((p) => typeof p === "string" && p.startsWith("$2"));
        if (hash) capturedHash = String(hash);
        return { affectedRows: 1 };
      }
      return { affectedRows: 1 };
    });
    db.q1.mockImplementation(async (sql: string, params: unknown[] = []) => {
      const s = String(sql);
      if (s.includes("COUNT(*) AS n FROM users")) return { n: 0 };
      if (s.includes("FROM users WHERE username")) {
        // login 阶段：按用户名查回刚创建的行
        if (createdId && String(params[0]) === "rootadmin") {
          return {
            id: createdId,
            username: "rootadmin",
            name: "rootadmin",
            email: null,
            password_hash: capturedHash,
            banned: 0,
            muted: 0,
            disabled: 0,
            role_id: "super_admin",
            is_super_admin: 1,
            created_at: Date.now(),
          };
        }
        return null;
      }
      return null;
    });
    // bcrypt compare 需要 password_hash 与明文匹配——bcrypt.hash 在 register 内真实执行，
    // login 时 compare(明文, hash)。bcryptjs 未 mock，真实计算可用。
    const r = await svc.setupAdmin({ username: "rootadmin", password: "secret6", email: "root@example.com" });
    expect(r.user.username).toBe("rootadmin");
    expect(r.token).toBeTruthy();
    // 验证码校验未触发：没有任何 verify_codes 查询被用于校验流程
    const verifyQueries = db.q1.mock.calls.filter(([s]) => String(s).includes("verify_codes"));
    expect(verifyQueries).toHaveLength(0);
    // 并发跑时该用例含真实 bcrypt 计算（≈5s），放宽超时防全局 5s 误报
  }, 20_000);

  it("系统已完成初始化 → setupAdmin 拒绝（403）", async () => {
    redisStore.m.set("system:setup_done", "1");
    await expect(
      svc.setupAdmin({ username: "x", password: "secret6", email: "x@example.com" }),
    ).rejects.toMatchObject({ code: 403 });
  });
});
