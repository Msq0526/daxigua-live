import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * 短链跳转（跳跳猫）后台入口地址的拼法：
 *   - 没配 JUMP_ADMIN_DOMAIN / JUMP_ADMIN_URL → 空串（后台不显示菜单）
 *   - 配了域名：有 DOMAINS 走 https（非 443 端口带上端口），纯 HTTP 走 http
 *   - JUMP_ADMIN_URL 显式配置优先，原样返回
 */
const REAL_ENV = { ...process.env };
const KEYS = ["JUMP_ADMIN_URL", "JUMP_ADMIN_DOMAIN", "DOMAINS", "HTTPS_PORT", "HTTP_PORT"];

async function importConfig(envPatch: Record<string, string>): Promise<typeof import("./config")["config"]> {
  vi.resetModules();
  for (const k of KEYS) delete process.env[k];
  Object.assign(process.env, { NODE_ENV: "development", JWT_SECRET: "x".repeat(32), ...envPatch });
  return (await import("./config")).config;
}

afterEach(() => {
  process.env = { ...REAL_ENV };
  vi.resetModules();
});

describe("jumpAdminUrl", () => {
  it("未配置后台域名 / 地址 → 空串", async () => {
    expect((await importConfig({})).jumpAdminUrl).toBe("");
  });

  it("配了 JUMP_ADMIN_DOMAIN 且站点走 HTTPS → https://域名/admin（非 443 端口带上端口）", async () => {
    const c1 = await importConfig({ DOMAINS: "live.example.com", JUMP_ADMIN_DOMAIN: "jump.example.com" });
    expect(c1.jumpAdminUrl).toBe("https://jump.example.com/admin");
    const c2 = await importConfig({
      DOMAINS: "live.example.com",
      JUMP_ADMIN_DOMAIN: "jump.example.com",
      HTTPS_PORT: "8443",
    });
    expect(c2.jumpAdminUrl).toBe("https://jump.example.com:8443/admin");
  });

  it("纯 HTTP 部署 → http://域名(:HTTP_PORT)/admin", async () => {
    const c = await importConfig({ JUMP_ADMIN_DOMAIN: "jump.example.com", HTTP_PORT: "8080" });
    expect(c.jumpAdminUrl).toBe("http://jump.example.com:8080/admin");
  });

  it("JUMP_ADMIN_URL 显式配置优先；域名里的协议 / 路径 / 端口会清洗掉", async () => {
    const c1 = await importConfig({ JUMP_ADMIN_URL: "https://jump.example.com/admin/" });
    expect(c1.jumpAdminUrl).toBe("https://jump.example.com/admin/");
    const c2 = await importConfig({
      DOMAINS: "live.example.com",
      JUMP_ADMIN_DOMAIN: "https://Jump.Example.com:9443/x",
    });
    expect(c2.jumpAdminUrl).toBe("https://jump.example.com/admin");
  });
});
