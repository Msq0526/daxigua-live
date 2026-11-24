import { beforeEach, describe, expect, it, vi } from "vitest";
import { ErrorCode } from "@starlive/shared";

/**
 * 外部直播源（直链内容合并页）update/remove 单测：
 * - update：改名称→房间标题、改地址→kill 旧拉流+重写源行、pulling 才重启、非法地址拒绝
 * - remove：kill ffmpeg + 删 redirect 房间 + 删源行
 * - 非创建者/非管理员 403
 * external-store / room-store / admin 全部 mock，不连真实 MySQL/Redis/MediaMTX。
 */
const store = vi.hoisted(() => ({
  getExternalSource: vi.fn(),
  updateExternalSource: vi.fn(),
  deleteExternalSource: vi.fn(async () => true),
  setExternalSourceStatus: vi.fn(async () => undefined),
  listAllExternalSources: vi.fn(async () => []),
  listExternalSources: vi.fn(async () => []),
  createExternalSource: vi.fn(),
  resetPullingToStopped: vi.fn(async () => []),
}));
vi.mock("./external-store", () => store);

const roomStore = vi.hoisted(() => ({
  getRoom: vi.fn(async () => ({ id: "room_1", title: "T", status: "active" })),
  setRoomStatus: vi.fn(async () => undefined),
  setRoomField: vi.fn(async () => undefined),
  deleteRoom: vi.fn(async () => undefined),
  createRedirectRoom: vi.fn(async () => undefined),
}));
vi.mock("../common/room-store", () => roomStore);

// 管理员判定按真实形态 mock：resolveAdmin 对任何用户都返回对象（非管理员 permissions 为空），
// 从不返回 null——若 mock 成 null，就测不出「拿对象真值当管理员」那类越权
const admin = vi.hoisted(() => ({
  resolveAdmin: vi.fn(async () => ({ isSuperAdmin: false, permissions: [] as string[] })),
  isAdminUser: vi.fn(async () => false),
}));
vi.mock("../common/admin", () => admin);

// 预检桩：默认全部可达（预检分支自身的行为在 precheck 专项 spec 里测）
vi.mock("../rooms/room-health.service", () => ({
  probePlayable: vi.fn(async () => true),
  PROBE_UA: "test-ua",
}));

// 不真实 spawn：拦截到受控 child process
const spawnMock = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock("child_process", () => ({ spawn: spawnMock.spawn }));

import { ExternalService } from "./external.service";

const BASE_SOURCE = {
  id: "src_1",
  roomId: "room_1",
  sourceUrl: "https://a/old.m3u8",
  consent: true,
  status: "pulling" as const,
  createdBy: "u_owner",
  createdAt: 1,
};

/** 构造一个可用的 service 实例（spawn 返回带 on/stderr 的假进程） */
function makeService() {
  const svc = new ExternalService();
  spawnMock.spawn.mockReturnValue({
    pid: 12345,
    stderr: { on: vi.fn() },
    on: vi.fn(),
    kill: vi.fn(),
  });
  return svc;
}

beforeEach(() => {
  vi.clearAllMocks();
  store.getExternalSource.mockResolvedValue(null);
  store.updateExternalSource.mockImplementation(async (id: string, patch: { sourceUrl?: string }) => ({
    ...BASE_SOURCE,
    id,
    sourceUrl: patch.sourceUrl ?? BASE_SOURCE.sourceUrl,
  }));
  store.deleteExternalSource.mockResolvedValue(true);
  admin.resolveAdmin.mockResolvedValue({ isSuperAdmin: false, permissions: [] });
  admin.isAdminUser.mockResolvedValue(false);
});

describe("ExternalService.update（合并页直播编辑）", () => {
  it("改地址：kill 旧拉流 + 重写源行 + pulling 才重启", async () => {
    store.getExternalSource.mockResolvedValue({ ...BASE_SOURCE });
    const svc = makeService();
    const r = await svc.update("src_1", "u_owner", { sourceUrl: "https://a/new.m3u8" });

    expect(r.sourceUrl).toBe("https://a/new.m3u8");
    // 原始输入同步到 originUrl：平台源签名直链过期后重解析要用它拿新签名
    expect(store.updateExternalSource).toHaveBeenCalledWith("src_1", {
      sourceUrl: "https://a/new.m3u8",
      originUrl: "https://a/new.m3u8",
    });
    // 重新拉起（原状态 pulling）：1 次重启
    expect(spawnMock.spawn).toHaveBeenCalledTimes(1);
  });

  it("改名称：同步 redirect 房间标题", async () => {
    store.getExternalSource.mockResolvedValue({ ...BASE_SOURCE });
    const svc = makeService();
    await svc.update("src_1", "u_owner", { name: "新标题" });
    expect(roomStore.setRoomField).toHaveBeenCalledWith("room_1", "title", "新标题");
  });

  it("stopped 状态改地址不自动重启（用户主动停止的）", async () => {
    store.getExternalSource.mockResolvedValue({ ...BASE_SOURCE, status: "stopped" });
    const svc = makeService();
    await svc.update("src_1", "u_owner", { sourceUrl: "https://a/new.m3u8" });
    expect(spawnMock.spawn).not.toHaveBeenCalled();
  });

  it("非法地址拒绝", async () => {
    store.getExternalSource.mockResolvedValue({ ...BASE_SOURCE });
    const svc = makeService();
    await expect(svc.update("src_1", "u_owner", { sourceUrl: "ftp://bad" })).rejects.toMatchObject({
      code: ErrorCode.INVALID_AMOUNT,
    });
  });

  it("非创建者且非管理员 → 403", async () => {
    store.getExternalSource.mockResolvedValue({ ...BASE_SOURCE, createdBy: "other" });
    admin.resolveAdmin.mockResolvedValue({ isSuperAdmin: false, permissions: [] });
    admin.isAdminUser.mockResolvedValue(false);
    const svc = makeService();
    await expect(svc.update("src_1", "u_other", { name: "X" })).rejects.toMatchObject({ status: 403 });
  });

  it("管理员（非创建者）可编辑他人的源", async () => {
    store.getExternalSource.mockResolvedValue({ ...BASE_SOURCE, createdBy: "other" });
    admin.resolveAdmin.mockResolvedValue({ isSuperAdmin: false, permissions: ["rooms.*"] });
    admin.isAdminUser.mockResolvedValue(true);
    const svc = makeService();
    await expect(svc.update("src_1", "u_admin", { name: "X" })).resolves.toBeDefined();
    expect(roomStore.setRoomField).toHaveBeenCalledWith("room_1", "title", "X");
  });
});

describe("ExternalService.remove（合并页直播删除）", () => {
  it("kill ffmpeg + 删房间 + 删源行", async () => {
    store.getExternalSource.mockResolvedValue({ ...BASE_SOURCE });
    const svc = makeService();
    const r = await svc.remove("src_1", "u_owner");
    expect(r).toEqual({ ok: true, removedRooms: 1 });
    expect(roomStore.deleteRoom).toHaveBeenCalledWith("room_1");
    expect(store.deleteExternalSource).toHaveBeenCalledWith("src_1");
  });

  it("源不存在 → 404", async () => {
    const svc = makeService();
    await expect(svc.remove("src_no", "u_owner")).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND });
  });
});
