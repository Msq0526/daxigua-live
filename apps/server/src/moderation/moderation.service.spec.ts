import { beforeEach, describe, expect, it, vi } from "vitest";
import { ErrorCode } from "@starlive/shared";
import { FakeRedis, makeRedisPipeline } from "../common/__testutils__/fake-redis";

/**
 * 房管名单 / 禁言名单仍在 Redis（高频实时态），用户资料已迁移到 MySQL。
 * 因此这里保留 fake-redis，只把「批量取用户」换成 mock ../common/mysql：
 * 断言从「pipeline 往返数」变为「1 条 IN 查询，与人数无关」。
 */
const holder = vi.hoisted(() => ({ r: null as unknown as FakeRedis }));

const db = vi.hoisted(() => ({
  q: vi.fn(async (_sql: string, _params: unknown[] = []) => [] as unknown[]),
  q1: vi.fn(async (_sql: string, _params: unknown[] = []) => null as unknown),
  exec: vi.fn(async (_sql: string, _params: unknown[] = []) => ({ affectedRows: 1 })),
}));

vi.mock("../common/redis", () => ({
  redis: () => holder.r,
  redisPipeline: <T>(fn: (p: unknown) => void) => makeRedisPipeline(holder.r)<T>(fn as never),
}));

vi.mock("../common/mysql", () => ({ q: db.q, q1: db.q1, exec: db.exec }));

import { ModerationService } from "./moderation.service";

function userRow(id: string, username: string, name?: string, avatarUrl?: string) {
  return {
    id,
    username,
    name: name ?? username,
    email: null,
    password_hash: null,
    avatar_url: avatarUrl ?? null,
    oauth_id: null,
    oauth_name: null,
    banned: 0,
    muted: 0,
    role_id: null,
    is_super_admin: 0,
    created_at: 1_700_000_000_000,
  };
}

describe("ModerationService 批量取用户（Redis 名单 + MySQL IN 查询）", () => {
  let svc: ModerationService;

  beforeEach(() => {
    holder.r = new FakeRedis();
    vi.clearAllMocks();
    db.q.mockResolvedValue([]);
    db.q1.mockResolvedValue(null);
    svc = new ModerationService();
  });

  describe("listModerators", () => {
    it("无房管时返回空，不查用户", async () => {
      const out = await svc.listModerators("r1");
      expect(out).toEqual([]);
      expect(db.q).not.toHaveBeenCalled();
    });

    it("批量取回房管信息，未知用户回退为 id，用户查询为常数", async () => {
      holder.r.seedSet("room:r1:moderators", ["u_1", "u_2", "u_ghost"]);
      db.q.mockResolvedValueOnce([
        userRow("u_1", "a", "Alice", "x"),
        userRow("u_2", "bob"),
      ]);

      const out = await svc.listModerators("r1");

      expect(out).toHaveLength(3);
      expect(out.find((m) => m.id === "u_1")).toMatchObject({ name: "Alice", avatarUrl: "x" });
      expect(out.find((m) => m.id === "u_2")).toMatchObject({ name: "bob" });
      // 未知用户名回退为 id 本身
      expect(out.find((m) => m.id === "u_ghost")).toMatchObject({ name: "u_ghost" });

      // 1 次 smembers + 1 条 IN 查询，与房管人数无关
      expect(holder.r.roundTrips).toBe(1);
      expect(db.q).toHaveBeenCalledTimes(1);
      const [sql, params] = db.q.mock.calls[0];
      expect(String(sql)).toContain("FROM users WHERE id IN (?,?,?)");
      expect(params).toEqual(["u_1", "u_2", "u_ghost"]);
    });
  });

  describe("mutedUsers", () => {
    /** 禁言名单 / 治理日志只给「房主 / 房管 / 有内容治理权限的管理员」看 */
    function mockRoom(ownerId = "u_owner") {
      db.q1.mockImplementation(async (sql: string) =>
        String(sql).includes("FROM rooms")
          ? {
              id: "r1",
              title: "t",
              owner_id: ownerId,
              is_public: 1,
              status: "active",
              room_type: "normal",
              banned: 0,
              record_enabled: 0,
              created_at: 1,
            }
          : null,
      );
    }

    it("过滤过期项，游客展示脱敏名，注册用户一次 IN 查询取名", async () => {
      mockRoom();
      const now = Date.now();
      holder.r.seedHash("room:r1:muted:list", {
        u_1: "0", // 永久禁言
        u_2: String(now + 60_000), // 生效中
        u_3: String(now - 1000), // 已过期，应剔除
        guest_abcd: "0", // 游客
      });
      db.q.mockResolvedValueOnce([userRow("u_1", "alice", "Alice"), userRow("u_2", "bob")]);

      const out = await svc.mutedUsers("r1", "u_owner");

      expect(out.map((o) => o.identity).sort()).toEqual(["guest_abcd", "u_1", "u_2"]);
      expect(out.find((o) => o.identity === "u_1")).toMatchObject({ name: "Alice", expiresAt: 0 });
      expect(out.find((o) => o.identity === "guest_abcd")?.name).toMatch(/^游客_/);

      // 1 次 hgetall + 1 条 IN 查询（且只查未过期、非游客的 u_ 前缀身份）
      expect(holder.r.roundTrips).toBe(1);
      expect(db.q).toHaveBeenCalledTimes(1);
      expect(db.q.mock.calls[0][1]).toEqual(["u_1", "u_2"]);
    });

    it("无禁用项时返回空，不查用户", async () => {
      mockRoom();
      const out = await svc.mutedUsers("r1", "u_owner");
      expect(out).toEqual([]);
      expect(db.q).not.toHaveBeenCalled();
    });

    it("与房间无关的普通用户、未登录 → 403，不去查用户资料；房管可以看", async () => {
      mockRoom();
      await expect(svc.mutedUsers("r1", "u_stranger")).rejects.toMatchObject({ code: ErrorCode.FORBIDDEN });
      await expect(svc.mutedUsers("r1")).rejects.toMatchObject({ code: ErrorCode.FORBIDDEN });
      expect(db.q).not.toHaveBeenCalled();

      holder.r.seedSet("room:r1:moderators", ["u_mod"]);
      const out = await svc.mutedUsers("r1", "u_mod");
      expect(out).toEqual([]);
    });

    it("治理日志（谁禁言了谁）同样只给房主 / 房管 / 治理管理员", async () => {
      mockRoom();
      holder.r.seedList("room:r1:moderation:log", [JSON.stringify({ action: "mute", target: "u_x" })]);
      await expect(svc.moderationLog("r1", "u_stranger")).rejects.toMatchObject({ code: ErrorCode.FORBIDDEN });
      const log = await svc.moderationLog("r1", "u_owner");
      expect(log).toEqual([{ action: "mute", target: "u_x" }]);
    });
  });
});
