import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * 公开的功能开关 /system/features 里的 emailVerifyRequired：
 * 它决定网页和 App 的注册界面要不要出邮箱和验证码栏，必须跟 .env 的 EMAIL_VERIFY_REQUIRED 一致，
 * 且后台的功能开关（Redis）改不了它。不连真实 Redis / MySQL。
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
