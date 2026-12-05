import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * H1/H2/M1/C4/M6 配置安全闸口单测（反复 import config.ts，用 vi.resetModules + env 注入）：
 *   H1: production 无 JWT_SECRET → 启动 throw；dev 无 JWT_SECRET → 兜底 + warn
 *   C4: production 默认不注册 mock 支付网关（未设置 / false 都是关闭，且绝不因此拒绝启动）；
 *       显式 PAYMENT_MOCK_ENABLED=true 才开启（压测 / 联调），并打警告日志
 *   M6: production EMAIL_VERIFY_DEV_BYPASS=true → 强制 false + warn
 *   H2: clientIp 默认不信任 XFF；TRUST_PROXY=true 时从右往左取非可信条目
 *   M1: CORS 决策（config/cors.ts 纯函数）白名单/生产同源/dev 宽松
 *
 * 注意：config.ts 顶部 `import "dotenv/config"` 会在模块加载时把仓库 .env 的值灌进
 * process.env（不覆盖已有键）。因此 env 注入必须在「加载模块之后立即断言」，且对
 * production 闸口用例要把 .env 的安全变量先删干净再导入。
 */
const REAL_ENV = { ...process.env };

/** 清掉继承自 .env 的安全变量（dotenv 每次加载 config.ts 都会重新灌入，这里只删一次即可断言「未显式设置」） */
function sanitizeEnv(): void {
  delete process.env.JWT_SECRET;
  delete process.env.PAYMENT_MOCK_ENABLED;
  delete process.env.EMAIL_VERIFY_DEV_BYPASS;
  delete process.env.TRUST_PROXY;
  delete process.env.CORS_ORIGINS;
}

/** 剥离 dotenv 灌回的 .env 值后再导入 config.ts：模拟「服务器上没有这些 env」，只带用例注入的变量。
 *  真正的差异在 NODE_ENV 本身：dotenv/config 在 config.ts 的模块图里先执行，
 *  若 .env 缺失则 process.env 保持 sanitize 后的干净状态 —— 直接可信。 */
async function importConfig(envPatch: Record<string, string>): Promise<{
  config: typeof import("./config")["config"];
}> {
  vi.resetModules();
  sanitizeEnv();
  Object.assign(process.env, envPatch);
  return import("./config");
}

afterEach(() => {
  process.env = { ...REAL_ENV };
  vi.resetModules();
  vi.restoreAllMocks();
});

describe("H1 JWT_SECRET 启动闸口", () => {
  it("production 无 JWT_SECRET → 模块加载即 throw（拒绝启动）", async () => {
    await expect(importConfig({ NODE_ENV: "production" })).rejects.toThrow(/JWT_SECRET/);
  });

  it("production 显式 JWT_SECRET → 正常加载（不需要任何 mock 相关设置）", async () => {
    const { config } = await importConfig({
      NODE_ENV: "production",
      JWT_SECRET: "a".repeat(32),
    });
    expect(config.jwtSecret).toBe("a".repeat(32));
  });

  it("dev 无 JWT_SECRET → 兜底密钥可用（console.warn）", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { config } = await importConfig({ NODE_ENV: "development" });
    expect(config.jwtSecret).toBeTruthy();
    expect(warn).toHaveBeenCalled();
  });
});

describe("C4 mock 支付网关生产硬禁", () => {
  it("production 未设置 PAYMENT_MOCK_ENABLED → 正常加载，mock 关闭（部署脚本生成的 .env 就是这样）", async () => {
    const { config } = await importConfig({ NODE_ENV: "production", JWT_SECRET: "x".repeat(32) });
    expect(config.paymentMockEnabled).toBe(false);
  });

  it("production PAYMENT_MOCK_ENABLED=false → 正常加载，mock 关闭", async () => {
    const { config } = await importConfig({
      NODE_ENV: "production",
      JWT_SECRET: "x".repeat(32),
      PAYMENT_MOCK_ENABLED: "false",
    });
    expect(config.paymentMockEnabled).toBe(false);
  });

  it("production 显式 PAYMENT_MOCK_ENABLED=true → 开启并打警告日志", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { config } = await importConfig({
      NODE_ENV: "production",
      JWT_SECRET: "x".repeat(32),
      PAYMENT_MOCK_ENABLED: "true",
    });
    expect(config.paymentMockEnabled).toBe(true);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("mock 支付网关"));
  });

  it("dev 默认启用 mock（沙箱联调），显式 false 可关闭", async () => {
    const { config } = await importConfig({ NODE_ENV: "development" });
    expect(config.paymentMockEnabled).toBe(true);
    vi.resetModules();
    sanitizeEnv();
    const off = await importConfig({ NODE_ENV: "development", PAYMENT_MOCK_ENABLED: "false" });
    expect(off.config.paymentMockEnabled).toBe(false);
  });
});

describe("M6 dev bypass 生产强制关闭", () => {
  it("production EMAIL_VERIFY_DEV_BYPASS=true → config.emailVerifyDevBypass=false + warn", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { config } = await importConfig({
      NODE_ENV: "production",
      JWT_SECRET: "x".repeat(32),
      EMAIL_VERIFY_DEV_BYPASS: "true",
    });
    expect(config.emailVerifyDevBypass).toBe(false);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("EMAIL_VERIFY_DEV_BYPASS"));
  });

  it("dev EMAIL_VERIFY_DEV_BYPASS=true → 保持 true", async () => {
    const { config } = await importConfig({ NODE_ENV: "development", EMAIL_VERIFY_DEV_BYPASS: "true" });
    expect(config.emailVerifyDevBypass).toBe(true);
  });
});

describe("H2 clientIp 信任代理开关", () => {
  function reqOf(socketIp: string, xff?: string): Parameters<typeof clientIpUnderTest>[0] {
    return {
      socket: { remoteAddress: socketIp },
      headers: xff === undefined ? {} : { "x-forwarded-for": xff },
    } as never;
  }

  let clientIpUnderTest: typeof import("../common/rate-limit")["clientIp"];

  it("默认（TRUST_PROXY 未设）：只取 socket 远端 IP，伪造 XFF 不生效", async () => {
    await importConfig({ NODE_ENV: "development", TRUST_PROXY: "false" });
    ({ clientIp: clientIpUnderTest } = await import("../common/rate-limit"));
    expect(clientIpUnderTest(reqOf("203.0.113.7", "1.2.3.4"))).toBe("203.0.113.7");
    expect(clientIpUnderTest(reqOf("203.0.113.7", "anything"))).toBe("203.0.113.7");
    expect(clientIpUnderTest(reqOf("::ffff:203.0.113.9"))).toBe("203.0.113.9");
  });

  it("TRUST_PROXY=true：XFF 从右往左第一个非可信（非私有）条目", async () => {
    await importConfig({ NODE_ENV: "development", TRUST_PROXY: "true" });
    ({ clientIp: clientIpUnderTest } = await import("../common/rate-limit"));
    // nginx(10.0.0.2) ← CDN(10.0.0.1) ← client
    expect(clientIpUnderTest(reqOf("10.0.0.2", "1.2.3.4, 10.0.0.1, 10.0.0.2"))).toBe("1.2.3.4");
    // 攻击者注入的公网链：取最右侧非可信条目（私网/回环视为可信代理链）
    expect(clientIpUnderTest(reqOf("10.0.0.2", "9.9.9.9, 1.1.1.1, 10.0.0.2"))).toBe("1.1.1.1");
    // 无 XFF：回落 socket
    expect(clientIpUnderTest(reqOf("10.0.0.2"))).toBe("10.0.0.2");
  });

  it("rateLimit：incr+expire 原子（eval 被调用且键带 rl: 前缀）", async () => {
    await importConfig({ NODE_ENV: "development" });
    const evalFn = vi.fn(async () => 3);
    vi.doMock("../common/redis", () => ({
      redis: () => ({ eval: evalFn }),
    }));
    const { rateLimit } = await import("../common/rate-limit");
    const ok = await rateLimit("login:1.2.3.4", 5, 60);
    expect(ok).toBe(true); // 3 <= 5
    expect(evalFn).toHaveBeenCalledWith(expect.stringContaining("redis.call('incr'"), 1, "rl:login:1.2.3.4", "60");
  });
});

describe("M1 CORS 决策（config/cors.ts）", () => {
  it("配置白名单：白名单内放行，白名单外拒绝，无 origin（同源/ curl）放行", async () => {
    await importConfig({
      NODE_ENV: "development",
      CORS_ORIGINS: "https://a.example.com, https://b.example.com",
    });
    const { buildCorsOptions } = await import("./cors");
    const opts = buildCorsOptions();
    expect(typeof opts.origin).toBe("function");
    const originFn = opts.origin as (o: string | undefined, cb: (e: null, v: boolean) => void) => void;
    const cb = vi.fn();
    originFn("https://a.example.com", cb);
    expect(cb).toHaveBeenCalledWith(null, true);
    const cb2 = vi.fn();
    originFn("https://evil.com", cb2);
    expect(cb2).toHaveBeenCalledWith(null, false);
    const cb3 = vi.fn();
    originFn(undefined, cb3);
    expect(cb3).toHaveBeenCalledWith(null, true);
  });

  it("生产未配置白名单 → same-origin-only（origin:false）", async () => {
    await importConfig({
      NODE_ENV: "production",
      JWT_SECRET: "x".repeat(32),
      PAYMENT_MOCK_ENABLED: "true",
    });
    const { describeCorsDecision, buildCorsOptions } = await import("./cors");
    expect(describeCorsDecision()).toBe("same-origin-only");
    expect(buildCorsOptions().origin).toBe(false);
  });

  it("dev 未配置 → reflect-any（宽松 + warn）", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await importConfig({ NODE_ENV: "development" });
    const { describeCorsDecision, buildCorsOptions } = await import("./cors");
    expect(describeCorsDecision()).toBe("reflect-any");
    expect(buildCorsOptions().origin).toBe(true);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("CORS_ORIGINS"));
  });
});
