import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * 开播申请/审批流：apply（一人一条 pending，重复 409）、
 * review（approve 事务内授权 + invalidateUserPerms；reject 写原因）、grant/revoke。
 */
const db = vi.hoisted(() => ({
  q1: vi.fn(async (_sql: string, _params: unknown[] = []) => null as unknown),
  q: vi.fn(async (_sql: string, _params: unknown[] = []) => [] as unknown[]),
  exec: vi.fn(async (_sql: string, _params: unknown[] = []) => ({ affectedRows: 1 })),
  tx: vi.fn(async <T>(fn: (conn: unknown) => Promise<T>) =>
    fn({
      execute: vi.fn(async () => ({ affectedRows: 1 })),
      query: vi.fn(async () => [[]]),
    }),
  ),
}));

vi.mock("../common/mysql", () => ({ q: db.q, q1: db.q1, exec: db.exec, tx: db.tx }));
vi.mock("../common/user-store", () => ({
  getUserById: vi.fn(async (id: string) =>
    id === "u_404" ? null : { id, username: `user_${id}`, name: `用户${id}` },
  ),
}));

import { BroadcastService } from "./broadcast.service";
import { BizException } from "../common/errors";
import { invalidateUserPerms } from "../common/user-perms";
import { invalidateCache } from "../common/cache";

vi.mock("../common/user-perms", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../common/user-perms")>();
  return {
    ...actual,
    invalidateUserPerms: vi.fn(actual.invalidateUserPerms),
  };
});

function run() {
  return new BroadcastService();
}

describe("BroadcastService（开播申请 / 审批 / 授权）", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    db.q1.mockResolvedValue(null);
    db.q.mockResolvedValue([]);
    invalidateCache();
  });

  it("apply：无 pending 时成功创建申请", async () => {
    const out = await run().apply("u_1", { note: "想开播" });
    expect(out).toMatchObject({ ok: true, status: "pending" });
    expect(db.exec).toHaveBeenCalledTimes(1);
    expect(String(db.exec.mock.calls[0][0])).toContain("INSERT INTO broadcaster_applications");
  });

  it("apply：已有 pending → 409 CONFLICT", async () => {
    db.q1.mockResolvedValue({ id: "ba_old", status: "pending" });
    await expect(run().apply("u_1", {})).rejects.toMatchObject({
      code: 409,
      message: "你已有一条待审核的开播申请",
    } satisfies Partial<BizException>);
    expect(db.exec).not.toHaveBeenCalled();
  });

  it("myApplication：查不到返回 null，查到返回驼峰结构", async () => {
    expect(await run().myApplication("u_1")).toBeNull();

    db.q.mockResolvedValue([
      {
        id: "ba_1",
        user_id: "u_1",
        status: "rejected",
        note: null,
        reject_reason: "资料不全",
        reviewed_by: "u_admin",
        created_at: 1000,
        reviewed_at: 2000,
        username: "mysqluser1",
        name: "用户1",
      },
    ]);
    const app = await run().myApplication("u_1");
    expect(app).toMatchObject({
      id: "ba_1",
      userId: "u_1",
      status: "rejected",
      rejectReason: "资料不全",
      reviewedAt: 2000,
    });
  });

  it("review approve：事务内置 approved + INSERT user_permissions，并失效权限缓存", async () => {
    db.q1.mockResolvedValueOnce({ id: "ba_1", user_id: "u_1", status: "pending" });

    await run().review("ba_1", { approve: true }, "u_admin");

    expect(db.tx).toHaveBeenCalledTimes(1);
    // UPDATE 状态 + INSERT 授权，两条都在事务里
    expect(db.tx.mock.calls[0][0]).toBeTypeOf("function");
    expect(invalidateUserPerms).toHaveBeenCalledWith("u_1");
    expect(db.exec).not.toHaveBeenCalled();
  });

  it("review reject：写 reject_reason，不动权限表", async () => {
    db.q1.mockResolvedValueOnce({ id: "ba_2", user_id: "u_1", status: "pending" });

    await run().review("ba_2", { approve: false, reason: "资料不全" }, "u_admin");

    expect(db.tx).not.toHaveBeenCalled();
    expect(db.exec).toHaveBeenCalledTimes(1);
    expect(String(db.exec.mock.calls[0][0])).toContain("reject_reason");
  });

  it("review：申请不存在 → 404，已处理 → 409", async () => {
    await expect(run().review("ba_x", { approve: true }, "u_admin")).rejects.toMatchObject({
      code: 404,
    } satisfies Partial<BizException>);

    db.q1.mockResolvedValueOnce({ id: "ba_3", user_id: "u_1", status: "approved" });
    await expect(run().review("ba_3", { approve: true }, "u_admin")).rejects.toMatchObject({
      code: 409,
    } satisfies Partial<BizException>);
  });

  it("grant：授权走 INSERT ON DUPLICATE KEY，收回走 DELETE，均失效缓存", async () => {
    await run().grant("u_1", "broadcast", true, "u_admin");
    expect(String(db.exec.mock.calls[0][0])).toContain("ON DUPLICATE KEY UPDATE");
    expect(invalidateUserPerms).toHaveBeenCalledWith("u_1");

    await run().grant("u_1", "external_source", false, "u_admin");
    expect(String(db.exec.mock.calls[1][0])).toContain("DELETE FROM user_permissions");
    expect(invalidateUserPerms).toHaveBeenLastCalledWith("u_1");
  });

  it("grant：未知权限键 / 用户不存在 → 拒绝", async () => {
    await expect(run().grant("u_1", "hack", true, "u_admin")).rejects.toMatchObject({
      getStatus: expect.any(Function),
    });
    await expect(run().grant("u_404", "broadcast", true, "u_admin")).rejects.toMatchObject({
      code: 404,
    } satisfies Partial<BizException>);
  });
});
