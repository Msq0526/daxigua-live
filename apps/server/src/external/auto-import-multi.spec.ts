import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * 多平台一键遍历（auto-import）单测：
 * - startAutoImport("huya")：走 huya-discovery，create 传虎牙房间链接 + 平台标签「虎牙」
 * - 快照按平台独立：persistLastImport 用 Keys.extAutoImportLast("huya")（不再写 bili 旧键）
 * - startDouyinBatchImport：批量直链逐个 create；进度协议与遍历一致
 * - getLastAutoImport(platform) 按平台过滤内存任务
 * 依赖全部 mock（discovery / store / room-store / tags / redis），不连真实网络/MySQL/Redis。
 */

// discovery mocks
const huyaDiscovery = vi.hoisted(() => ({ discoverHuyaRooms: vi.fn() }));
vi.mock("./huya-discovery", () => huyaDiscovery);
const douyuDiscovery = vi.hoisted(() => ({ discoverDouyuRooms: vi.fn() }));
vi.mock("./douyu-discovery", () => douyuDiscovery);
const douyinDiscovery = vi.hoisted(() => ({ discoverDouyinRooms: vi.fn() }));
vi.mock("./douyin-discovery", () => douyinDiscovery);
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
  getRoom: vi.fn(async () => null),
  setRoomStatus: vi.fn(async () => undefined),
  setRoomField: vi.fn(async () => undefined),
  deleteRoom: vi.fn(async () => undefined),
  createRedirectRoom: vi.fn(async () => undefined),
}));
vi.mock("../common/room-store", () => roomStore);

// tags mock
const tags = vi.hoisted(() => ({
  getTagByName: vi.fn(async () => null),
  createTag: vi.fn(async (name: string) => ({ id: `tag_${name}`, name, createdAt: 1 })),
  addContentTag: vi.fn(async () => undefined),
  setContentTags: vi.fn(async () => undefined),
}));
vi.mock("../tags/tag-store", () => tags);

// 预检桩：默认可达
vi.mock("../rooms/room-health.service", () => ({
  probePlayable: vi.fn(async () => true),
  PROBE_UA: "test-ua",
}));

// redis mock：记录 set 的 key
const redisMock = vi.hoisted(() => {
  const calls: string[] = [];
  return {
    calls,
    redis: () => ({
      set: async (key: string, _v: string) => {
        calls.push(key);
      },
      get: async () => null,
    }),
  };
});
vi.mock("../common/redis", () => ({ redis: redisMock.redis }));

// Keys mock（@starlive/shared 动态 import）
vi.mock("@starlive/shared", async (importOriginal) => {
  const orig = (await importOriginal()) as Record<string, unknown>;
  return {
    ...orig,
    Keys: {
      ...(orig.Keys as object),
      extAutoImportLast: (p: string) => `ext:autoimport:last:${p}`,
      biliAutoImportLast: () => "ext:bili:autoimport:last",
    },
  };
});

// spawn 桩
const spawnMock = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock("child_process", () => ({ spawn: spawnMock.spawn }));

import { ExternalService } from "./external.service";

const HUYA_ROOM = {
  roomId: "573",
  title: "Dae点唱-乐上云端",
  cover: "https://cover/573.jpg",
  owner: "Dae",
  area: "交友",
};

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

async function settle(ms = 600) {
  await new Promise((r) => setTimeout(r, ms + 20));
}

/**
 * 等后台的遍历 / 批量导入跑完再断言。以前是固定等 0.7～0.9 秒，机器忙的时候（比如同时开着 Docker）
 * 任务还没跑完就断言，会偶发失败；现在轮询到状态离开 running 为止（上限 8 秒）。
 */
async function waitFinished(svc: ExternalService, taskId: string) {
  for (let i = 0; i < 80; i++) {
    if (svc.getAutoImportStatus(taskId)?.state !== "running") return;
    await settle(80);
  }
}

describe("ExternalService 多平台一键遍历", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    redisMock.calls.length = 0;
    huyaDiscovery.discoverHuyaRooms.mockResolvedValue([]);
    douyuDiscovery.discoverDouyuRooms.mockResolvedValue([]);
    biliDiscovery.discoverBiliRooms.mockResolvedValue([]);
    store.listAllExternalSources.mockResolvedValue([]);
    roomStore.getRoom.mockResolvedValue(null);
    tags.getTagByName.mockResolvedValue(null);
    tags.createTag.mockImplementation(async (name: string) => ({ id: `tag_${name}`, name, createdAt: 1 }));
  });

  it("huya 遍历：调 discoverHuyaRooms，create 传虎牙房间链接 + 虎牙标签", async () => {
    huyaDiscovery.discoverHuyaRooms.mockResolvedValue([HUYA_ROOM]);
    const svc = makeService();
    const created = {
      id: "src_h1",
      roomId: "room_h1",
      sourceUrl: "https://h/573.m3u8",
      consent: true,
      status: "pulling" as const,
      createdBy: "u_admin",
      createdAt: 1,
      playbackUrl: "/hls/ext_src_h1/index.m3u8",
    };
    const createSpy = vi.spyOn(svc, "create").mockResolvedValue(created);
    const { taskId } = svc.startAutoImport("huya", "u_admin", {});
    await waitFinished(svc, taskId);
    const p = svc.getAutoImportStatus(taskId)!;
    expect(p.state).toBe("done");
    expect(p.platform).toBe("huya");
    expect(p.added).toBe(1);
    expect(createSpy).toHaveBeenCalledWith("u_admin", {
      name: "Dae点唱-乐上云端",
      sourceUrl: "https://www.huya.com/573",
      consent: true,
      tagIds: ["tag_虎牙"],
    });
    // 平台独立 Redis 快照键（不写 bili 旧键）
    expect(redisMock.calls).toContain("ext:autoimport:last:huya");
    expect(redisMock.calls).not.toContain("ext:bili:autoimport:last");
  });

  it("huya 幂等：sourceUrl 已含房间号 → skipped", async () => {
    huyaDiscovery.discoverHuyaRooms.mockResolvedValue([HUYA_ROOM]);
    store.listAllExternalSources.mockResolvedValue([
      {
        id: "src_1",
        roomId: "room_1",
        sourceUrl: "https://h/huya/573/playlist.m3u8",
        consent: true,
        status: "pulling",
        createdBy: "u_admin",
        createdAt: 1,
      },
    ]);
    const svc = makeService();
    const createSpy = vi.spyOn(svc, "create");
    const { taskId } = svc.startAutoImport("huya", "u_admin", {});
    await waitFinished(svc, taskId);
    const p = svc.getAutoImportStatus(taskId)!;
    expect(p.skipped).toBe(1);
    expect(p.added).toBe(0);
    expect(createSpy).not.toHaveBeenCalled();
  });

  it("douyin 遍历（无列表接口）→ state=error 且 error 明确提示降级", async () => {
    douyinDiscovery.discoverDouyinRooms.mockRejectedValue(
      new Error("抖音无公开列表接口（风控限制），请用直链逐个添加"),
    );
    const svc = makeService();
    const { taskId } = svc.startAutoImport("douyin", "u_admin", {});
    await waitFinished(svc, taskId);
    const p = svc.getAutoImportStatus(taskId)!;
    expect(p.state).toBe("error");
    expect(p.error).toContain("抖音无公开列表接口");
  });

  it("douyin 批量直链：逐个 create（每行一个 URL），进度协议与遍历一致", async () => {
    const svc = makeService();
    let n = 0;
    const createSpy = vi.spyOn(svc, "create").mockImplementation(async (_uid, input) => {
      n++;
      return {
        id: `src_d${n}`,
        roomId: `room_d${n}`,
        sourceUrl: input.sourceUrl,
        consent: true,
        status: "pulling" as const,
        createdBy: _uid,
        createdAt: 1,
        playbackUrl: `/hls/ext_src_d${n}/index.m3u8`,
      };
    });
    const { taskId } = svc.startDouyinBatchImport("u_admin", [
      "https://live.douyin.com/111",
      "https://live.douyin.com/222",
    ]);
    await waitFinished(svc, taskId);
    const p = svc.getAutoImportStatus(taskId)!;
    expect(p.state).toBe("done");
    expect(p.platform).toBe("douyin");
    expect(p.total).toBe(2);
    expect(p.added).toBe(2);
    const inputs = createSpy.mock.calls.map((c) => (c[1] as { sourceUrl: string }).sourceUrl);
    expect(inputs).toEqual(["https://live.douyin.com/111", "https://live.douyin.com/222"]);
    expect(redisMock.calls).toContain("ext:autoimport:last:douyin");
    // 标签：抖音
    const tagIds = createSpy.mock.calls.map((c) => (c[1] as { tagIds: string[] }).tagIds);
    expect(tagIds[0]).toEqual(["tag_抖音"]);
  });

  it("getLastAutoImport(platform) 按平台过滤内存任务", async () => {
    huyaDiscovery.discoverHuyaRooms.mockResolvedValue([]);
    const svc = makeService();
    svc.startAutoImport("huya", "u_admin", {});
    const last = await svc.getLastAutoImport("huya");
    expect(last?.platform).toBe("huya");
    const douyuLast = await svc.getLastAutoImport("douyu");
    // douyu 无任务且 Redis get 返回 null → null
    expect(douyuLast).toBeNull();
  });
});
