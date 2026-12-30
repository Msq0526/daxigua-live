import { beforeAll, afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { config } from "../config/config";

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
  if (userId === "u_pv_admin") return { isSuperAdmin: false, permissions: ["moderation.private_call"] };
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

describe("RecordingService 私密通话录像访问控制", () => {
  const oldDir = config.recordingDir;
  let tmpDir = "";
  const PV_REC = {
    id: "pvr_1",
    kind: "pv_call",
    roomId: "room_1",
    userId: "u_caller",
    ownerId: "u_owner",
    fileName: "pv.mp4",
    downloadUrl: "/api/recording/file/pvr_1",
  };

  beforeAll(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dxg-pv-rec-"));
    fs.writeFileSync(path.join(tmpDir, "pv.mp4"), Buffer.from([0, 1, 2]));
    config.recordingDir = tmpDir;
  });

  afterAll(() => {
    config.recordingDir = oldDir;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    redisMock.hgetall.mockResolvedValue(PV_REC);
  });

  it("发起者本人可以取录像文件", async () => {
    const r = await svc().resolveFile("pvr_1", "u_caller");
    expect(r.mime).toBe("video/mp4");
    expect(r.filePath).toBe(path.resolve(tmpDir, "pv.mp4"));
  });

  it("主播（房主）可以取录像文件", async () => {
    await expect(svc().resolveFile("pvr_1", "u_owner")).resolves.toMatchObject({ mime: "video/mp4" });
  });

  it("持有 moderation.private_call 的管理员 / 超管可以取", async () => {
    await expect(svc().resolveFile("pvr_1", "u_pv_admin")).resolves.toMatchObject({ mime: "video/mp4" });
    await expect(svc().resolveFile("pvr_1", "u_super")).resolves.toMatchObject({ mime: "video/mp4" });
  });

  it("只有 recordings.* 权限的管理员、其他用户都按「录播不存在」处理", async () => {
    await expect(svc().resolveFile("pvr_1", "u_rec_admin")).rejects.toMatchObject({
      code: ErrorCode.NOT_FOUND,
      message: "录播不存在",
    });
    await expect(svc().resolveFile("pvr_1", "u_stranger")).rejects.toMatchObject({
      code: ErrorCode.NOT_FOUND,
      message: "录播不存在",
    });
  });

  it("file 字段不能跳出录播目录", async () => {
    redisMock.hgetall.mockResolvedValueOnce({ ...PV_REC, fileName: "../outside.mp4" });
    await expect(svc().resolveFile("pvr_1", "u_caller")).rejects.toMatchObject({
      code: ErrorCode.NOT_FOUND,
      message: "录播不存在",
    });
  });

  it("文件不存在 → 404", async () => {
    redisMock.hgetall.mockResolvedValueOnce({ ...PV_REC, fileName: "gone.mp4" });
    await expect(svc().resolveFile("pvr_1", "u_caller")).rejects.toMatchObject({
      code: ErrorCode.NOT_FOUND,
      message: "录播文件不存在",
    });
  });
});
