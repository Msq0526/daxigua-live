import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * 服务端连麦混流单测：
 * - 布局算法 computeMixCells / buildMixLayout（1/2/3 连麦小窗位置与 filter_complex）
 * - rebuild：无连麦不起进程、mix_enabled=false 不动作、布局变化时 kill 旧进程重启
 * - 进程异常退出自动重启一次（照 external.service 模式）
 * mic-store / room-store / config / system 全部 mock，不连真实 MySQL/Redis/MediaMTX。
 */
const store = vi.hoisted(() => {
  return {
    listRoomMic: vi.fn(async () => [] as Array<Record<string, unknown>>),
  };
});
vi.mock("../common/mic-store", () => store);

const roomStore = vi.hoisted(() => {
  return {
    getRoom: vi.fn(async () => ({
      id: "room_1",
      ownerId: "owner_1",
      status: "active",
      streamKey: "room_streamkey_1",
    })),
  };
});
vi.mock("../common/room-store", () => roomStore);

// 不真实 spawn：拦截到受控 child process
const spawnMock = vi.hoisted(() => {
  return {
    spawn: vi.fn(),
  };
});
vi.mock("child_process", () => ({
  spawn: spawnMock.spawn,
}));

const system = vi.hoisted(() => ({
  getConfig: vi.fn(async () => ({ mix_enabled: "true" })),
}));
vi.mock("../system/system.service", () => ({
  SystemService: class {
    getConfig = system.getConfig;
  },
}));

// 事件总线：真实 EventEmitter 但清空监听，避免跨测试串扰
vi.mock("../common/event-bus", () => {
  const { EventEmitter } = require("events");
  const bus = new EventEmitter();
  return {
    eventBus: bus,
    EVT: {
      MIC_UPDATED: "mic.updated",
      ROOM_STATUS: "room.status",
      DANMAKU: "danmaku",
      GIFT: "gift",
    },
    publishEvent: vi.fn(),
  };
});

// 管理员判定按真实形态 mock：resolveAdmin 对非管理员返回 { permissions: [] } 对象（不是 null），
// isAdminUser 由真实的 hasAdminAccess 推导——旧实现 `if (!admin)` 在这个形态下放行任何登录用户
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

import { ErrorCode } from "@starlive/shared";
import type { ChildProcessWithoutNullStreams } from "child_process";
import { EventEmitter } from "events";
import { config } from "../config/config";
import {
  buildMixLayout,
  computeMixCells,
  layoutSignature,
  mixOutputUrl,
  mixPlaybackUrl,
  mixStreamKey,
  MIX_MAIN_H,
  MIX_MAIN_W,
  MixService,
} from "./mix.service";

/** 构造一个受控假 ffmpeg 进程 */
function fakeProc() {
  const proc = new EventEmitter() as unknown as ChildProcessWithoutNullStreams;
  const stderr = new EventEmitter() as unknown as NodeJS.ReadableStream & EventEmitter;
  (proc as unknown as { stderr: unknown }).stderr = stderr;
  (proc as unknown as { pid: number }).pid = 12345;
  (proc as unknown as { kill: unknown }).kill = vi.fn();
  return { proc, stderr };
}

describe("MixService.requireOwnerOrAdmin（房主或管理员）", () => {
  it("无关用户 → 403「只有房主可以操作」", async () => {
    const svc = new MixService();
    await expect(svc.requireOwnerOrAdmin("room_1", "u_rando")).rejects.toMatchObject({
      code: ErrorCode.FORBIDDEN,
      message: "只有房主可以操作",
    });
  });

  it("房主与（非超管的）管理员放行；房间不存在 → 404", async () => {
    const svc = new MixService();
    await expect(svc.requireOwnerOrAdmin("room_1", "owner_1")).resolves.toBeUndefined();
    await expect(svc.requireOwnerOrAdmin("room_1", "u_admin")).resolves.toBeUndefined();
    roomStore.getRoom.mockResolvedValueOnce(null);
    await expect(svc.requireOwnerOrAdmin("room_x", "u_admin")).rejects.toMatchObject({
      code: ErrorCode.NOT_FOUND,
    });
  });
});

describe("mix 布局算法", () => {
  it("computeMixCells：1 个连麦在右下角（480x270）", () => {
    const cells = computeMixCells(1);
    expect(cells).toHaveLength(1);
    expect(cells[0].w).toBe(480);
    expect(cells[0].h).toBe(270);
    expect(cells[0].x).toBe(MIX_MAIN_W - 480 - 16);
    expect(cells[0].y).toBe(MIX_MAIN_H - 270 - 16);
  });

  it("computeMixCells：2 个连麦右列两行，垂直居中且不重叠", () => {
    const cells = computeMixCells(2);
    expect(cells).toHaveLength(2);
    expect(cells[0].x).toBe(cells[1].x);
    expect(cells[0].y).toBeLessThan(cells[1].y);
    // 间距 16，垂直居中（首行 y >= 0）
    expect(cells[0].y).toBeGreaterThanOrEqual(0);
    expect(cells[0].h).toBe(270);
  });

  it("computeMixCells：3 个连麦右列三行等高铺满 720", () => {
    const cells = computeMixCells(3);
    expect(cells).toHaveLength(3);
    const totalH = cells.reduce((s, c) => s + c.h, 0) + 16 * 2;
    expect(totalH).toBe(MIX_MAIN_H);
    expect(cells.every((c) => c.x === cells[0].x)).toBe(true);
  });

  it("buildMixLayout：filter_complex 含 scale/pad/overlay 与 amix 音频", () => {
    const l = buildMixLayout("main_key", ["mic_a", "mic_b"]);
    expect(l.inputCount).toBe(3);
    expect(l.filterComplex).toContain("[0:v]scale=");
    expect(l.filterComplex).toContain("[base]");
    expect(l.filterComplex).toContain("overlay=");
    expect(l.audioFilter).toContain("amix=inputs=3");
    expect(l.outputLabel).toBe("[ov1]");
    expect(mixStreamKey("room_1")).toBe("mix_room_1");
    expect(mixPlaybackUrl("room_1")).toBe("/hls/mix_room_1/index.m3u8");
    expect(mixOutputUrl("room_1")).toContain("/mix_room_1");
  });
});

describe("MixService.rebuild", () => {
  let svc: MixService;
  let proc: ReturnType<typeof fakeProc>["proc"];
  let stderr: ReturnType<typeof fakeProc>["stderr"];

  beforeEach(() => {
    vi.clearAllMocks();
    system.getConfig.mockResolvedValue({ mix_enabled: "true" });
    store.listRoomMic.mockResolvedValue([]);
    roomStore.getRoom.mockResolvedValue({
      id: "room_1",
      ownerId: "owner_1",
      status: "active",
      streamKey: "room_streamkey_1",
    });
    const f = fakeProc();
    proc = f.proc;
    stderr = f.stderr;
    spawnMock.spawn.mockReturnValue(proc);
    svc = new MixService({ getConfig: system.getConfig } as never);
  });

  it("房间无连麦（0 个 active）→ 不启动进程", async () => {
    store.listRoomMic.mockResolvedValue([]);
    const res = await svc.rebuild("room_1");
    expect(spawnMock.spawn).not.toHaveBeenCalled();
    expect(res).toMatchObject({ active: false, reason: "no_mix_needed" });
  });

  it("mix_enabled=false → 不动作，且清理已有进程", async () => {
    store.listRoomMic.mockResolvedValue([{ id: "mic_1", status: "active" }]);
    // 先开：正常起一个
    system.getConfig.mockResolvedValue({ mix_enabled: "true" });
    const before = await svc.rebuild("room_1");
    expect(before.active).toBe(true);
    expect(spawnMock.spawn).toHaveBeenCalledTimes(1);
    // 关闭后重建 → 清进程
    system.getConfig.mockResolvedValue({ mix_enabled: "false" });
    const res = await svc.rebuild("room_1");
    expect(res.active).toBe(false);
    expect(res.reason).toBe("mix_disabled");
    expect((proc as unknown as { kill: ReturnType<typeof vi.fn> }).kill).toHaveBeenCalled();
  });

  it("连麦下麦（布局变化）→ kill 旧进程按新布局重启", async () => {
    store.listRoomMic.mockResolvedValue([
      { id: "mic_1", status: "active" },
      { id: "mic_2", status: "active" },
    ]);
    const first = await svc.rebuild("room_1");
    expect(first.active).toBe(true);
    expect(spawnMock.spawn).toHaveBeenCalledTimes(1);
    const firstLayout = first.layout;

    // 下麦 mic_2 → 只剩 1 个连麦，布局变化
    store.listRoomMic.mockResolvedValue([{ id: "mic_1", status: "active" }]);
    const second = await svc.rebuild("room_1");
    expect(second.active).toBe(true);
    expect(second.layout).not.toBe(firstLayout);
    expect(spawnMock.spawn).toHaveBeenCalledTimes(2);
    expect((proc as unknown as { kill: ReturnType<typeof vi.fn> }).kill).toHaveBeenCalled();
  });

  it("进程异常退出 → 自动重启一次，再次退出不再拉起", async () => {
    store.listRoomMic.mockResolvedValue([{ id: "mic_1", status: "active" }]);
    await svc.rebuild("room_1");
    expect(spawnMock.spawn).toHaveBeenCalledTimes(1);

    // 模拟异常退出
    const killed = proc as unknown as { kill: ReturnType<typeof vi.fn> };
    stderr.emit("data", Buffer.from("Error while opening encoder"));
    proc.emit("close", 1);
    // 1 秒后自动重启
    await new Promise((r) => setTimeout(r, 1200));
    expect(spawnMock.spawn).toHaveBeenCalledTimes(2);

    // 第二次退出不再拉起
    const p2 = fakeProc();
    spawnMock.spawn.mockReturnValue(p2.proc);
    p2.proc.emit("close", 1);
    await new Promise((r) => setTimeout(r, 1200));
    expect(spawnMock.spawn).toHaveBeenCalledTimes(2);
  });

  it("布局未变时复用进程（不重复启动）", async () => {
    store.listRoomMic.mockResolvedValue([{ id: "mic_1", status: "active" }]);
    await svc.rebuild("room_1");
    await svc.rebuild("room_1");
    expect(spawnMock.spawn).toHaveBeenCalledTimes(1);
  });

  it("房间未开播（idle）→ 不起进程", async () => {
    roomStore.getRoom.mockResolvedValue({
      id: "room_1",
      ownerId: "owner_1",
      status: "idle",
      streamKey: "room_streamkey_1",
    });
    const res = await svc.rebuild("room_1");
    expect(spawnMock.spawn).not.toHaveBeenCalled();
    expect(res).toMatchObject({ active: false });
  });
});

describe("mix 工具函数", () => {
  it("layoutSignature 稳定标识", () => {
    const l = buildMixLayout("main", ["mic_a"]);
    expect(layoutSignature(l)).toBe("main|mic_a");
  });
});
