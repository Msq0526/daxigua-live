import { beforeEach, describe, expect, it, vi } from "vitest";
import { ErrorCode } from "@starlive/shared";

/**
 * 外部直播源「按推流/播放地址去重」单测（不连真实 MySQL/Redis/MediaMTX）：
 * - 不同名字、同一归一化地址（忽略 query 签名 / host 大小写 / 末尾斜杠）→ 拒绝重复添加，不建房；
 * - 已被 tvbox / 内容导入建的 redirect 房占用同一地址 → 同样拒绝；
 * - 地址确实不同 → 正常建房 + 启动拉流。
 * 这是用户反馈「同一个直播内容换个名字就是另一个直播间，广场重复」的服务端兜底。
 */

const state = vi.hoisted(() => ({
  sources: [] as Array<Record<string, unknown>>,
  rooms: [] as Array<Record<string, unknown>>,
}));

vi.mock("../common/mysql", () => ({
  q: vi.fn(async (sql: string) => {
    const s = String(sql).replace(/\s+/g, " ");
    if (s.includes("FROM rooms")) return state.rooms;
    if (s.includes("FROM external_sources")) return state.sources;
    return [];
  }),
  q1: vi.fn(async () => null),
  exec: vi.fn(async () => ({ affectedRows: 1 })),
}));

const ids = vi.hoisted(() => ({ n: 0 }));
vi.mock("../common/audit", () => ({
  genId: (p: string) => `${p}${++ids.n}`,
  writeAdminAuditLog: vi.fn(async () => undefined),
}));

const roomStore = vi.hoisted(() => ({
  createRedirectRoom: vi.fn(async () => undefined),
  deleteRoom: vi.fn(async () => undefined),
  deleteRoomsBatch: vi.fn(async () => undefined),
  getRoom: vi.fn(async () => null),
  listRooms: vi.fn(async () => []),
  setRoomField: vi.fn(async () => undefined),
  setRoomStatus: vi.fn(async () => undefined),
}));
vi.mock("../common/room-store", () => roomStore);

vi.mock("./external-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./external-store")>();
  return {
    ...actual,
    listAllExternalSources: vi.fn(async () => state.sources),
    listExternalSources: vi.fn(async () => []),
    getExternalSource: vi.fn(async () => null),
    createExternalSource: vi.fn(async (input: {
      id: string;
      roomId: string;
      sourceUrl: string;
      originUrl?: string;
      createdBy: string;
    }) => ({
      id: input.id,
      roomId: input.roomId,
      sourceUrl: input.sourceUrl,
      originUrl: input.originUrl ?? input.sourceUrl,
      consent: true,
      status: "pulling" as const,
      createdBy: input.createdBy,
      createdAt: Date.now(),
    })),
    updateExternalSource: vi.fn(),
    setExternalSourceStatus: vi.fn(async () => undefined),
    resetPullingToStopped: vi.fn(async () => []),
    deleteExternalSource: vi.fn(async () => true),
    deleteExternalSources: vi.fn(async () => 0),
  };
});

vi.mock("../rooms/room-health.service", () => ({
  probePlayable: vi.fn(async () => true),
  PROBE_UA: "test-ua",
}));

vi.mock("../tags/tag-store", () => ({
  addContentTag: vi.fn(async () => undefined),
  setContentTags: vi.fn(async () => undefined),
}));

vi.mock("child_process", () => ({
  spawn: vi.fn(() => ({
    pid: 12345,
    stderr: { on: vi.fn() },
    on: vi.fn(),
    kill: vi.fn(),
  })),
}));

vi.mock("./bili-discovery", () => ({ discoverBiliRooms: vi.fn(async () => []) }));
vi.mock("./huya-discovery", () => ({ discoverHuyaRooms: vi.fn(async () => []) }));
vi.mock("./douyu-discovery", () => ({ discoverDouyuRooms: vi.fn(async () => []) }));
vi.mock("./douyin-discovery", () => ({ discoverDouyinRooms: vi.fn(async () => []) }));

import { ExternalService } from "./external.service";

function externalSource(over: Record<string, unknown> = {}) {
  return {
    id: "src_old",
    roomId: "room_old",
    sourceUrl: "https://cdn.example.com/live/1.m3u8?sign=old",
    originUrl: "https://cdn.example.com/live/1.m3u8?sign=old",
    consent: true,
    status: "pulling",
    createdBy: "u1",
    createdAt: 1,
    ...over,
  };
}

describe("ExternalService.create：按推流/播放地址去重", () => {
  beforeEach(() => {
    state.sources = [];
    state.rooms = [];
    ids.n = 0;
    vi.clearAllMocks();
    roomStore.createRedirectRoom.mockResolvedValue(undefined);
  });

  it("不同名字、同一归一化地址（只差 query 签名/大小写/末尾斜杠）→ 拒绝重复添加，不建房", async () => {
    state.sources = [externalSource()];
    const svc = new ExternalService();
    await expect(
      svc.create("u1", {
        name: "换了个名字",
        sourceUrl: "https://CDN.EXAMPLE.COM/live/1.m3u8/?sign=new",
        consent: true,
      }),
    ).rejects.toMatchObject({ code: ErrorCode.INVALID_AMOUNT, message: /已存在/ });
    expect(roomStore.createRedirectRoom).not.toHaveBeenCalled();
  });

  it("地址已被 tvbox / 内容导入的 redirect 房占用 → 同样拒绝", async () => {
    state.rooms = [
      { id: "room_tvbox", title: "TVBox 导入台", playback_url: "https://cdn.example.com/live/2.m3u8?sign=a" },
    ];
    const svc = new ExternalService();
    await expect(
      svc.create("u1", {
        name: "外部源同名内容",
        sourceUrl: "https://cdn.example.com/live/2.m3u8?sign=b",
        consent: true,
      }),
    ).rejects.toMatchObject({ code: ErrorCode.INVALID_AMOUNT, message: /TVBox 导入台/ });
    expect(roomStore.createRedirectRoom).not.toHaveBeenCalled();
  });

  it("地址确实不同 → 正常建房并启动拉流", async () => {
    state.sources = [externalSource()];
    state.rooms = [];
    const svc = new ExternalService();
    const created = await svc.create("u1", {
      name: "另一路流",
      sourceUrl: "https://cdn.example.com/live/9.m3u8?sign=x",
      consent: true,
    });
    expect(created.roomId).toMatch(/^room_/);
    expect(roomStore.createRedirectRoom).toHaveBeenCalledTimes(1);
    expect(String(roomStore.createRedirectRoom.mock.calls[0][0].playbackUrl)).toContain("/hls/ext_");
  });
});
