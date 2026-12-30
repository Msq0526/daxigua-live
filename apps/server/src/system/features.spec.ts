import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * 公开的功能开关 /system/features：
 *   emailVerifyRequired 决定网页和 App 的注册界面要不要出邮箱和验证码栏，必须跟 .env 的
 *   EMAIL_VERIFY_REQUIRED 一致，且后台的功能开关（Redis）改不了它；
 *   vodEnabled 决定影视页显不显示，默认关（后台「功能开关」可以打开）。
 * 不连真实 Redis / MySQL。
 */
const mocks = vi.hoisted(() => ({
  hgetall: vi.fn(async (): Promise<Record<string, string>> => ({})),
}));

vi.mock("../common/redis", () => ({ redis: () => ({ hgetall: mocks.hgetall }) }));
vi.mock("../common/runtime-config", () => ({ invalidateRuntimeConfig: vi.fn() }));
vi.mock("../common/config-store", () => ({ getBizConfig: vi.fn(), setBizConfig: vi.fn() }));

import { config } from "../config/config";
import { SystemService } from "./system.service";

describe("/system/features 的 emailVerifyRequired", () => {
  const original = config.emailVerifyRequired;

  afterEach(() => {
    config.emailVerifyRequired = original;
    mocks.hgetall.mockReset();
    mocks.hgetall.mockImplementation(async () => ({}));
  });

  it("跟 .env 的 EMAIL_VERIFY_REQUIRED 走", async () => {
    config.emailVerifyRequired = false;
    expect((await new SystemService().getFeatures()).emailVerifyRequired).toBe(false);
    config.emailVerifyRequired = true;
    expect((await new SystemService().getFeatures()).emailVerifyRequired).toBe(true);
  });

  it("后台功能开关（Redis）改不了它；其它开关照常读 Redis", async () => {
    config.emailVerifyRequired = false;
    mocks.hgetall.mockImplementation(async () => ({ emailVerifyRequired: "true", registrationEnabled: "false" }));
    const f = await new SystemService().getFeatures();
    expect(f.emailVerifyRequired).toBe(false);
    expect(f.registrationEnabled).toBe(false);
  });
});

describe("/system/features 的 vodEnabled（影视库开关）", () => {
  afterEach(() => {
    mocks.hgetall.mockReset();
    mocks.hgetall.mockImplementation(async () => ({}));
  });

  it("没设置过 = 关：影视页和公开的影视接口先下架", async () => {
    expect((await new SystemService().getFeatures()).vodEnabled).toBe(false);
  });

  it("后台打开后才对用户开放；值不是 true / 1 的一律按关处理", async () => {
    mocks.hgetall.mockImplementation(async () => ({ vodEnabled: "true" }));
    expect((await new SystemService().getFeatures()).vodEnabled).toBe(true);
    mocks.hgetall.mockImplementation(async () => ({ vodEnabled: "1" }));
    expect((await new SystemService().getFeatures()).vodEnabled).toBe(true);
    mocks.hgetall.mockImplementation(async () => ({ vodEnabled: "yes" }));
    expect((await new SystemService().getFeatures()).vodEnabled).toBe(false);
  });
});

describe("/system/features 的 passwordPolicyEnabled（密码强度策略开关）", () => {
  afterEach(() => {
    mocks.hgetall.mockReset();
    mocks.hgetall.mockImplementation(async () => ({}));
  });

  it("默认关闭（不影响老账号 / 老客户端），后台明确打开才生效", async () => {
    expect((await new SystemService().getFeatures()).passwordPolicyEnabled).toBe(false);
    mocks.hgetall.mockImplementation(async () => ({ passwordPolicyEnabled: "true" }));
    expect((await new SystemService().getFeatures()).passwordPolicyEnabled).toBe(true);
    mocks.hgetall.mockImplementation(async () => ({ passwordPolicyEnabled: "1" }));
    expect((await new SystemService().getFeatures()).passwordPolicyEnabled).toBe(true);
    mocks.hgetall.mockImplementation(async () => ({ passwordPolicyEnabled: "yes" }));
    expect((await new SystemService().getFeatures()).passwordPolicyEnabled).toBe(false);
  });
});

describe("/system/features 的 momentsEnabled（瓜友圈开关）", () => {
  afterEach(() => {
    mocks.hgetall.mockReset();
    mocks.hgetall.mockImplementation(async () => ({}));
  });

  it("默认开放；后台明确关掉（false / 0）才关闭", async () => {
    expect((await new SystemService().getFeatures()).momentsEnabled).toBe(true);
    mocks.hgetall.mockImplementation(async () => ({ momentsEnabled: "false" }));
    expect((await new SystemService().getFeatures()).momentsEnabled).toBe(false);
    mocks.hgetall.mockImplementation(async () => ({ momentsEnabled: "0" }));
    expect((await new SystemService().getFeatures()).momentsEnabled).toBe(false);
    mocks.hgetall.mockImplementation(async () => ({ momentsEnabled: "true" }));
    expect((await new SystemService().getFeatures()).momentsEnabled).toBe(true);
  });
});
