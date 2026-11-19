import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * 一键遍历 B站自动接入（auto-import）单测：
 * - 触发返回 taskId，进度状态 running → done
 * - 幂等跳过：源名（room 标题）或 sourceUrl 已含房间号 → skipped，不调 create
 * - 新增：调用 create(userId, {name, sourceUrl: roomId, consent: true, tagIds:[biliTag]})
 * - 单房间失败记 failed 并继续（不中断）
 * 依赖全部 mock（discovery / store / room-store / tags），不连真实 MySQL/Redis/MediaMTX。
 */

// bili-discovery mock
const biliDiscovery = vi.hoisted(() => ({ discoverBiliRooms: vi.fn() }));
vi.mock("./bili-discovery", () => biliDiscovery);

// external-store mock
const store = vi.hoisted(() => ({
  listAllExternalSources: vi.fn(async () => []),
  getExternalSource: vi.fn(async () => null),
  updateExternalSource: vi.fn(),
  deleteExternalSource: vi.fn(async () => true),
  setExternalSourceStatus: vi.fn(async () => undefined),
  createExternalSource: vi.fn(),
  resetPullingToStopped: vi.fn(async () => []),
}));
vi.mock("./external-store", () => store);

// room-store mock
const roomStore = vi.hoisted(() => ({
  getRoom: vi.fn(async () => ({ id: "room_1", title: "T", status: "active" })),
  setRoomStatus: vi.fn(async () => undefined),
  setRoomField: vi.fn(async () => undefined),
  deleteRoom: vi.fn(async () => undefined),
  createRedirectRoom: vi.fn(async () => undefined),
}));
vi.mock("../common/room-store", () => roomStore);

// tags mock（确保「哔哩哔哩」标签存在）
const tags = vi.hoisted(() => ({
  getTagByName: vi.fn(async () => ({ id: "tag_bili", name: "哔哩哔哩", createdAt: 1 })),
  createTag: vi.fn(async (name: string) => ({ id: "tag_bili", name, createdAt: 1 })),
  addContentTag: vi.fn(async () => undefined),
  setContentTags: vi.fn(async () => undefined),
}));
vi.mock("../tags/tag-store", () => tags);

// 预检桩：默认可达
vi.mock("../rooms/room-health.service", () => ({
  probePlayable: vi.fn(async () => true),
  PROBE_UA: "test-ua",
}));

// spawn 桩
const spawnMock = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock("child_process", () => ({ spawn: spawnMock.spawn }));

import { ExternalService } from "./external.service";

const ONLINE_ROOM = { roomId: "1001", title: "主播A", uname: "a", area: "英雄联盟" };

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

async function settle(ms = 0) {
  // 等后台任务跑完（真实定时器，短延时）
  await new Promise((r) => setTimeout(r, ms + 20));
}

describe("ExternalService 一键遍历 B站自动接入", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    biliDiscovery.discoverBiliRooms.mockResolvedValue([]);
    store.listAllExternalSources.mockResolvedValue([]);
    roomStore.getRoom.mockResolvedValue(null);
    tags.getTagByName.mockResolvedValue({ id: "tag_bili", name: "哔哩哔哩", createdAt: 1 });
  });

  it("触发返回 taskId，状态 running → done", async () => {
    biliDiscovery.discoverBiliRooms.mockResolvedValue([]); // 无房间
    const svc = makeService();
    const { taskId } = svc.startAutoImportBili("u_admin", {});
    expect(taskId).toMatch(/^task_/);
    const running = svc.getAutoImportStatus(taskId);
    expect(running).not.toBeNull();
    await settle(50);
    const done = svc.getAutoImportStatus(taskId);
    expect(done!.state).toBe("done");
    expect(done!.total).toBe(0);
  });

  it("幂等：已存在同标题房间 → skipped，不调 create", async () => {
    biliDiscovery.discoverBiliRooms.mockResolvedValue([ONLINE_ROOM]);
    store.listAllExternalSources.mockResolvedValue([{
      id: "src_1",
      roomId: "room_1",
      sourceUrl: "https://a/other.m3u8",
      consent: true,
      status: "pulling",
      createdBy: "u_admin",
      createdAt: 1,
    }]);
    roomStore.getRoom.mockResolvedValue({ id: "room_1", title: "主播A", status: "active" } as never);
    const svc = makeService();
    const createSpy = vi.spyOn(svc, "create");
    const { taskId } = svc.startAutoImportBili("u_admin", {});
    await settle(1200); // 覆盖 500-1000ms 限流延时
    const p = svc.getAutoImportStatus(taskId)!;
    expect(p.state).toBe("done");
    expect(p.scanned).toBe(1);
    expect(p.skipped).toBe(1);
    expect(p.added).toBe(0);
    expect(createSpy).not.toHaveBeenCalled();
  });

  it("幂等：sourceUrl 已含该房间号 → skipped", async () => {
    biliDiscovery.discoverBiliRooms.mockResolvedValue([ONLINE_ROOM]);
    store.listAllExternalSources.mockResolvedValue([{
      id: "src_1",
      roomId: "room_1",
      sourceUrl: "https://a/bili?cid=1001&x=1",
      consent: true,
      status: "pulling",
      createdBy: "u_admin",
      createdAt: 1,
    }]);
    roomStore.getRoom.mockResolvedValue(null);
    const svc = makeService();
    const createSpy = vi.spyOn(svc, "create");
    const { taskId } = svc.startAutoImportBili("u_admin", {});
    await settle(1200);
    const p = svc.getAutoImportStatus(taskId)!;
    expect(p.skipped).toBe(1);
    expect(createSpy).not.toHaveBeenCalled();
  });

  it("新增：调 create 传房间号作为 sourceUrl + consent + bili 标签", async () => {
    biliDiscovery.discoverBiliRooms.mockResolvedValue([ONLINE_ROOM]);
    const svc = makeService();
    // spy create：记录调用并返回假源，不真正跑建源链路
    const created = {
      id: "src_new",
      roomId: "room_new",
      sourceUrl: "https://a/bili.m3u8",
      consent: true,
      status: "pulling" as const,
      createdBy: "u_admin",
      createdAt: 1,
      playbackUrl: "/hls/ext_src_new/index.m3u8",
    };
    const createSpy = vi.spyOn(svc, "create").mockResolvedValue(created);
    const { taskId } = svc.startAutoImportBili("u_admin", {});
    await settle(1200);
    const p = svc.getAutoImportStatus(taskId)!;
    expect(p.state).toBe("done");
    expect(p.added).toBe(1);
    expect(p.failed).toBe(0);
    expect(createSpy).toHaveBeenCalledWith("u_admin", {
      name: "主播A",
      sourceUrl: "1001", // 纯数字房间号
      consent: true,
      tagIds: ["tag_bili"],
    });
  });

  it("单房间失败记 failed 并继续（不中断整体）", async () => {
    biliDiscovery.discoverBiliRooms.mockResolvedValue([
      { roomId: "1001", title: "主播A", uname: "a", area: "A" },
      { roomId: "1002", title: "主播B", uname: "b", area: "B" },
    ]);
    const svc = makeService();
    const createSpy = vi.spyOn(svc, "create")
      .mockRejectedValueOnce(new Error("B站未开播"))
      .mockResolvedValueOnce({
        id: "src_2", roomId: "room_2", sourceUrl: "https://a/b2.m3u8", consent: true,
        status: "pulling", createdBy: "u_admin", createdAt: 1, playbackUrl: "/hls/x.m3u8",
      });
    const { taskId } = svc.startAutoImportBili("u_admin", {});
    await settle(2200); // 两个房间各 ~500-1000ms
    const p = svc.getAutoImportStatus(taskId)!;
    expect(p.state).toBe("done");
    expect(p.scanned).toBe(2);
    expect(p.failed).toBe(1);
    expect(p.added).toBe(1);
    expect(createSpy).toHaveBeenCalledTimes(2);
  });

  it("discover 抛错 → state=error 并带 error 信息", async () => {
    biliDiscovery.discoverBiliRooms.mockRejectedValue(new Error("B站风控"));
    const svc = makeService();
    const { taskId } = svc.startAutoImportBili("u_admin", {});
    await settle(50);
    const p = svc.getAutoImportStatus(taskId)!;
    expect(p.state).toBe("error");
    expect(p.error).toContain("B站风控");
  });
});
