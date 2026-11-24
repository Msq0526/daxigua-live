import { describe, expect, it, vi } from "vitest";

/**
 * ExternalController 的管理员闸口（全量源列表 / 他人房间的源列表）。
 * 这里 mock 成 resolveAdmin 的真实形态（非管理员也是对象），isAdminUser 走真实的 hasAdminAccess——
 * 旧实现 `if (!admin)` 在该形态下对任何登录用户恒为真。
 */
vi.mock("../common/admin", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../common/admin")>();
  const ctxOf = (userId: string) =>
    userId === "u_admin"
      ? { isSuperAdmin: false, permissions: ["rooms.*"] }
      : { isSuperAdmin: false, permissions: [] as string[] };
  return {
    ...actual,
    resolveAdmin: vi.fn(async (userId: string) => ctxOf(userId)),
    isAdminUser: vi.fn(async (userId: string) => actual.hasAdminAccess(ctxOf(userId))),
  };
});

vi.mock("../common/room-store", () => ({
  getRoom: vi.fn(async () => ({ id: "room_1", ownerId: "owner_1" })),
}));

import { ErrorCode } from "@starlive/shared";
import { getRoom } from "../common/room-store";
import { ExternalController } from "./external.controller";

const ext = {
  listAll: vi.fn(async () => [{ id: "src_1" }]),
  list: vi.fn(async () => [{ id: "src_1" }]),
};
const ctrl = new ExternalController(ext as never, {} as never);
const reqOf = (sub: string) => ({ user: { sub } }) as never;

describe("ExternalController 管理员闸口", () => {
  it("全量源列表：普通用户 403 且不触达数据层；管理员放行", async () => {
    ext.listAll.mockClear();
    await expect(ctrl.listAll(reqOf("u_rando"))).rejects.toMatchObject({
      code: ErrorCode.FORBIDDEN,
      message: "仅管理员可执行该操作",
    });
    expect(ext.listAll).not.toHaveBeenCalled();
    await expect(ctrl.listAll(reqOf("u_admin"))).resolves.toEqual([{ id: "src_1" }]);
  });

  it("房间源列表：房主可看自己的；他人房间普通用户 403、管理员放行", async () => {
    await expect(ctrl.listByRoom(reqOf("owner_1"), "room_1")).resolves.toEqual([{ id: "src_1" }]);
    await expect(ctrl.listByRoom(reqOf("u_rando"), "room_1")).rejects.toMatchObject({
      code: ErrorCode.FORBIDDEN,
    });
    await expect(ctrl.listByRoom(reqOf("u_admin"), "room_1")).resolves.toEqual([{ id: "src_1" }]);
  });

  it("房间不存在 → 404", async () => {
    vi.mocked(getRoom).mockResolvedValueOnce(null as never);
    await expect(ctrl.listByRoom(reqOf("u_admin"), "room_missing")).rejects.toMatchObject({
      code: ErrorCode.NOT_FOUND,
    });
  });
});
