import { beforeEach, describe, expect, it, vi } from "vitest";
import { ErrorCode, Keys } from "@starlive/shared";
import { FakeRedis, makeRedisPipeline } from "./__testutils__/fake-redis";

/**
 * 进房准入（被踢出的在时限内不能再进，被拉黑的永远不能进）和「谁有房管权力」的统一判定。
 * /room/get、观看心跳、WebSocket 进房三处都靠这一份判定。
 */
const holder = vi.hoisted(() => ({ r: null as unknown as FakeRedis }));
const mocks = vi.hoisted(() => ({
  resolveAdmin: vi.fn(),
  getRoom: vi.fn(),
}));

vi.mock("./redis", () => ({
  redis: () => holder.r,
  redisPipeline: <T>(fn: (p: unknown) => void) => makeRedisPipeline(holder.r)<T>(fn as never),
}));
vi.mock("./admin", async (orig) => ({
  ...(await orig<typeof import("./admin")>()),
  resolveAdmin: mocks.resolveAdmin,
}));
vi.mock("./room-store", () => ({ getRoom: mocks.getRoom }));

import { assertRoomEntry, requireRoomAuthority, roomAuthority, roomEntryDenial } from "./room-authority";

const R = "room_1";

beforeEach(() => {
  holder.r = new FakeRedis();
  vi.clearAllMocks();
  mocks.resolveAdmin.mockResolvedValue({ isSuperAdmin: false, permissions: [] });
  mocks.getRoom.mockResolvedValue({ id: R, ownerId: "u_owner", roomType: "normal" });
});

describe("进房准入", () => {
  it("没被踢、没被拉黑：放行；没有身份（匿名请求）不拦", async () => {
    await expect(assertRoomEntry(R, { userId: "u_1" })).resolves.toBeUndefined();
    await expect(assertRoomEntry(R, { guestId: "g_1" })).resolves.toBeUndefined();
    await expect(assertRoomEntry(R, {})).resolves.toBeUndefined();
    expect(await roomEntryDenial(R, { userId: "u_1" })).toBeNull();
  });

  it("被拉黑：永远不能进这个直播间（提示是拉黑，不是踢出）", async () => {
    holder.r.seedSet(Keys.roomBlacklist(R), ["u_bad"]);
    await expect(assertRoomEntry(R, { userId: "u_bad" })).rejects.toMatchObject({
      code: ErrorCode.ROOM_BLACKLISTED,
      message: "你已被房主拉黑，无法进入这个直播间",
      status: 403,
    });
    expect(await roomEntryDenial(R, { userId: "u_bad" })).toBe("blacklisted");
    // 永久：没有有效期
    expect(await holder.r.ttl(Keys.roomBlacklist(R))).toBe(-1);
  });

  it("被踢出：一段时间内不能进，提示还差几分钟；到期自动放行", async () => {
    await holder.r.set(Keys.roomKicked(R, "u_k"), "1", "EX", 600);
    const denied = await assertRoomEntry(R, { userId: "u_k" }).catch((e: unknown) => e as { code: number; message: string });
    expect(denied).toMatchObject({ code: ErrorCode.ROOM_KICKED, message: "你已被踢出直播间，10 分钟后才能再进" });
    expect(await roomEntryDenial(R, { userId: "u_k" })).toBe("kicked");

    holder.r.advanceSeconds(540); // 还剩 1 分钟
    await expect(assertRoomEntry(R, { userId: "u_k" })).rejects.toMatchObject({
      message: "你已被踢出直播间，1 分钟后才能再进",
    });

    holder.r.advanceSeconds(61); // 到期了
    await expect(assertRoomEntry(R, { userId: "u_k" })).resolves.toBeUndefined();
  });

  it("用户身份和游客身份分开算；别的房间不受影响", async () => {
    holder.r.seedSet(Keys.roomBlacklist(R), ["g_bad"]);
    await holder.r.set(Keys.roomKicked(R, "u_k"), "1", "EX", 600);
    await expect(assertRoomEntry(R, { guestId: "g_bad" })).rejects.toMatchObject({ code: ErrorCode.ROOM_BLACKLISTED });
    // 登录用户按用户身份算（身上带着游客 ID 也不看）：他被踢过，但没被拉黑
    await expect(assertRoomEntry(R, { userId: "u_k", guestId: "g_bad" })).rejects.toMatchObject({
      code: ErrorCode.ROOM_KICKED,
    });
    await expect(assertRoomEntry("room_other", { userId: "u_k" })).resolves.toBeUndefined();
    await expect(assertRoomEntry("room_other", { guestId: "g_bad" })).resolves.toBeUndefined();
  });

  it("同时被踢出和拉黑：按拉黑说（更严重的那条）", async () => {
    holder.r.seedSet(Keys.roomBlacklist(R), ["u_both"]);
    await holder.r.set(Keys.roomKicked(R, "u_both"), "1", "EX", 600);
    await expect(assertRoomEntry(R, { userId: "u_both" })).rejects.toMatchObject({ code: ErrorCode.ROOM_BLACKLISTED });
    expect(await roomEntryDenial(R, { userId: "u_both" })).toBe("blacklisted");
  });
});

describe("roomAuthority：这个人在这个直播间里有没有房管权力", () => {
  it("房主 > 房主任命的房管 > 管理员（超管 / 内容治理全权 / 「房管」权限点）；其它人没有", async () => {
    expect(await roomAuthority(R, "u_owner", "u_owner")).toBe("owner");
    holder.r.seedSet(Keys.roomModerators(R), ["u_mod", "u_owner"]);
    expect(await roomAuthority(R, "u_owner", "u_mod")).toBe("moderator");
    expect(await roomAuthority(R, "u_owner", "u_owner")).toBe("owner"); // 房主自己也在名单里时仍是房主

    mocks.resolveAdmin.mockResolvedValue({ isSuperAdmin: true, permissions: [] });
    expect(await roomAuthority(R, "u_owner", "u_root")).toBe("admin");
    mocks.resolveAdmin.mockResolvedValue({ isSuperAdmin: false, permissions: ["users.ban", "moderation.*"] });
    expect(await roomAuthority(R, "u_owner", "u_ops")).toBe("admin");
    mocks.resolveAdmin.mockResolvedValue({ isSuperAdmin: false, permissions: ["*"] });
    expect(await roomAuthority(R, "u_owner", "u_star")).toBe("admin");
    mocks.resolveAdmin.mockResolvedValue({ isSuperAdmin: false, permissions: ["moderation.room"] });
    expect(await roomAuthority(R, "u_owner", "u_rm")).toBe("roommod");
    // 只有别的后台权限（比如用户管理）不算房管权力
    mocks.resolveAdmin.mockResolvedValue({ isSuperAdmin: false, permissions: ["users.ban"] });
    expect(await roomAuthority(R, "u_owner", "u_onlyusers")).toBeNull();

    mocks.resolveAdmin.mockResolvedValue({ isSuperAdmin: false, permissions: [] });
    expect(await roomAuthority(R, "u_owner", "u_stranger")).toBeNull();
    expect(await roomAuthority(R, "u_owner", undefined)).toBeNull();
  });

  it("导入的直播间仅可观看：谁都没有房管权力", async () => {
    holder.r.seedSet(Keys.roomModerators(R), ["u_mod"]);
    mocks.resolveAdmin.mockResolvedValue({ isSuperAdmin: true, permissions: [] });
    expect(await roomAuthority(R, "u_owner", "u_mod", "redirect")).toBeNull();
    expect(await roomAuthority(R, "u_owner", "u_owner", "redirect")).toBeNull();
    expect(await roomAuthority(R, "u_owner", "u_root", "redirect")).toBeNull();
  });

  it("后台信息一时查不到：按没有权力处理（不会把人拦住以外的事弄错）", async () => {
    mocks.resolveAdmin.mockRejectedValue(new Error("db down"));
    expect(await roomAuthority(R, "u_owner", "u_root")).toBeNull();
    // 房主和房主任命的房管不依赖后台信息，照旧有效
    expect(await roomAuthority(R, "u_owner", "u_owner")).toBe("owner");
  });
});

describe("requireRoomAuthority：要有房管权力才能继续", () => {
  it("有权力：返回是哪一种 + 房间信息", async () => {
    const out = await requireRoomAuthority(R, "u_owner");
    expect(out).toMatchObject({ authority: "owner", room: { id: R, ownerId: "u_owner" } });
  });

  it("房间不存在 → 404；导入的直播间 → 403；没有权力 → 403", async () => {
    mocks.getRoom.mockResolvedValue(null);
    await expect(requireRoomAuthority("ghost", "u_owner")).rejects.toMatchObject({
      code: ErrorCode.NOT_FOUND,
      status: 404,
    });
    mocks.getRoom.mockResolvedValue({ id: "imp", ownerId: "u_owner", roomType: "redirect" });
    await expect(requireRoomAuthority("imp", "u_owner")).rejects.toMatchObject({
      code: ErrorCode.FORBIDDEN,
      message: "该直播间仅可观看，没有需要管理的内容",
    });
    mocks.getRoom.mockResolvedValue({ id: R, ownerId: "u_owner", roomType: "normal" });
    mocks.getRoom.mockResolvedValue({ id: R, ownerId: "u_owner", roomType: "normal" });
    await expect(requireRoomAuthority(R, "u_stranger")).rejects.toMatchObject({
      code: ErrorCode.FORBIDDEN,
      message: "你在这个直播间没有管理权限",
    });
  });
});
