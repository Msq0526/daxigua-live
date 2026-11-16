import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * 注册邮箱验证码单测（mock ./mysql 与 ./mailer，不连真实数据库 / 不发真实邮件）：
 *   - 验证码 hash 匹配（hashCode 确定性）
 *   - 过期拒绝 / 错误 5 次锁定
 *   - 未验证（无码、无记录）注册被拒
 *   - 正确验证码注册成功并消费（删除）验证行
 *   - 同邮箱 60s 限发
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

vi.mock("../common/mysql", () => db);
vi.mock("../common/mailer", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../common/mailer")>();
  return { ...actual, sendVerifyCode: vi.fn(async () => undefined), mailerReady: vi.fn(async () => true) };
});
// 注册成功后 login() 走 resolveAdmin → admin.ts → cache.ts → redis；mock 掉避免依赖真实 Redis
vi.mock("./admin", () => ({
  resolveAdmin: vi.fn(async () => ({ isSuperAdmin: false, permissions: [] })),
  invalidateAdminContext: vi.fn(),
}));

import { AuthService } from "./auth.service";
import { hashCode } from "../common/mailer";

describe("注册邮箱验证码", () => {
  let svc: AuthService;
  let email: string;

  beforeEach(() => {
    vi.clearAllMocks();
    db.store.clear();
    svc = new AuthService();
    email = "tester@example.com";
  });

  it("hashCode 对同一 email+code 稳定且区分大小写邮箱盐", async () => {
    const h1 = hashCode(email, "123456");
    expect(h1).toBe(hashCode(email, "123456"));
    expect(h1).not.toBe(hashCode("other@example.com", "123456"));
    expect(h1).not.toBe(hashCode(email, "123457"));
  });

  it("发码：写入 verify_codes（60s 内重复发被拒）", async () => {
    let now = 1_000_000_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);

    const sentMail = (sql: string): boolean => sql.includes("INSERT INTO verify_codes");
    db.exec.mockImplementation(async (sql: string, params: unknown[] = []) => {
      if (sentMail(sql)) {
        const [em, hash, expiresAt, createdAt] = params as [string, string, number, number];
        db.store.set(em, { code_hash: hash, expires_at: expiresAt, attempts: 0, created_at: createdAt });
        return { affectedRows: 1 };
      }
      return { affectedRows: 1 };
    });
    db.q1.mockImplementation(async (sql: string, params: unknown[] = []) => {
      if (sql.includes("FROM verify_codes")) {
        const [em] = params as [string];
        return db.store.get(em) ?? null;
      }
      return null;
    });

    await svc.sendEmailCode(email);
    const row = db.store.get(email) as { code_hash: string; created_at: number };
    expect(String(row.code_hash)).toHaveLength(64);

    // 60s 内再发 → 429
    now += 30_000;
    await expect(svc.sendEmailCode(email)).rejects.toMatchObject({ code: 4001 });

    // 超过 60s → 可再发（覆盖），attempts 重置
    now += 61_000;
    const r2 = await svc.sendEmailCode(email);
    expect(r2.ok).toBe(true);
    expect(r2.expireMinutes).toBeGreaterThan(0);

    vi.spyOn(Date, "now").mockRestore();
  });

  it("未带验证码注册被拒：请先获取邮箱验证码", async () => {
    db.q1.mockImplementation(async () => null);
    await expect(
      svc.register({ username: "newuser", password: "secret6", email, emailCode: "" }),
    ).rejects.toMatchObject({ code: 2002 });
  });

  it("无验证记录注册被拒", async () => {
    db.q1.mockImplementation(async () => null);
    await expect(
      svc.register({ username: "newuser", password: "secret6", email, emailCode: "999999" }),
    ).rejects.toThrow("请先获取邮箱验证码");
  });

  it("错码 5 次后锁定：验证码错误次数过多", async () => {
    const code = "111111";
    db.exec.mockImplementation(async (sql: string, params: unknown[] = []) => {
      if (sql.includes("UPDATE verify_codes SET attempts")) {
        const [em] = params as [string];
        const row = db.store.get(em) as { attempts: number };
        row.attempts += 1;
        return { affectedRows: 1 };
      }
      return { affectedRows: 1 };
    });
    db.q1.mockImplementation(async (sql: string, params: unknown[] = []) => {
      if (sql.includes("FROM verify_codes")) {
        const [em] = params as [string];
        const row = db.store.get(em);
        return row ?? null;
      }
      return null;
    });
    db.store.set(email, {
      code_hash: hashCode(email, code),
      expires_at: Date.now() + 600_000,
      attempts: 0,
      created_at: Date.now(),
    });

    for (let i = 0; i < 5; i++) {
      await expect(
        svc.register({ username: "newuser", password: "secret6", email, emailCode: "000000" }),
      ).rejects.toThrow("验证码错误");
    }
    // 第 6 次尝试 → 已锁定
    await expect(
      svc.register({ username: "newuser", password: "secret6", email, emailCode: code }),
    ).rejects.toThrow("验证码错误次数过多");
  });

  it("过期验证码拒绝", async () => {
    db.q1.mockImplementation(async (sql: string, params: unknown[] = []) => {
      if (sql.includes("FROM verify_codes")) {
        const [em] = params as [string];
        return (
          db.store.get(em) ?? {
            code_hash: hashCode(em, "123456"),
            expires_at: Date.now() - 1000,
            attempts: 0,
          }
        );
      }
      return null;
    });
    await expect(
      svc.register({ username: "newuser", password: "secret6", email, emailCode: "123456" }),
    ).rejects.toThrow("验证码已过期");
  });

  it("正确验证码注册成功，且验证行被消费（删除）", async () => {
    const code = "654321";
    db.store.set(email, {
      code_hash: hashCode(email, code),
      expires_at: Date.now() + 600_000,
      attempts: 2,
      created_at: Date.now(),
    });
    db.q1.mockImplementation(async (sql: string, params: unknown[] = []) => {
      if (sql.includes("FROM verify_codes")) {
        const [em] = params as [string];
        return db.store.get(em) ?? null;
      }
      if (sql.includes("FROM users WHERE username")) return null;
      return null;
    });
    const r = await svc.register({ username: "newuser", password: "secret6", email, emailCode: code });
    expect(r.username).toBe("newuser");
    const del = db.exec.mock.calls.find(([sql]) => (sql as string).includes("DELETE FROM verify_codes"));
    expect(del).toBeTruthy();
    expect((del![1] as unknown[])[0]).toBe(email);
  });
});
