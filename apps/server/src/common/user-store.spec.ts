import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * user-store 已迁移到 MySQL：不再有 Redis 往返，直接 mock ./mysql。
 * 断言重点从「pipeline 往返数」变为「SQL 查询次数与参数」——
 * 仍然是「N 个用户 = 1 条 IN 查询」的 N+1 保证。
 */
const db = vi.hoisted(() => ({
  q: vi.fn(async (_sql: string, _params: unknown[] = []) => [] as unknown[]),
  q1: vi.fn(async (_sql: string, _params: unknown[] = []) => null as unknown),
  exec: vi.fn(async (_sql: string, _params: unknown[] = []) => ({ affectedRows: 1 })),
}));

vi.mock("./mysql", () => ({ q: db.q, q1: db.q1, exec: db.exec }));

import { getUsersByIds, getSessionGuard, revokeUserSessions, setUserField } from "./user-store";
import { invalidateCache } from "./cache";
import { eventBus, INTERNAL_EVENTS } from "./event-bus";

/** 构造 users 表原始行（snake_case，数值型 banned/muted 与 BIGINT 字符串） */
function userRow(over: Record<string, unknown> = {}) {
  return {
    id: "u_1",
    username: "alice",
    name: "Alice",
    email: null,
    password_hash: null,
    avatar_url: null,
    oauth_id: null,
    oauth_name: null,
    banned: 0,
    muted: 0,
    role_id: null,
    is_super_admin: 0,
    created_at: 1_700_000_000_000,
    ...over,
  };
}

describe("getUsersByIds（MySQL 批量查询）", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    db.q.mockResolvedValue([]);
    db.q1.mockResolvedValue(null);
    db.exec.mockResolvedValue({ affectedRows: 1 });
  });

  it("空数组直接返回空 Map，且不产生任何查询", async () => {
    const map = await getUsersByIds([]);
    expect(map.size).toBe(0);
    expect(db.q).not.toHaveBeenCalled();
  });

  it("批量取回并按 id 索引，跳过不存在的用户", async () => {
    db.q.mockResolvedValueOnce([
      userRow({ id: "u_1", username: "alice", name: "Alice" }),
      userRow({ id: "u_3", username: "carol", name: "Carol", banned: 1, muted: 1 }),
    ]);

    const map = await getUsersByIds(["u_1", "u_2", "u_3"]);

    expect(map.size).toBe(2);
    // banned/muted 对外仍是字符串 "true"/"false"（上游多处 === "true" 比较）
    expect(map.get("u_1")).toMatchObject({
      id: "u_1",
      username: "alice",
      name: "Alice",
      banned: "false",
      muted: "false",
    });
    expect(map.get("u_2")).toBeUndefined();
    expect(map.get("u_3")).toMatchObject({ username: "carol", banned: "true", muted: "true" });

    // 一条 IN 查询，按传入顺序绑定参数
    expect(db.q).toHaveBeenCalledTimes(1);
    const [sql, params] = db.q.mock.calls[0];
    expect(String(sql)).toMatch(/FROM users WHERE id IN \(\?,\?,\?\)/);
    expect(params).toEqual(["u_1", "u_2", "u_3"]);
  });

  it("N 个用户只需 1 次查询（消除 N+1 的核心保证）", async () => {
    const ids = Array.from({ length: 50 }, (_, i) => `u_${i}`);
    db.q.mockResolvedValueOnce(ids.map((id, i) => userRow({ id, username: `user${i}` })));

    const map = await getUsersByIds(ids);

    expect(map.size).toBe(50);
    expect(db.q).toHaveBeenCalledTimes(1);
    const [sql, params] = db.q.mock.calls[0];
    expect((String(sql).match(/\?/g) ?? []).length).toBe(50);
    expect(params).toEqual(ids);
  });
});

describe("setUserField（字段白名单 + 布尔值转换）", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    db.exec.mockResolvedValue({ affectedRows: 1 });
  });

  it("banned/muted 的 \"true\"/\"false\" 转成 1/0，并写入白名单列名；封禁会顺带吊销登录态", async () => {
    await setUserField("u_1", "banned", "true");
    await setUserField("u_1", "muted", "false");

    expect(db.exec).toHaveBeenCalledTimes(3);

    const [banSql, banParams] = db.exec.mock.calls[0];
    expect(String(banSql)).toContain("UPDATE users SET banned = ?");
    expect(banParams).toEqual([1, expect.any(Number), "u_1"]);

    // 封禁 → 令牌版本 +1：该用户已签发的全部登录态立即失效
    const [revokeSql, revokeParams] = db.exec.mock.calls[1];
    expect(String(revokeSql)).toContain("token_version = token_version + 1");
    expect(revokeParams).toEqual([expect.any(Number), "u_1"]);

    const [muteSql, muteParams] = db.exec.mock.calls[2];
    expect(String(muteSql)).toContain("UPDATE users SET muted = ?");
    expect(muteParams).toEqual([0, expect.any(Number), "u_1"]);
  });

  it("解封 / 禁言 / 解禁 不动登录态；禁用账号、改密码会吊销", async () => {
    await setUserField("u_1", "banned", "false");
    await setUserField("u_1", "muted", "true");
    expect(db.exec).toHaveBeenCalledTimes(2);
    expect(db.exec.mock.calls.some((c) => String(c[0]).includes("token_version"))).toBe(false);

    db.exec.mockClear();
    await setUserField("u_1", "disabled", "true");
    expect(db.exec).toHaveBeenCalledTimes(2);
    expect(String(db.exec.mock.calls[1][0])).toContain("token_version = token_version + 1");

    db.exec.mockClear();
    await setUserField("u_1", "passwordHash", "new-hash");
    expect(db.exec).toHaveBeenCalledTimes(2);
    expect(String(db.exec.mock.calls[1][0])).toContain("token_version = token_version + 1");
  });

  it("revokeUserSessions：版本 +1 并发出内部事件（网关据此断开该用户的全部长连接）", async () => {
    const seen: unknown[] = [];
    eventBus.once(INTERNAL_EVENTS.SESSIONS_REVOKED, (p) => seen.push(p));
    await revokeUserSessions("u_9");
    expect(String(db.exec.mock.calls[0][0])).toContain("token_version = token_version + 1");
    expect(seen).toEqual([{ userId: "u_9" }]);
  });

  it("getSessionGuard：会话快照（版本 / 封禁 / 禁用），账号不存在返回 null", async () => {
    db.q1.mockResolvedValueOnce({ token_version: "3", banned: 1, disabled: 0 } as never);
    await expect(getSessionGuard("u_1")).resolves.toEqual({ tokenVersion: 3, banned: true, disabled: false });
    invalidateCache();
    db.q1.mockResolvedValueOnce(null);
    await expect(getSessionGuard("u_ghost")).resolves.toBeNull();
  });

  it("拒绝白名单之外的字段（不拼进 SQL）", async () => {
    await expect(
      setUserField("u_1", "password_hash; DROP TABLE users", "x"),
    ).rejects.toThrow(/不支持的字段/);
    expect(db.exec).not.toHaveBeenCalled();
  });
});
