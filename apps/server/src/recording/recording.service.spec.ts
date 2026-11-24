import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * RecordingService 访问控制：
 *   录播列表 / 下载地址只给「房主」或「持有 recordings.* 权限的管理员」；
 *   其他人（含未登录）只能走分享链接（share-create → share-info?token=）。
 * 此前 list / download 完全公开，凭 roomId 就能列出付费房 / 私密房的录像并拿到下载地址。
 */
const redisMock = vi.hoisted(() => ({
  hgetall: vi.fn(async () => ({})),
  zrevrange: vi.fn(async () => [] as string[]),
  smembers: vi.fn(async () => [] as string[]),
}));
vi.mock("../common/redis", () => ({
  redis: () => redisMock,
  redisPipeline: vi.fn(async (fn: (p: unknown) => void) => {
    fn({ hset: vi.fn(), sadd: vi.fn(), srem: vi.fn(), del: vi.fn(), hgetall: vi.fn(async () => ({})), zadd: vi.fn() });
    return [];
  }),
}));

const roomStore = vi.hoisted(() => ({ getRoom: vi.fn() }));
vi.mock("../common/room-store", () => roomStore);

const admin = vi.hoisted(() => ({
  resolveAdmin: vi.fn(async () => ({ isSuperAdmin: false, permissions: [] as string[] })),
}));
vi.mock("../common/admin", () => admin);

vi.mock("../stream/stream.service", () => ({ StreamService: class {} }));

import { ErrorCode } from "@starlive/shared";
import { RecordingService } from "./recording.service";

const ROOM = { id: "room_1", ownerId: "u_owner", streamId: undefined, provider: "selfhosted" };
const REC = "rec_1";

function adminOf(userId: string) {
  if (userId === "u_super") return { isSuperAdmin: true, permissions: ["*"] };
  if (userId === "u_rec_admin") return { isSuperAdmin: false, permissions: ["recordings.*"] };
  if (userId === "u_rooms_admin") return { isSuperAdmin: false, permissions: ["rooms.*"] };
  return { isSuperAdmin: false, permissions: [] };
}

beforeEach(() => {
  vi.clearAllMocks();
  roomStore.getRoom.mockResolvedValue(ROOM);
  redisMock.hgetall.mockResolvedValue({ id: REC, roomId: "room_1", downloadUrl: "https://files/rec_1.mp4" });
  admin.resolveAdmin.mockImplementation(async (id: string) => adminOf(id));
});

const svc = () => new RecordingService({ listRecordings: vi.fn(async () => []) } as never);

describe("RecordingService 录播访问控制", () => {
  it("未登录：不能列目录、不能取下载地址", async () => {
    await expect(svc().list("room_1")).rejects.toMatchObject({ code: ErrorCode.UNAUTHORIZED });
    await expect(svc().download(REC)).rejects.toMatchObject({ code: ErrorCode.UNAUTHORIZED });
  });

  it("与房间无关的普通用户 → 列表 403；下载地址与「不存在」同样返回 404（不泄露 id 是否存在）", async () => {
    await expect(svc().list("room_1", "u_stranger")).rejects.toMatchObject({ code: ErrorCode.FORBIDDEN });
    await expect(svc().download(REC, "u_stranger")).rejects.toMatchObject({
      code: ErrorCode.NOT_FOUND,
      message: "录播不存在",
    });
    // 真不存在的录播，报错与上面一字不差
    redisMock.hgetall.mockResolvedValueOnce({});
    await expect(svc().download("rec_none", "u_stranger")).rejects.toMatchObject({
      code: ErrorCode.NOT_FOUND,
      message: "录播不存在",
    });
  });

  it("只有 rooms.* 权限的管理员也看不了录播（权限键各管各的）", async () => {
    await expect(svc().list("room_1", "u_rooms_admin")).rejects.toMatchObject({ code: ErrorCode.FORBIDDEN });
  });

  it("房主可以列出并取到下载地址", async () => {
    await expect(svc().list("room_1", "u_owner")).resolves.toEqual([]);
    await expect(svc().download(REC, "u_owner")).resolves.toEqual({ url: "https://files/rec_1.mp4" });
  });

  it("持有 recordings.* 的管理员、超管可以访问", async () => {
    await expect(svc().list("room_1", "u_rec_admin")).resolves.toEqual([]);
    await expect(svc().download(REC, "u_rec_admin")).resolves.toEqual({ url: "https://files/rec_1.mp4" });
    await expect(svc().download(REC, "u_super")).resolves.toEqual({ url: "https://files/rec_1.mp4" });
  });

  it("录播不存在 → 404；房间不存在 → 404", async () => {
    redisMock.hgetall.mockResolvedValueOnce({});
    await expect(svc().download("rec_none", "u_owner")).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND });
    roomStore.getRoom.mockResolvedValueOnce(null);
    await expect(svc().list("room_gone", "u_owner")).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND });
  });

  it("对外分享仍可用：分享链接凭随机 token 取下载地址（这是唯一对外的通道）", async () => {
    redisMock.hgetall.mockImplementation(async (key: string) =>
      String(key).includes("share")
        ? { token: "t1", recordingId: REC, roomId: "room_1", expiresAt: "0", permanent: "true" }
        : { id: REC, roomId: "room_1", downloadUrl: "https://files/rec_1.mp4" },
    );
    await expect(svc().shareInfo("t1")).resolves.toMatchObject({ downloadUrl: "https://files/rec_1.mp4", permanent: true });
  });
});
